import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { WebSocket, WebSocketServer } from 'ws';
import { sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  chatWidgets,
  conversations,
  sessions,
  users,
  workspaceMemberships,
} from '../db/schema.js';
import { SESSION_COOKIE_NAME } from '../middleware/auth.js';
import { isMessagePublicForVisitor } from './helpers.js';
import { handleVoiceMediaStreamUpgrade } from '../calls/voice-ai.js';

interface AgentSocketMeta {
  ws: WebSocket;
  userId: string;
  fullName: string;
  email: string;
  workspaceId: string;
  viewingConversationId: string | null;
}

interface VisitorSocketMeta {
  ws: WebSocket;
  workspaceId: string;
  conversationId: string;
  widgetId: string;
}

const agentsByWorkspace = new Map<string, Set<AgentSocketMeta>>();
const visitorsByConversation = new Map<string, Set<VisitorSocketMeta>>();
const communityByWorkspace = new Map<string, Set<AgentSocketMeta>>();

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function broadcastToWorkspaceAgents(workspaceId: string, payload: Record<string, unknown>) {
  const set = agentsByWorkspace.get(workspaceId);
  if (!set) return;
  for (const meta of set) {
    sendJson(meta.ws, payload);
  }
}

export function broadcastToCommunityWorkspace(workspaceId: string, payload: Record<string, unknown>) {
  const set = communityByWorkspace.get(workspaceId);
  if (!set) return;
  for (const meta of set) {
    sendJson(meta.ws, payload);
  }
}

export function broadcastToConversationVisitors(conversationId: string, payload: Record<string, unknown>) {
  const set = visitorsByConversation.get(conversationId);
  if (!set) return;
  for (const meta of set) {
    sendJson(meta.ws, payload);
  }
}

/**
 * Broadcasts a persisted message strictly respecting tenant & internal-note isolation!
 */
export function broadcastInboxMessage(
  workspaceId: string,
  conversationId: string,
  message: {
    id: string;
    conversationId: string;
    channel: string;
    direction: string;
    status: string;
    body: string;
    isInternal: boolean;
    mentionsJson?: string[];
    attachmentsJson?: unknown[];
    senderUserId?: string | null;
    createdAt: string | Date;
  }
) {
  broadcastToWorkspaceAgents(workspaceId, {
    type: 'message.created',
    conversationId,
    message,
  });

  // SECURITY INVARIANT: Internal notes MUST NEVER reach visitor sockets!
  if (isMessagePublicForVisitor(message)) {
    broadcastToConversationVisitors(conversationId, {
      type: 'message.created',
      conversationId,
      message: {
        id: message.id,
        conversationId: message.conversationId,
        channel: message.channel,
        direction: message.direction,
        status: message.status,
        body: message.body,
        createdAt: message.createdAt,
      },
    });
  }
}

function broadcastPresence(workspaceId: string, conversationId: string) {
  const set = agentsByWorkspace.get(workspaceId);
  if (!set) return;
  const viewers = [...set]
    .filter((m) => m.viewingConversationId === conversationId)
    .map((m) => ({ userId: m.userId, name: m.fullName || m.email }));
  broadcastToWorkspaceAgents(workspaceId, {
    type: 'presence.update',
    conversationId,
    viewers,
  });
}

function rejectUpgrade(socket: Duplex, statusLine: string) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  } catch {
    // ignore
  }
}

async function authenticateAgentUpgrade(req: IncomingMessage) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME] || '';
  if (!rawToken) return null;

  const sysDb = getSystemDb();
  const [sessionRow] = await sysDb
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(rawToken)), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!sessionRow) return null;

  const [userRow] = await sysDb
    .select({ id: users.id, fullName: users.fullName, email: users.email, isActive: users.isActive })
    .from(users)
    .where(and(eq(users.id, sessionRow.userId), eq(users.isActive, true)))
    .limit(1);
  if (!userRow) return null;

  const [membership] = await withTenantDb(
    { userId: userRow.id, workspaceId: sessionRow.activeWorkspaceId },
    (tx) =>
      tx
        .select({ workspaceId: workspaceMemberships.workspaceId, role: workspaceMemberships.role })
        .from(workspaceMemberships)
        .where(and(eq(workspaceMemberships.userId, userRow.id), eq(workspaceMemberships.workspaceId, sessionRow.activeWorkspaceId)))
        .limit(1)
  );
  if (!membership) return null;

  return {
    userId: userRow.id,
    fullName: userRow.fullName,
    email: userRow.email,
    workspaceId: membership.workspaceId,
    role: membership.role,
  };
}

async function authenticateVisitorUpgrade(url: URL) {
  const widgetKey = url.searchParams.get('widgetKey') || '';
  const conversationId = url.searchParams.get('conversationId') || '';
  const visitorToken = url.searchParams.get('visitorToken') || '';
  if (!widgetKey || !conversationId || !visitorToken) return null;
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return null;

  const sysDb = getSystemDb();
  const [widget] = await sysDb
    .select()
    .from(chatWidgets)
    .where(and(eq(chatWidgets.widgetKey, widgetKey), isNull(chatWidgets.deletedAt)))
    .limit(1);
  if (!widget) return null;

  const [conv] = await sysDb
    .select({
      id: conversations.id,
      workspaceId: conversations.workspaceId,
      widgetId: conversations.widgetId,
      visitorTokenHash: conversations.visitorTokenHash,
    })
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.widgetId, widget.id), isNull(conversations.deletedAt)))
    .limit(1);

  if (!conv || !conv.visitorTokenHash) return null;
  if (conv.visitorTokenHash !== sha256Hex(visitorToken)) return null;

  return {
    workspaceId: conv.workspaceId,
    conversationId: conv.id,
    widgetId: widget.id,
  };
}

export function attachInboxWebSocket(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }

    if (url.pathname === '/ws/inbox') {
      authenticateAgentUpgrade(req)
        .then((auth) => {
          if (!auth || auth.role === 'portal_member') {
            rejectUpgrade(socket, '401 Unauthorized');
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            const meta: AgentSocketMeta = {
              ws,
              userId: auth.userId,
              fullName: auth.fullName,
              email: auth.email,
              workspaceId: auth.workspaceId,
              viewingConversationId: null,
            };
            let set = agentsByWorkspace.get(auth.workspaceId);
            if (!set) {
              set = new Set();
              agentsByWorkspace.set(auth.workspaceId, set);
            }
            set.add(meta);
            sendJson(ws, { type: 'connected', workspaceId: auth.workspaceId, userId: auth.userId });

            ws.on('message', (raw) => {
              let msg: Record<string, any>;
              try {
                msg = JSON.parse(String(raw));
              } catch {
                return;
              }
              if (msg.type === 'presence.view') {
                const prev = meta.viewingConversationId;
                const next = typeof msg.conversationId === 'string' ? msg.conversationId : null;
                meta.viewingConversationId = next;
                if (prev && prev !== next) broadcastPresence(auth.workspaceId, prev);
                if (next) broadcastPresence(auth.workspaceId, next);
              } else if (msg.type === 'typing' && typeof msg.conversationId === 'string') {
                const isTyping = Boolean(msg.isTyping);
                broadcastToWorkspaceAgents(auth.workspaceId, {
                  type: 'typing',
                  conversationId: msg.conversationId,
                  actor: 'agent',
                  userId: auth.userId,
                  name: auth.fullName || auth.email,
                  isTyping,
                });
                broadcastToConversationVisitors(msg.conversationId, {
                  type: 'typing',
                  conversationId: msg.conversationId,
                  actor: 'agent',
                  isTyping,
                });
              }
            });

            ws.on('close', () => {
              const prev = meta.viewingConversationId;
              set?.delete(meta);
              if (set && set.size === 0) agentsByWorkspace.delete(auth.workspaceId);
              if (prev) broadcastPresence(auth.workspaceId, prev);
            });
          });
        })
        .catch(() => rejectUpgrade(socket, '500 Internal Server Error'));
      return;
    }

    if (url.pathname === '/ws/community') {
      authenticateAgentUpgrade(req)
        .then((auth) => {
          if (!auth) {
            rejectUpgrade(socket, '401 Unauthorized');
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            const meta: AgentSocketMeta = {
              ws,
              userId: auth.userId,
              fullName: auth.fullName,
              email: auth.email,
              workspaceId: auth.workspaceId,
              viewingConversationId: null,
            };
            let set = communityByWorkspace.get(auth.workspaceId);
            if (!set) {
              set = new Set();
              communityByWorkspace.set(auth.workspaceId, set);
            }
            set.add(meta);
            sendJson(ws, { type: 'connected', channel: 'community', workspaceId: auth.workspaceId, userId: auth.userId });
            ws.on('close', () => {
              set?.delete(meta);
              if (set && set.size === 0) communityByWorkspace.delete(auth.workspaceId);
            });
          });
        })
        .catch(() => rejectUpgrade(socket, '500 Internal Server Error'));
      return;
    }

    if (url.pathname === '/ws/chat') {
      authenticateVisitorUpgrade(url)
        .then((vis) => {
          if (!vis) {
            rejectUpgrade(socket, '401 Unauthorized');
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            const meta: VisitorSocketMeta = { ws, ...vis };
            let set = visitorsByConversation.get(vis.conversationId);
            if (!set) {
              set = new Set();
              visitorsByConversation.set(vis.conversationId, set);
            }
            set.add(meta);
            sendJson(ws, { type: 'connected', conversationId: vis.conversationId });

            ws.on('message', (raw) => {
              let msg: Record<string, any>;
              try {
                msg = JSON.parse(String(raw));
              } catch {
                return;
              }
              if (msg.type === 'typing') {
                broadcastToWorkspaceAgents(vis.workspaceId, {
                  type: 'typing',
                  conversationId: vis.conversationId,
                  actor: 'visitor',
                  isTyping: Boolean(msg.isTyping),
                });
              }
            });

            ws.on('close', () => {
              set?.delete(meta);
              if (set && set.size === 0) visitorsByConversation.delete(vis.conversationId);
            });
          });
        })
        .catch(() => rejectUpgrade(socket, '500 Internal Server Error'));
      return;
    }

    if (url.pathname === '/ws/voice-stream') {
      handleVoiceMediaStreamUpgrade(req, socket, head, url, wss);
      return;
    }

    rejectUpgrade(socket, '404 Not Found');
  });

  server.on('close', () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    wss.close();
  });

  return wss;
}
