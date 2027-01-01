import type { AiProviderName } from './rag-and-safety.js';

export class AiNotConfiguredError extends Error {
  readonly code = 'AI_NOT_CONFIGURED';
  constructor(message: string) {
    super(message);
    this.name = 'AiNotConfiguredError';
  }
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: AiToolCall[];
}

export interface AiToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AiToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AiGenerateRequest {
  provider: AiProviderName;
  model: string;
  apiKey: string;
  messages: AiChatMessage[];
  tools: AiToolDeclaration[];
  temperature?: number;
  maxTokens?: number;
  fetchFn?: typeof fetch;
}

export interface AiGenerateResponse {
  text: string;
  toolCalls: AiToolCall[];
  inputTokens: number;
  outputTokens: number;
  finishReason: string;
}

export const AI_DEFAULT_MODELS: Record<AiProviderName, string> = {
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.0-flash',
  anthropic: 'claude-3-5-haiku-latest',
};

export const AI_TOOL_DECLARATIONS: AiToolDeclaration[] = [
  {
    name: 'get_available_slots',
    description: 'Check real available appointment slots on a LeadPulse calendar for a specific date (YYYY-MM-DD). Always call this before booking.',
    parameters: {
      type: 'object',
      properties: {
        calendarId: { type: 'string', description: 'UUID of a calendar listed in AVAILABLE BOOKING CALENDARS.' },
        date: { type: 'string', description: 'Date in YYYY-MM-DD format.' },
        timezone: { type: 'string', description: 'IANA timezone (e.g. America/New_York).' },
        serviceId: { type: 'string', description: 'Optional service menu item ID.' },
      },
      required: ['calendarId', 'date'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_booking',
    description: 'Book a real appointment on a LeadPulse calendar using an exact ISO startsAt slot returned by get_available_slots.',
    parameters: {
      type: 'object',
      properties: {
        calendarId: { type: 'string', description: 'UUID of the target calendar.' },
        startsAt: { type: 'string', description: 'Exact ISO-8601 UTC start timestamp from get_available_slots.' },
        visitorTimezone: { type: 'string', description: 'Visitor IANA timezone.' },
        visitorName: { type: 'string', description: 'Visitor full name.' },
        visitorEmail: { type: 'string', description: 'Visitor valid email address.' },
        visitorPhone: { type: 'string', description: 'Optional phone number.' },
        notes: { type: 'string', description: 'Brief booking notes.' },
      },
      required: ['calendarId', 'startsAt', 'visitorName', 'visitorEmail'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_contact_fields',
    description: 'Safely update basic contact fields (name, email, phone, timezone, notes) on the current CRM contact.',
    parameters: {
      type: 'object',
      properties: {
        firstName: { type: 'string' },
        lastName: { type: 'string' },
        fullName: { type: 'string' },
        email: { type: 'string' },
        phone: { type: 'string' },
        timezone: { type: 'string' },
        notes: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tag_lead',
    description: 'Add up to 5 short CRM tags (e.g. "hot-lead", "booked-call", "pricing-question") to the current contact.',
    parameters: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag names.' },
      },
      required: ['tags'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_human',
    description: 'Immediately escalate the conversation to a human team member and pause AI replies when unsure or user requests a human, refund, legal, or medical advice.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Brief reason why a human should take over.' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
];

export interface AiProviderAdapter {
  provider: AiProviderName;
  generate(req: AiGenerateRequest): Promise<AiGenerateResponse>;
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

const openAiAdapter: AiProviderAdapter = {
  provider: 'openai',
  async generate(req) {
    if (!req.apiKey) throw new AiNotConfiguredError('OpenAI API key is not configured. Add OPENAI_API_KEY on the server or save a BYOK key in AI Agent settings.');
    const fn = req.fetchFn ?? globalThis.fetch;
    const body = {
      model: req.model || AI_DEFAULT_MODELS.openai,
      temperature: req.temperature ?? 0.2,
      max_tokens: req.maxTokens ?? 450,
      messages: req.messages.map((m) => {
        if (m.role === 'tool') {
          return { role: 'tool', tool_call_id: m.toolCallId || 'call_0', content: m.content };
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
            })),
          };
        }
        return { role: m.role, content: m.content };
      }),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    };
    const res = await fn('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${req.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(data?.error?.message || `OpenAI API failed (HTTP ${res.status})`);
    const msg = data?.choices?.[0]?.message || {};
    const toolCalls: AiToolCall[] = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc: any, idx: number) => ({
          id: String(tc?.id || `openai_tc_${idx}`),
          name: String(tc?.function?.name || ''),
          args: safeJsonParse(tc?.function?.arguments),
        }))
      : [];
    return {
      text: String(msg.content || '').trim(),
      toolCalls,
      inputTokens: Number(data?.usage?.prompt_tokens || 0),
      outputTokens: Number(data?.usage?.completion_tokens || 0),
      finishReason: String(data?.choices?.[0]?.finish_reason || 'stop'),
    };
  },
};

const geminiAdapter: AiProviderAdapter = {
  provider: 'gemini',
  async generate(req) {
    if (!req.apiKey) throw new AiNotConfiguredError('Gemini API key is not configured. Add GEMINI_API_KEY on the server or save a BYOK key in AI Agent settings.');
    const fn = req.fetchFn ?? globalThis.fetch;
    const model = req.model || AI_DEFAULT_MODELS.gemini;
    const sysMsg = req.messages.find((m) => m.role === 'system')?.content || '';
    const contents = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            parts: [{ functionResponse: { name: m.toolName || 'tool', response: safeJsonParse(m.content) } }],
          };
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'model',
            parts: [
              ...(m.content ? [{ text: m.content }] : []),
              ...m.toolCalls.map((tc) => ({ functionCall: { name: tc.name, args: tc.args || {} } })),
            ],
          };
        }
        return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] };
      });
    const body = {
      ...(sysMsg ? { systemInstruction: { parts: [{ text: sysMsg }] } } : {}),
      contents,
      generationConfig: { temperature: req.temperature ?? 0.2, maxOutputTokens: req.maxTokens ?? 450 },
      ...(req.tools.length
        ? {
            tools: [
              {
                functionDeclarations: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                })),
              },
            ],
          }
        : {}),
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(req.apiKey)}`;
    const res = await fn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(data?.error?.message || `Gemini API failed (HTTP ${res.status})`);
    const parts = Array.isArray(data?.candidates?.[0]?.content?.parts) ? data.candidates[0].content.parts : [];
    const textParts: string[] = [];
    const toolCalls: AiToolCall[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (typeof p?.text === 'string') textParts.push(p.text);
      if (p?.functionCall?.name) {
        toolCalls.push({
          id: `gemini_tc_${i}`,
          name: String(p.functionCall.name),
          args: safeJsonParse(p.functionCall.args),
        });
      }
    }
    return {
      text: textParts.join('\n').trim(),
      toolCalls,
      inputTokens: Number(data?.usageMetadata?.promptTokenCount || 0),
      outputTokens: Number(data?.usageMetadata?.candidatesTokenCount || 0),
      finishReason: String(data?.candidates?.[0]?.finishReason || 'STOP'),
    };
  },
};

const anthropicAdapter: AiProviderAdapter = {
  provider: 'anthropic',
  async generate(req) {
    if (!req.apiKey) throw new AiNotConfiguredError('Anthropic API key is not configured. Add ANTHROPIC_API_KEY on the server or save a BYOK key in AI Agent settings.');
    const fn = req.fetchFn ?? globalThis.fetch;
    const sysMsg = req.messages.find((m) => m.role === 'system')?.content || '';
    const messages = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: m.toolCallId || 'tool_0', content: m.content }],
          };
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: [
              ...(m.content ? [{ type: 'text', text: m.content }] : []),
              ...m.toolCalls.map((tc) => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} })),
            ],
          };
        }
        return { role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content };
      });
    const body = {
      model: req.model || AI_DEFAULT_MODELS.anthropic,
      max_tokens: req.maxTokens ?? 450,
      ...(sysMsg ? { system: sysMsg } : {}),
      messages,
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    };
    const res = await fn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': req.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic API failed (HTTP ${res.status})`);
    const blocks = Array.isArray(data?.content) ? data.content : [];
    const textParts: string[] = [];
    const toolCalls: AiToolCall[] = [];
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') textParts.push(b.text);
      if (b?.type === 'tool_use' && b.name) {
        toolCalls.push({ id: String(b.id || `anth_${toolCalls.length}`), name: String(b.name), args: safeJsonParse(b.input) });
      }
    }
    return {
      text: textParts.join('\n').trim(),
      toolCalls,
      inputTokens: Number(data?.usage?.input_tokens || 0),
      outputTokens: Number(data?.usage?.output_tokens || 0),
      finishReason: String(data?.stop_reason || 'end_turn'),
    };
  },
};

const adapters = new Map<AiProviderName, AiProviderAdapter>([
  ['openai', openAiAdapter],
  ['gemini', geminiAdapter],
  ['anthropic', anthropicAdapter],
]);

export function getAiProviderAdapter(provider: AiProviderName): AiProviderAdapter {
  return adapters.get(provider)!;
}

export function setAiProviderAdapterForTests(provider: AiProviderName, adapter: AiProviderAdapter | null) {
  if (adapter) {
    adapters.set(provider, adapter);
    return;
  }
  if (provider === 'openai') adapters.set('openai', openAiAdapter);
  else if (provider === 'gemini') adapters.set('gemini', geminiAdapter);
  else adapters.set('anthropic', anthropicAdapter);
}

export function getServerAiKey(provider: AiProviderName, env: NodeJS.ProcessEnv = process.env): string {
  if (provider === 'openai') return (env.OPENAI_API_KEY || '').trim();
  if (provider === 'gemini') return (env.GEMINI_API_KEY || '').trim();
  return (env.ANTHROPIC_API_KEY || '').trim();
}

export function listAiProviderStatuses(env: NodeJS.ProcessEnv = process.env) {
  const catalog: Array<{ provider: AiProviderName; label: string; models: string[] }> = [
    { provider: 'openai', label: 'OpenAI', models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'] },
    { provider: 'gemini', label: 'Google Gemini', models: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-1.5-pro'] },
    { provider: 'anthropic', label: 'Anthropic Claude', models: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest'] },
  ];
  return catalog.map((item) => {
    const envConfigured = Boolean(getServerAiKey(item.provider, env));
    return {
      ...item,
      defaultModel: AI_DEFAULT_MODELS[item.provider],
      envConfigured,
      status: envConfigured ? 'ready' : 'byok_required',
    };
  });
}
