import { and, eq, gt, isNull } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { sha256Hex } from '../crypto.js';
import { getSystemDb, withTenantDb } from '../db/index.js';
import { apiKeys, sessions, users, workspaceMemberships, workspaces, type WorkspaceRole } from '../db/schema.js';

export const SESSION_COOKIE_NAME = 'lp_session';

export interface AuthSessionContext {
  userId: string;
  email: string;
  fullName: string;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  role: WorkspaceRole;
  sessionId?: string;
  authMethod: 'cookie' | 'api_key';
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthSessionContext;
    }
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (req.auth) {
    next();
    return;
  }
  try {
    // 1. Check programmatic X-API-Key header first (hashed lookup only)
    const rawApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    if (rawApiKey.startsWith('lp_live_')) {
      const keyHash = sha256Hex(rawApiKey);
      const sysDb = getSystemDb();
      const [keyRow] = await sysDb
        .select()
        .from(apiKeys)
        .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
        .limit(1);

      if (!keyRow || !keyRow.createdByUserId) {
        res.status(401).json({ error: 'Invalid or revoked API key.' });
        return;
      }

      const [userRow] = await sysDb
        .select()
        .from(users)
        .where(and(eq(users.id, keyRow.createdByUserId), eq(users.isActive, true)))
        .limit(1);
      const [wsRow] = await sysDb
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, keyRow.workspaceId))
        .limit(1);
      if (!userRow || !wsRow) {
        res.status(401).json({ error: 'API key owner or workspace not found.' });
        return;
      }

      await sysDb
        .update(apiKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(apiKeys.id, keyRow.id));

      req.auth = {
        userId: userRow.id,
        email: userRow.email,
        fullName: userRow.fullName,
        workspaceId: wsRow.id,
        workspaceName: wsRow.name,
        workspaceSlug: wsRow.slug,
        role: keyRow.scopes.includes('admin') ? 'admin' : 'agent',
        authMethod: 'api_key',
      };
      next();
      return;
    }

    // 2. Check HttpOnly revocable session cookie
    const rawToken = typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string' ? req.cookies[SESSION_COOKIE_NAME] : '';
    if (!rawToken) {
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }

    const tokenHash = sha256Hex(rawToken);
    const sysDb = getSystemDb();
    const [sessionRow] = await sysDb
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, new Date())
        )
      )
      .limit(1);

    if (!sessionRow) {
      res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      return;
    }

    const [userRow] = await sysDb
      .select()
      .from(users)
      .where(and(eq(users.id, sessionRow.userId), eq(users.isActive, true)))
      .limit(1);
    if (!userRow) {
      res.status(401).json({ error: 'User account not found or disabled.' });
      return;
    }

    // Confirm live workspace membership under RLS
    const [memberInfo] = await withTenantDb(
      { userId: userRow.id, workspaceId: sessionRow.activeWorkspaceId },
      async (tx) =>
        tx
          .select({
            role: workspaceMemberships.role,
            workspaceId: workspaces.id,
            workspaceName: workspaces.name,
            workspaceSlug: workspaces.slug,
          })
          .from(workspaceMemberships)
          .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
          .where(
            and(
              eq(workspaceMemberships.userId, userRow.id),
              eq(workspaceMemberships.workspaceId, sessionRow.activeWorkspaceId)
            )
          )
          .limit(1)
    );

    if (!memberInfo) {
      res.status(403).json({ error: 'You no longer have access to this workspace.' });
      return;
    }

    req.auth = {
      userId: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      workspaceId: memberInfo.workspaceId,
      workspaceName: memberInfo.workspaceName,
      workspaceSlug: memberInfo.workspaceSlug,
      role: memberInfo.role,
      sessionId: sessionRow.id,
      authMethod: 'cookie',
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...allowed: WorkspaceRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!allowed.includes(req.auth.role)) {
      res.status(403).json({ error: 'Insufficient workspace role for this action.' });
      return;
    }
    next();
  };
}
