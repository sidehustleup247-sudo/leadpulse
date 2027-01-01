// Step 14 of 14: Enterprise Closure UI
// (Local Listings NAP, SSRF-safe Technical SEO Audit, TOTP 2FA + Passkeys + SAML SSO, Slack/QBO/OpenAPI 3.1, i18n/RTL)

let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
const esc = (s) => deps.escapeHtml(s);

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

export function initEnterpriseModule(providedDeps) {
  deps = { ...deps, ...providedDeps };
  document.getElementById('ent-nap-form')?.addEventListener('submit', (e) => void handleSaveNap(e));
  document.getElementById('btn-ent-listings-sync')?.addEventListener('click', () => void handleSyncListings());
  document.getElementById('ent-seo-form')?.addEventListener('submit', (e) => void handleRunSeoAudit(e));
  document.getElementById('btn-ent-totp-setup')?.addEventListener('click', () => void handleTotpSetup());
  document.getElementById('ent-totp-verify-form')?.addEventListener('submit', (e) => void handleTotpVerify(e));
  document.getElementById('ent-sso-form')?.addEventListener('submit', (e) => void handleSaveSso(e));
  document.getElementById('ent-slack-form')?.addEventListener('submit', (e) => void handleSaveSlack(e));
  document.getElementById('btn-ent-slack-test')?.addEventListener('click', () => void handleTestSlack());
  document.getElementById('ent-locale-form')?.addEventListener('submit', (e) => void handleSaveLocale(e));
}

export async function refreshEnterprisePanel() {
  if (!deps.store?.session) return;
  try {
    const [sec, list, seo, loc] = await Promise.all([
      api('/api/auth/security').catch(() => ({})),
      api('/api/reviews/listings').catch(() => ({ profile: null })),
      api('/api/sites/seo-audits').catch(() => ({ audits: [] })),
      api('/api/i18n/locale').catch(() => ({ defaultLocale: 'en', dir: 'ltr' })),
    ]);

    const secEl = document.getElementById('ent-security-status');
    if (secEl) {
      secEl.textContent = `TOTP 2FA: ${sec.totpEnabled ? 'Enabled' : 'Off'} · Recovery codes left: ${sec.recoveryCodesRemaining || 0} · SSO: ${sec.sso?.enabled ? sec.sso.provider : 'Off'} · SCIM: ${sec.sso?.hasScimToken ? 'Active' : 'Unset'}`;
    }

    const listEl = document.getElementById('ent-listings-status');
    if (listEl) {
      const p = list.profile;
      listEl.innerHTML = p
        ? `<span class="muted" style="font-size:0.78rem;">Status: <strong>${esc(p.syncStatus)}</strong> · Provider: ${esc(p.provider)} · ${(p.listingsJson || []).length} directories</span>`
        : '<span class="muted" style="font-size:0.78rem;">Save your canonical Name/Address/Phone profile to check listings.</span>';
    }

    const seoEl = document.getElementById('ent-seo-results');
    if (seoEl) {
      const audits = seo.audits || [];
      seoEl.innerHTML = audits.length
        ? audits.slice(0, 3).map((a) => `<div style="padding:5px 0;border-bottom:1px solid var(--border);font-size:0.76rem;"><strong>${esc(a.domain)}</strong> · ${esc(a.status)} · ${a.issuesCount} issue(s) · robots:${a.robotsOk ? 'OK' : '-'} sitemap:${a.sitemapOk ? 'OK' : '-'}</div>`).join('')
        : (window.__lpEmptyState
            ? window.__lpEmptyState({
                title: 'No SEO checks run yet',
                body: 'Enter one of your verified domains above to check titles, meta tags, headings, and links.',
              })
            : '<div class="muted" style="font-size:0.76rem;">No audits run yet.</div>');
    }

    if (loc.dir === 'rtl') document.documentElement.setAttribute('dir', 'rtl');
    else document.documentElement.setAttribute('dir', 'ltr');
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function handleSaveNap(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/reviews/listings', {
      method: 'POST',
      body: JSON.stringify({
        businessName: fd.get('businessName'),
        address: fd.get('address'),
        phone: fd.get('phone'),
        website: fd.get('website') || '',
        provider: fd.get('provider') || 'manual',
        apiKey: String(fd.get('apiKey') || '').trim() || undefined,
      }),
    });
    deps.showToast('Canonical NAP profile saved.');
    await refreshEnterprisePanel();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSyncListings() {
  try {
    const res = await api('/api/reviews/listings/sync', { method: 'POST' });
    deps.showToast(res.message || 'Listings checked.');
    await refreshEnterprisePanel();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleRunSeoAudit(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/sites/seo-audits', { method: 'POST', body: JSON.stringify({ url: fd.get('url') }) });
    deps.showToast(`SEO audit ${res.audit?.status || 'done'}: ${res.audit?.issuesCount || 0} issue(s) found.`);
    await refreshEnterprisePanel();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleTotpSetup() {
  try {
    const res = await api('/api/auth/totp/setup', { method: 'POST' });
    const box = document.getElementById('ent-totp-secret-box');
    if (box) box.innerHTML = `<code style="font-size:0.74rem;word-break:break-all;">Secret: ${esc(res.secretBase32)}</code><div class="muted" style="font-size:0.7rem;word-break:break-all;margin-top:4px;">URI: ${esc(res.otpauthUri)}</div>`;
    deps.showToast('Add the secret to your authenticator app, then verify a 6-digit code.');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleTotpVerify(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/auth/totp/verify-enable', { method: 'POST', body: JSON.stringify({ code: fd.get('code') }) });
    const box = document.getElementById('ent-totp-secret-box');
    if (box && res.recoveryCodes) {
      box.innerHTML = `<div style="font-size:0.74rem;"><strong>Save these single-use recovery codes now:</strong><br/><code>${res.recoveryCodes.map(esc).join('  ')}</code></div>`;
    }
    deps.showToast('TOTP 2FA enabled!');
    await refreshEnterprisePanel();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveSso(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/auth/sso', {
      method: 'POST',
      body: JSON.stringify({
        provider: fd.get('provider'),
        idpEntityId: fd.get('idpEntityId'),
        idpSsoUrl: fd.get('idpSsoUrl'),
        enabled: fd.get('enabled') === 'on',
        rotateScimToken: fd.get('rotateScimToken') === 'on',
      }),
    });
    deps.showToast(res.scimTokenOnce ? `SSO saved! New SCIM token generated (shown once in console/response).` : 'SSO configuration saved.');
    await refreshEnterprisePanel();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveSlack(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/integrations', { method: 'POST', body: JSON.stringify({ provider: 'slack', webhookUrl: fd.get('webhookUrl'), enabled: true }) });
    deps.showToast('Slack webhook saved (encrypted).');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleTestSlack() {
  try {
    const res = await api('/api/integrations/slack/test', { method: 'POST' });
    deps.showToast(res.delivered ? 'Slack test alert sent!' : res.error || 'Slack not configured.');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveLocale(e) {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const res = await api('/api/i18n/locale', {
      method: 'POST',
      body: JSON.stringify({ defaultLocale: fd.get('defaultLocale'), rtlEnabled: fd.get('rtlEnabled') === 'on' }),
    });
    document.documentElement.setAttribute('dir', res.dir || 'ltr');
    deps.showToast(`Locale saved (${res.settings?.defaultLocale}, dir=${res.dir}).`);
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
