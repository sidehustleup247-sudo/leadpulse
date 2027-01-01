import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { withTenantDb } from '../db/index.js';
import { aiKnowledgeChunks, aiKnowledgeSources, kbArticles } from '../db/schema.js';
import { chunkKnowledgeText, estimateTokens } from '../ai/rag-and-safety.js';
import { escapeHtml, sanitizeEmbedVideoUrl, sanitizeRichText, sanitizeUrl } from '../sites/renderer.js';

export type WebinarRoomProvider = 'livekit' | 'daily' | 'mux_live' | 'embed';
export type TicketPriority = 'low' | 'medium' | 'high' | 'urgent';

// ==========================================
// 1. LIVE & EVERGREEN WEBINARS
// ==========================================

export function getLiveRoomAdapterStatus(provider: WebinarRoomProvider, embedUrl = ''): {
  provider: WebinarRoomProvider;
  ready: boolean;
  fallbackActive: boolean;
  message: string;
} {
  const safeEmbed = sanitizeEmbedVideoUrl(embedUrl);
  if (provider === 'livekit') {
    const ready = Boolean(process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET);
    return ready
      ? { provider, ready: true, fallbackActive: false, message: 'LiveKit WebRTC room configured.' }
      : {
          provider,
          ready: false,
          fallbackActive: Boolean(safeEmbed),
          message: safeEmbed
            ? 'LiveKit keys missing (LIVEKIT_URL / API_KEY / API_SECRET) — using embedded YouTube/Vimeo fallback.'
            : 'Pending keys: configure LIVEKIT_URL, LIVEKIT_API_KEY & LIVEKIT_API_SECRET in .env (or add a YouTube/Vimeo live embed URL).',
        };
  }
  if (provider === 'daily') {
    const ready = Boolean(process.env.DAILY_API_KEY);
    return ready
      ? { provider, ready: true, fallbackActive: false, message: 'Daily.co live room configured.' }
      : {
          provider,
          ready: false,
          fallbackActive: Boolean(safeEmbed),
          message: safeEmbed
            ? 'DAILY_API_KEY missing — using embedded YouTube/Vimeo fallback.'
            : 'Pending keys: configure DAILY_API_KEY in .env (or add a YouTube/Vimeo live embed URL).',
        };
  }
  if (provider === 'mux_live') {
    const ready = Boolean(process.env.MUX_TOKEN_ID && process.env.MUX_TOKEN_SECRET);
    return ready
      ? { provider, ready: true, fallbackActive: false, message: 'Mux Live configured.' }
      : {
          provider,
          ready: false,
          fallbackActive: Boolean(safeEmbed),
          message: safeEmbed
            ? 'Mux Live keys missing — using embedded YouTube/Vimeo fallback.'
            : 'Pending keys: configure MUX_TOKEN_ID & MUX_TOKEN_SECRET in .env (or add a YouTube/Vimeo live embed URL).',
        };
  }
  return {
    provider: 'embed',
    ready: Boolean(safeEmbed),
    fallbackActive: false,
    message: safeEmbed ? 'Embedded live/replay stream ready.' : 'Paste a YouTube or Vimeo https:// embed URL to activate stream.',
  };
}

/**
 * Computes exact 24h, 1h, and 10m before reminder schedule across email & SMS channels.
 */
export function computeWebinarReminderSchedule(
  scheduledAtIso: string | Date | null | undefined,
  now = new Date()
): Array<{ offset: '24h' | '1h' | '10m'; sendAtIso: string; channel: 'email+sms' }> {
  if (!scheduledAtIso) return [];
  const startMs = new Date(scheduledAtIso).getTime();
  if (!Number.isFinite(startMs)) return [];
  const offsets: Array<{ offset: '24h' | '1h' | '10m'; ms: number }> = [
    { offset: '24h', ms: 24 * 3600_000 },
    { offset: '1h', ms: 3600_000 },
    { offset: '10m', ms: 10 * 60_000 },
  ];
  return offsets
    .map((o) => ({ offset: o.offset, sendAtIso: new Date(startMs - o.ms).toISOString(), channel: 'email+sms' as const }))
    .filter((item) => new Date(item.sendAtIso).getTime() > now.getTime());
}

export function getActiveTimedOffers<T extends { showAtSeconds: number; durationSeconds: number }>(
  offers: T[],
  elapsedSeconds: number
): T[] {
  const t = Math.max(0, Number(elapsedSeconds || 0));
  return offers.filter((o) => t >= o.showAtSeconds && t <= o.showAtSeconds + Math.max(10, o.durationSeconds));
}

export function buildWebinarIcs(params: {
  slug: string;
  title: string;
  description: string;
  scheduledAtIso: string;
  durationMinutes: number;
  joinUrl: string;
}): string {
  const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const start = new Date(params.scheduledAtIso);
  const end = new Date(start.getTime() + Math.max(5, params.durationMinutes) * 60_000);
  const clean = (s: string) => String(s || '').replace(/\r?\n/g, '\\n').replace(/[,;]/g, ' ');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LeadPulse//Webinars//EN',
    'BEGIN:VEVENT',
    `UID:webinar-${params.slug}@leadpulse.local`,
    `DTSTAMP:${fmt(new Date())}`,
    `DTSTART:${fmt(start)}`,
    `DTEND:${fmt(end)}`,
    `SUMMARY:${clean(params.title)}`,
    `DESCRIPTION:${clean(params.description)}\\nJoin: ${params.joinUrl}`,
    `URL:${params.joinUrl}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

// ==========================================
// 2. HELPDESK / SUPPORT TICKETING & SLA
// ==========================================

export const DEFAULT_SLA_MINUTES: Record<TicketPriority, { firstResponseMinutes: number; resolutionMinutes: number }> = {
  low: { firstResponseMinutes: 24 * 60, resolutionMinutes: 72 * 60 },
  medium: { firstResponseMinutes: 4 * 60, resolutionMinutes: 24 * 60 },
  high: { firstResponseMinutes: 60, resolutionMinutes: 8 * 60 },
  urgent: { firstResponseMinutes: 15, resolutionMinutes: 2 * 60 },
};

export interface TicketSlaEvaluation {
  firstResponseDueAt: string;
  resolutionDueAt: string;
  firstResponseBreached: boolean;
  resolutionBreached: boolean;
  breached: boolean;
  status: 'ok' | 'at_risk' | 'breached' | 'met';
  remainingResolutionMinutes: number;
}

export function evaluateTicketSla(params: {
  createdAt: Date | string;
  priority: TicketPriority;
  firstResponseMinutes?: number;
  resolutionMinutes?: number;
  firstResponseAt?: Date | string | null;
  resolvedAt?: Date | string | null;
  now?: Date;
}): TicketSlaEvaluation {
  const createdMs = new Date(params.createdAt).getTime();
  const nowMs = (params.now || new Date()).getTime();
  const defaults = DEFAULT_SLA_MINUTES[params.priority] || DEFAULT_SLA_MINUTES.medium;
  const frMs = Math.max(1, params.firstResponseMinutes ?? defaults.firstResponseMinutes) * 60_000;
  const resMs = Math.max(1, params.resolutionMinutes ?? defaults.resolutionMinutes) * 60_000;

  const firstDueMs = createdMs + frMs;
  const resDueMs = createdMs + resMs;

  const frCheckMs = params.firstResponseAt ? new Date(params.firstResponseAt).getTime() : nowMs;
  const resCheckMs = params.resolvedAt ? new Date(params.resolvedAt).getTime() : nowMs;

  const firstResponseBreached = frCheckMs > firstDueMs;
  const resolutionBreached = resCheckMs > resDueMs;
  const breached = firstResponseBreached || resolutionBreached;

  const remainingResolutionMinutes = Math.round((resDueMs - nowMs) / 60_000);
  let status: TicketSlaEvaluation['status'] = 'ok';
  if (breached) status = 'breached';
  else if (params.resolvedAt) status = 'met';
  else if (remainingResolutionMinutes <= Math.max(15, Math.round((resMs / 60_000) * 0.2))) status = 'at_risk';

  return {
    firstResponseDueAt: new Date(firstDueMs).toISOString(),
    resolutionDueAt: new Date(resDueMs).toISOString(),
    firstResponseBreached,
    resolutionBreached,
    breached,
    status,
    remainingResolutionMinutes,
  };
}

export function generateTicketNumber(): string {
  return `TKT-${crypto.randomInt(10000, 99999)}`;
}

export function buildTicketFromConversationPayload(params: {
  conversation: { id: string; contactId: string | null; subject: string; channel: string };
  messages: Array<{ direction: string; body: string; isInternal: boolean; createdAt: Date }>;
  priority: TicketPriority;
}) {
  const subject = (params.conversation.subject || '').trim() || `Support inquiry (${params.conversation.channel})`;
  const copiedMessages = params.messages.map((m) => ({
    senderType: m.direction === 'outbound' ? ('agent' as const) : ('customer' as const),
    senderName: m.direction === 'outbound' ? 'Agent' : 'Customer',
    body: m.body || '',
    isInternal: Boolean(m.isInternal),
  }));
  return {
    conversationId: params.conversation.id,
    contactId: params.conversation.contactId,
    subject,
    priority: params.priority,
    copiedMessages,
  };
}

// ==========================================
// 3. PUBLIC KNOWLEDGE BASE + AI INDEXING HOOK
// ==========================================

export interface KbSearchableArticle {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  bodyMarkdown: string;
  tagsJson?: string[];
  status: string;
  collectionId?: string | null;
  helpfulYes?: number;
  helpfulNo?: number;
}

/**
 * Ranked full-text search across published KB articles (mirrors Postgres GIN tsvector ranking).
 */
export function searchKbArticles<T extends KbSearchableArticle>(articles: T[], rawQuery: string): T[] {
  const q = String(rawQuery || '').trim().toLowerCase();
  const published = articles.filter((a) => a.status === 'published');
  if (!q) return published;

  const terms = q.split(/\s+/).filter((t) => t.length >= 2);
  if (!terms.length) return published;

  return published
    .map((a) => {
      const title = (a.title || '').toLowerCase();
      const excerpt = (a.excerpt || '').toLowerCase();
      const body = (a.bodyMarkdown || '').toLowerCase();
      const tags = (a.tagsJson || []).join(' ').toLowerCase();
      let score = 0;
      if (title.includes(q)) score += 12;
      if (body.includes(q)) score += 4;
      for (const term of terms) {
        if (title.includes(term)) score += 6;
        if (tags.includes(term)) score += 4;
        if (excerpt.includes(term)) score += 3;
        if (body.includes(term)) score += 1;
      }
      return { article: a, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.article);
}

/**
 * Automatically indexes a published KB article into Step 5 ai_knowledge_sources + ai_knowledge_chunks
 * so the 24/7 AI Employee answers customer questions from Help Center docs automatically!
 */
export async function indexKbArticleIntoAiKnowledge(params: {
  workspaceId: string;
  actorUserId: string;
  articleId: string;
  title: string;
  slug: string;
  bodyMarkdown: string;
  existingAiSourceId?: string | null;
}): Promise<{ sourceId: string; chunkCount: number }> {
  const content = `${params.title}\n\n${params.bodyMarkdown}`.trim();
  const chunks = chunkKnowledgeText(content);

  return withTenantDb({ userId: params.actorUserId, workspaceId: params.workspaceId }, async (tx) => {
    let sourceId = params.existingAiSourceId || null;
    if (sourceId) {
      await tx.delete(aiKnowledgeChunks).where(eq(aiKnowledgeChunks.sourceId, sourceId));
      await tx
        .update(aiKnowledgeSources)
        .set({
          title: `KB: ${params.title}`,
          sourceUrl: `/help/article/${params.slug}`,
          rawContent: content,
          chunkCount: chunks.length,
          status: 'ready',
          updatedAt: new Date(),
        })
        .where(and(eq(aiKnowledgeSources.id, sourceId), eq(aiKnowledgeSources.workspaceId, params.workspaceId)));
    } else {
      const [created] = await tx
        .insert(aiKnowledgeSources)
        .values({
          workspaceId: params.workspaceId,
          sourceType: 'faq',
          title: `KB: ${params.title}`,
          sourceUrl: `/help/article/${params.slug}`,
          rawContent: content,
          status: 'ready',
          chunkCount: chunks.length,
        })
        .returning({ id: aiKnowledgeSources.id });
      sourceId = created.id;
    }

    if (chunks.length > 0 && sourceId) {
      await tx.insert(aiKnowledgeChunks).values(
        chunks.map((c, idx) => ({
          workspaceId: params.workspaceId,
          sourceId: sourceId!,
          chunkIndex: idx,
          content: c,
          tokenEstimate: estimateTokens(c),
        }))
      );
    }

    await tx
      .update(kbArticles)
      .set({ aiSourceId: sourceId, updatedAt: new Date() })
      .where(and(eq(kbArticles.id, params.articleId), eq(kbArticles.workspaceId, params.workspaceId)));

    return { sourceId: sourceId!, chunkCount: chunks.length };
  });
}

// ==========================================
// XSS-SAFE PUBLIC HTML RENDERERS (/w/:slug & /help)
// ==========================================

export function renderWebinarPageHtml(params: {
  slug: string;
  title: string;
  description: string;
  hostName: string;
  mode: string;
  status: string;
  scheduledAtIso?: string | null;
  timezone: string;
  roomProvider: WebinarRoomProvider;
  embedUrl: string;
  replayUrl?: string;
  isReplay?: boolean;
  offers: Array<{ id: string; title: string; description: string; ctaLabel: string; ctaUrl: string; showAtSeconds: number; durationSeconds: number }>;
  messages: Array<{ senderName: string; body: string; isQuestion: boolean; isHost: boolean }>;
}): string {
  const roomStatus = getLiveRoomAdapterStatus(params.roomProvider, params.isReplay ? params.replayUrl || params.embedUrl : params.embedUrl);
  const videoUrl = sanitizeEmbedVideoUrl(params.isReplay ? params.replayUrl || params.embedUrl : params.embedUrl);
  const videoBlock = videoUrl
    ? `<iframe src="${escapeHtml(videoUrl)}" title="${escapeHtml(params.title)}" style="width:100%;height:380px;border:0;border-radius:12px;" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`
    : `<div style="padding:36px;background:#181512;color:#F5F2EC;border-radius:12px;text-align:center;">
         <strong>${escapeHtml(params.isReplay ? 'Replay Coming Soon' : 'Live Room Ready After Configuration')}</strong>
         <p style="font-size:0.86rem;opacity:0.85;margin:6px 0 0;">${escapeHtml(roomStatus.message)}</p>
       </div>`;
  const offersJson = escapeHtml(JSON.stringify(params.offers));
  const chatHtml = params.messages.length
    ? params.messages.map((m) => `<div style="padding:6px 0;border-bottom:1px solid #E6E3DC;font-size:0.84rem;"><strong>${escapeHtml(m.senderName)}${m.isHost ? ' (Host)' : ''}${m.isQuestion ? ' [Q&A]' : ''}:</strong> ${escapeHtml(m.body)}</div>`).join('')
    : '<p class="muted" style="font-size:0.84rem;">No questions yet — ask the host below.</p>';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(params.title)} — ${params.isReplay ? 'Replay' : 'Webinar'}</title>
<style>
  body{margin:0;background:#F4F3F0;color:#181512;font-family:Inter,system-ui,sans-serif;padding:24px 16px;}
  .wrap{max-width:1020px;margin:0 auto;}
  .grid{display:grid;grid-template-columns:1.6fr 1fr;gap:16px;}
  .card{background:#fff;border:1px solid #E6E3DC;border-radius:14px;padding:18px;box-shadow:0 4px 16px rgba(24,21,18,.05);margin-bottom:14px;}
  .banner{background:#FEF3C7;color:#92400E;border:1px solid #F3DC9A;border-radius:10px;padding:8px 12px;font-size:0.82rem;margin-bottom:12px;}
  .muted{color:#57534E;}
  input,textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #D6D2CB;border-radius:8px;margin-bottom:8px;}
  .btn{padding:9px 14px;border-radius:8px;border:1px solid #D6D2CB;background:#fff;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block;}
  .btn-primary{background:#181512;color:#fff;border-color:#181512;}
  .offer-pop{background:#FAF9F7;border:2px solid #B45023;border-radius:12px;padding:14px;margin-top:12px;}
  .hidden{display:none;}
  @media(max-width:820px){.grid{grid-template-columns:1fr;}}
</style></head>
<body data-webinar-slug="${escapeHtml(params.slug)}" data-webinar-offers="${offersJson}">
  <div class="wrap">
    <div class="card">
      <div class="muted" style="font-size:0.78rem;text-transform:uppercase;letter-spacing:0.04em;">${escapeHtml(params.mode)} webinar · ${escapeHtml(params.status)}${params.isReplay ? ' · replay' : ''}</div>
      <h1 style="margin:6px 0 8px;">${escapeHtml(params.title)}</h1>
      <p class="muted" style="margin:0 0 8px;">${escapeHtml(params.description || '')}</p>
      <div style="font-size:0.84rem;">${params.hostName ? `Host: <strong>${escapeHtml(params.hostName)}</strong> · ` : ''}${params.scheduledAtIso ? `When: ${escapeHtml(params.scheduledAtIso.slice(0, 16).replace('T', ' '))} ${escapeHtml(params.timezone)} · <a href="/w/${encodeURIComponent(params.slug)}/calendar.ics">Add to Calendar (.ics)</a>` : 'On-demand Evergreen Session'}</div>
    </div>
    ${!roomStatus.ready && params.roomProvider !== 'embed' ? `<div class="banner">${escapeHtml(roomStatus.message)}</div>` : ''}
    <div class="grid">
      <div>
        <div class="card" style="padding:12px;">${videoBlock}</div>
        <div id="wb-offer-slot" class="hidden offer-pop"></div>
      </div>
      <div>
        <div class="card">
          <h3 style="margin:0 0 8px;">Reserve Your Seat</h3>
          <form id="wb-reg-form">
            <input name="name" placeholder="Full name" required />
            <input name="email" type="email" placeholder="you@company.com" required />
            <input name="phone" placeholder="SMS reminder phone (optional)" />
            <button type="submit" class="btn btn-primary" style="width:100%;">Register Free</button>
          </form>
          <div id="wb-reg-msg" class="muted" style="font-size:0.8rem;margin-top:6px;"></div>
        </div>
        <div class="card">
          <h3 style="margin:0 0 8px;">Live Q&amp;A Chat</h3>
          <div id="wb-chat-list" style="max-height:210px;overflow-y:auto;margin-bottom:10px;">${chatHtml}</div>
          <form id="wb-chat-form">
            <input name="senderName" placeholder="Your name" required />
            <input name="body" placeholder="Ask a question..." required />
            <label style="font-size:0.78rem;display:block;margin-bottom:6px;"><input type="checkbox" name="isQuestion" checked style="width:auto;" /> Mark as Q&amp;A question</label>
            <button type="submit" class="btn" style="width:100%;">Send Message</button>
          </form>
        </div>
      </div>
    </div>
  </div>
  <script src="/retention-public.js" defer></script>
</body></html>`;
}

export function renderHelpCenterHtml(params: {
  title: string;
  query: string;
  collections: Array<{ id: string; name: string; slug: string; description: string }>;
  articles: KbSearchableArticle[];
  activeArticle?: KbSearchableArticle & { seoTitle?: string; seoDescription?: string };
}): string {
  const pageTitle = params.activeArticle?.seoTitle || params.activeArticle?.title || params.title;
  const pageDesc = params.activeArticle?.seoDescription || params.activeArticle?.excerpt || 'Search guides, tutorials, and FAQs.';

  const contentHtml = params.activeArticle
    ? `<a href="/help" style="color:#B45023;text-decoration:none;font-weight:600;">&larr; Back to Help Center</a>
       <article class="card" style="margin-top:12px;">
         <h1 style="margin:0 0 12px;">${escapeHtml(params.activeArticle.title)}</h1>
         <div class="kb-prose">${sanitizeRichText(params.activeArticle.bodyMarkdown)}</div>
         <hr style="border:0;border-top:1px solid #E6E3DC;margin:20px 0;" />
         <div style="font-size:0.9rem;">
           <strong>Was this article helpful?</strong>
           <button type="button" class="btn kb-fb-btn" data-article-id="${escapeHtml(params.activeArticle.id)}" data-helpful="true">Yes (${params.activeArticle.helpfulYes || 0})</button>
           <button type="button" class="btn kb-fb-btn" data-article-id="${escapeHtml(params.activeArticle.id)}" data-helpful="false">No (${params.activeArticle.helpfulNo || 0})</button>
           <span id="kb-fb-msg" class="muted" style="margin-left:8px;font-size:0.82rem;"></span>
         </div>
       </article>`
    : `<div class="kb-grid">${
        params.articles.length
          ? params.articles
              .map(
                (a) => `<a class="card kb-card" href="/help/article/${encodeURIComponent(a.slug)}">
                  <strong style="display:block;margin-bottom:4px;color:#181512;">${escapeHtml(a.title)}</strong>
                  <span class="muted" style="font-size:0.84rem;">${escapeHtml(a.excerpt || a.bodyMarkdown.slice(0, 140))}</span>
                </a>`
              )
              .join('')
          : '<div class="card muted">No matching articles found yet.</div>'
      }</div>`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(pageTitle)}</title>
<meta name="description" content="${escapeHtml(pageDesc)}" />
<style>
  body{margin:0;background:#F4F3F0;color:#181512;font-family:Inter,system-ui,sans-serif;padding:28px 16px;}
  .wrap{max-width:880px;margin:0 auto;}
  .card{background:#fff;border:1px solid #E6E3DC;border-radius:14px;padding:18px;box-shadow:0 4px 14px rgba(24,21,18,.04);margin-bottom:14px;}
  .kb-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;}
  .kb-card{text-decoration:none;display:block;}
  .kb-prose p,.kb-prose li{line-height:1.65;color:#2E2A26;}
  input{width:100%;box-sizing:border-box;padding:10px 14px;border:1px solid #D6D2CB;border-radius:10px;font-size:0.95rem;}
  .btn{padding:6px 12px;border-radius:8px;border:1px solid #D6D2CB;background:#fff;cursor:pointer;font-weight:600;margin-left:6px;}
  .muted{color:#57534E;}
</style></head>
<body>
  <div class="wrap">
    <div style="text-align:center;margin-bottom:20px;">
      <h1 style="margin:0 0 8px;">${escapeHtml(params.title)}</h1>
      <form method="GET" action="/help" style="max-width:520px;margin:0 auto;">
        <input type="search" name="q" value="${escapeHtml(params.query)}" placeholder="Search guides, setup steps, FAQs..." />
      </form>
    </div>
    ${contentHtml}
  </div>
  <script src="/retention-public.js" defer></script>
</body></html>`;
}
