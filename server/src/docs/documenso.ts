import crypto from 'node:crypto';
import { getEnv } from '../env.js';

export interface DocumensoRecipientInput {
  name: string;
  email: string;
  role: string;
  signingOrder: number;
}

export interface DocumensoFieldInput {
  recipientEmail: string;
  type: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DocumensoEnvelopeResult {
  documensoDocumentId: string;
  embedUrl: string;
  recipients: Array<{
    email: string;
    recipientId: string;
    signingUrl: string;
  }>;
}

export interface DocumensoAdapter {
  createAndSendEnvelope(params: {
    title: string;
    pdfBytes: Buffer;
    signingOrder: 'sequential' | 'parallel';
    recipients: DocumensoRecipientInput[];
    fields: DocumensoFieldInput[];
    externalId: string;
  }): Promise<DocumensoEnvelopeResult>;
  remindEnvelope(documensoDocumentId: string): Promise<{ ok: boolean }>;
  voidEnvelope(documensoDocumentId: string): Promise<{ ok: boolean }>;
  downloadSignedPdf(documensoDocumentId: string): Promise<Buffer>;
}

class SelfHostedDocumensoAdapter implements DocumensoAdapter {
  private getConfig() {
    const env = getEnv();
    if (!env.DOCUMENSO_API_URL || !env.DOCUMENSO_API_KEY) {
      throw new Error(
        'Self-hosted Documenso is not configured. Set DOCUMENSO_API_URL and DOCUMENSO_API_KEY in .env.'
      );
    }
    return {
      baseUrl: env.DOCUMENSO_API_URL.replace(/\/$/, ''),
      apiKey: env.DOCUMENSO_API_KEY,
      embedOrigin: (env.DOCUMENSO_EMBED_ORIGIN || env.DOCUMENSO_API_URL).replace(/\/$/, ''),
    };
  }

  async createAndSendEnvelope(params: {
    title: string;
    pdfBytes: Buffer;
    signingOrder: 'sequential' | 'parallel';
    recipients: DocumensoRecipientInput[];
    fields: DocumensoFieldInput[];
    externalId: string;
  }): Promise<DocumensoEnvelopeResult> {
    const { baseUrl, apiKey, embedOrigin } = this.getConfig();
    const res = await fetch(`${baseUrl}/api/v1/documents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: params.title,
        externalId: params.externalId,
        recipients: params.recipients.map((r) => ({
          name: r.name,
          email: r.email,
          role: 'SIGNER',
          signingOrder: params.signingOrder === 'sequential' ? r.signingOrder : 1,
        })),
        meta: {
          signingOrder: params.signingOrder === 'sequential' ? 'SEQUENTIAL' : 'PARALLEL',
          distributionMethod: 'NONE', // LeadPulse delivers /sign/[token] & Email/SMS OTP
        },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new Error(`Documenso create document failed (${res.status}): ${json.message || 'error'}`);
    }

    if (json.uploadUrl) {
      const up = await fetch(String(json.uploadUrl), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body: new Uint8Array(params.pdfBytes),
      });
      if (!up.ok) throw new Error(`Documenso PDF upload failed (${up.status})`);
    }

    const docId = String(json.documentId || json.id);
    await fetch(`${baseUrl}/api/v1/documents/${encodeURIComponent(docId)}/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendEmail: false }),
    }).catch(() => undefined);

    const recipients = Array.isArray(json.recipients)
      ? json.recipients.map((r: any) => ({
          email: String(r.email || ''),
          recipientId: String(r.recipientId || r.id || ''),
          signingUrl: `${embedOrigin}/sign/${encodeURIComponent(String(r.token || ''))}`,
        }))
      : params.recipients.map((r) => ({
          email: r.email,
          recipientId: '',
          signingUrl: `${embedOrigin}/embed/sign/${encodeURIComponent(docId)}`,
        }));

    return {
      documensoDocumentId: docId,
      embedUrl: `${embedOrigin}/documents/${encodeURIComponent(docId)}`,
      recipients,
    };
  }

  async remindEnvelope(documensoDocumentId: string) {
    const { baseUrl, apiKey } = this.getConfig();
    const res = await fetch(
      `${baseUrl}/api/v1/documents/${encodeURIComponent(documensoDocumentId)}/resend`,
      { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } }
    );
    if (!res.ok) throw new Error(`Documenso remind failed (${res.status})`);
    return { ok: true };
  }

  async voidEnvelope(documensoDocumentId: string) {
    const { baseUrl, apiKey } = this.getConfig();
    const res = await fetch(
      `${baseUrl}/api/v1/documents/${encodeURIComponent(documensoDocumentId)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${apiKey}` } }
    );
    if (!res.ok) throw new Error(`Documenso void failed (${res.status})`);
    return { ok: true };
  }

  async downloadSignedPdf(documensoDocumentId: string): Promise<Buffer> {
    const { baseUrl, apiKey } = this.getConfig();
    const res = await fetch(
      `${baseUrl}/api/v1/documents/${encodeURIComponent(documensoDocumentId)}/download`,
      { headers: { Authorization: `Bearer ${apiKey}` } }
    );
    if (!res.ok) throw new Error(`Documenso download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
}

let activeDocumensoAdapter: DocumensoAdapter = new SelfHostedDocumensoAdapter();

export function getDocumensoAdapter(): DocumensoAdapter {
  return activeDocumensoAdapter;
}

export function isDocumensoConfigured(): boolean {
  const env = getEnv();
  return Boolean(env.DOCUMENSO_API_URL && env.DOCUMENSO_API_KEY);
}

/**
 * Deterministic test-double hook for integration testing without a live external Documenso server.
 */
export function setDocumensoAdapterForTests(adapter: DocumensoAdapter | null) {
  activeDocumensoAdapter = adapter ?? new SelfHostedDocumensoAdapter();
}

export function verifyDocumensoWebhookSecret(receivedHeader: string, configuredSecret: string): boolean {
  if (!configuredSecret || !receivedHeader) return false;
  const a = Buffer.from(configuredSecret, 'utf8');
  const b = Buffer.from(receivedHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
