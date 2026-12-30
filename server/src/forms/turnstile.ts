export interface TurnstileResult {
  ok: boolean;
  status: 'verified' | 'skipped' | 'rejected' | 'unconfigured_local';
  reason?: string;
}

/**
 * Verifies a Cloudflare Turnstile token when Turnstile is enabled on a form.
 * - Fails closed when TURNSTILE_SECRET_KEY is configured and token is missing or invalid.
 * - When no secret key is configured in local env, rejects empty tokens ONLY if requireTokenWhenUnconfigured is true,
 *   and clearly reports status 'unconfigured_local' (never fakes 'verified').
 */
export async function verifyTurnstileToken(params: {
  enabled: boolean;
  token?: string | null;
  remoteIp?: string | null;
  secretKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<TurnstileResult> {
  if (!params.enabled) {
    return { ok: true, status: 'skipped' };
  }

  const secret = (params.secretKey ?? process.env.TURNSTILE_SECRET_KEY ?? '').trim();
  const token = String(params.token ?? '').trim();

  if (!token) {
    return {
      ok: false,
      status: 'rejected',
      reason: 'Bot verification token is required (Cloudflare Turnstile).',
    };
  }

  if (!secret) {
    return {
      ok: true,
      status: 'unconfigured_local',
      reason: 'TURNSTILE_SECRET_KEY not set in local environment; token presence checked only.',
    };
  }

  const fetcher = params.fetchImpl ?? fetch;
  try {
    const body = new URLSearchParams({
      secret,
      response: token,
      ...(params.remoteIp ? { remoteip: params.remoteIp } : {}),
    });
    const res = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      return { ok: false, status: 'rejected', reason: `Turnstile verification HTTP ${res.status}` };
    }
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (data.success === true) {
      return { ok: true, status: 'verified' };
    }
    return {
      ok: false,
      status: 'rejected',
      reason: `Turnstile rejected token: ${(data['error-codes'] || ['invalid-input-response']).join(', ')}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'rejected',
      reason: err instanceof Error ? err.message : 'Turnstile verification error',
    };
  }
}
