// Step 8: Live GSM-7 vs. UCS-2 SMS Calculator + Numbers, A2P 10DLC / TRAI DLT, Keywords & Prepaid Wallet Modal

const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ ÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
);
const GSM7_EXT = new Set(['\f', '^', '{', '}', '\\', '[', '~', ']', '|', '€']);

export function calcSmsClient(text, isMms = false) {
  const s = String(text || '');
  let ucs2 = false;
  let units = 0;
  for (const ch of s) {
    if (GSM7_EXT.has(ch)) units += 2;
    else if (GSM7_BASIC.has(ch)) units += 1;
    else { ucs2 = true; break; }
  }
  if (isMms) return { encoding: ucs2 ? 'UCS-2' : 'GSM-7', chars: [...s].length, limit: 1600, segments: 1, cost: 0.02, warn: '' };
  if (!ucs2) {
    const limit = units <= 160 ? 160 : 153;
    const segs = units === 0 ? 0 : Math.ceil(units / limit);
    return { encoding: 'GSM-7', chars: units, limit, segments: segs, cost: segs * 0.0079, warn: '' };
  }
  const u16 = s.length;
  const limit = u16 <= 70 ? 70 : 67;
  const segs = u16 === 0 ? 0 : Math.ceil(u16 / limit);
  return {
    encoding: 'UCS-2',
    chars: u16,
    limit,
    segments: segs,
    cost: segs * 0.0079,
    warn: 'Emoji/Unicode drops limit from 160 → 70 chars/segment (UCS-2)!',
  };
}

let deps = { store: null, escapeHtml: (s) => String(s ?? ''), showToast: () => {} };
const esc = (s) => deps.escapeHtml(s);

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

export function initSmsUi(providedDeps) {
  deps = { ...deps, ...providedDeps };

  document.getElementById('btn-inbox-open-sms')?.addEventListener('click', () => {
    document.getElementById('inbox-sms-modal')?.classList.remove('hidden');
    void loadSmsModalData();
  });
  document.getElementById('btn-close-sms-modal')?.addEventListener('click', () => {
    document.getElementById('inbox-sms-modal')?.classList.add('hidden');
  });
  document.getElementById('btn-sms-topup-10')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/sms/wallet/credit', { method: 'POST', body: JSON.stringify({ dollars: 10 }) });
      const balEl = document.getElementById('sms-wallet-balance');
      if (balEl && res.balanceMicros !== undefined) balEl.textContent = `$${(res.balanceMicros / 1_000_000).toFixed(4)}`;
      deps.showToast('Added $10.00 SMS wallet credit');
      await loadSmsModalData();
    } catch (err) { deps.showToast(err, { type: 'error' }); }
  });
  document.getElementById('sms-num-search-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const qs = new URLSearchParams({ numberType: String(fd.get('numberType') || 'local'), areaCode: String(fd.get('areaCode') || '') });
    const res = await api(`/api/sms/numbers/search?${qs}`);
    const box = document.getElementById('sms-search-results');
    if (!box) return;
    box.innerHTML = (res.available || [])
      .map((n) => `<div class="task-item"><span><strong>${esc(n.friendlyName)}</strong> (${esc(n.numberType)})</span><button type="button" class="btn btn-primary btn-sm btn-buy-num" data-ph="${esc(n.phoneE164)}" data-type="${esc(n.numberType)}">Buy $${(n.monthlyCostMicros / 1_000_000).toFixed(2)}/mo</button></div>`)
      .join('');
    box.querySelectorAll('.btn-buy-num').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          const buyRes = await api('/api/sms/numbers/buy', { method: 'POST', body: JSON.stringify({ phoneE164: b.dataset.ph, numberType: b.dataset.type }) });
          const numsEl = document.getElementById('sms-numbers-list');
          if (numsEl && buyRes.number) {
            if (numsEl.querySelector('.muted')) numsEl.innerHTML = '';
            numsEl.insertAdjacentHTML('afterbegin', `<div class="task-item" style="font-size:0.8rem;"><strong>${esc(buyRes.number.phoneE164)}</strong> <span class="pill pill-slate">${esc(buyRes.number.numberType)} · ${esc(buyRes.number.provider)}</span></div>`);
          }
          deps.showToast(`Provisioned ${b.dataset.ph}`);
        } catch (err) { deps.showToast(err, { type: 'error' }); }
      })
    );
  });
  document.getElementById('sms-a2p-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const aRes = await api('/api/sms/a2p', {
        method: 'POST',
        body: JSON.stringify({
          region: String(fd.get('region') || 'US'),
          brandName: String(fd.get('brandName') || '').trim(),
          einOrEntityId: String(fd.get('einOrEntityId') || '').trim(),
          campaignUseCase: String(fd.get('campaignUseCase') || 'CUSTOMER_CARE'),
          dltEntityId: String(fd.get('dltEntityId') || '').trim() || undefined,
          dltHeaderId: String(fd.get('dltHeaderId') || '').trim() || undefined,
          dltTemplateId: String(fd.get('dltTemplateId') || '').trim() || undefined,
          status: 'brand_pending',
        }),
      });
      e.target.reset();
      const a2pEl = document.getElementById('sms-a2p-list');
      if (a2pEl && aRes.registration) {
        if (a2pEl.querySelector('.muted')) a2pEl.innerHTML = '';
        const r = aRes.registration;
        a2pEl.insertAdjacentHTML('afterbegin', `<div class="task-item" style="font-size:0.78rem;"><span><strong>${esc(r.brandName)}</strong> (${esc(r.region)}) ${r.dltEntityId ? `· DLT ${esc(r.dltEntityId)}` : ''}</span><span class="pill pill-amber">${esc(r.status)}</span></div>`);
      }
      deps.showToast('A2P 10DLC / DLT registration saved');
    } catch (err) { deps.showToast(err, { type: 'error' }); }
  });
}

export async function loadSmsModalData() {
  if (!deps.store?.session) return;
  try {
    const [wRes, nRes, aRes] = await Promise.all([api('/api/sms/wallet'), api('/api/sms/numbers'), api('/api/sms/a2p')]);
    const balEl = document.getElementById('sms-wallet-balance');
    if (balEl) balEl.textContent = `$${((wRes.balanceMicros || 0) / 1_000_000).toFixed(4)}`;
    const ledEl = document.getElementById('sms-wallet-ledger');
    if (ledEl) {
      ledEl.innerHTML = (wRes.entries || [])
        .slice(0, 8)
        .map((e) => `<div class="task-item" style="font-size:0.75rem;"><span><span class="pill ${e.entryType === 'debit' ? 'pill-red' : 'pill-green'}">${esc(e.entryType)}</span> ${esc(e.description)}</span><strong>${e.entryType === 'debit' ? '-' : '+'}$${(e.amountMicros / 1_000_000).toFixed(4)}</strong></div>`)
        .join('') || '<div class="muted" style="font-size:0.78rem;">No ledger entries yet.</div>';
    }
    const numsEl = document.getElementById('sms-numbers-list');
    if (numsEl) {
      numsEl.innerHTML = (nRes.numbers || [])
        .map((n) => `<div class="task-item" style="font-size:0.8rem;"><strong>${esc(n.phoneE164)}</strong> <span class="pill pill-slate">${esc(n.numberType)} · ${esc(n.provider)}</span></div>`)
        .join('') || '<div class="muted" style="font-size:0.78rem;">No SMS numbers provisioned yet.</div>';
    }
    const a2pEl = document.getElementById('sms-a2p-list');
    if (a2pEl) {
      a2pEl.innerHTML = (aRes.registrations || [])
        .map((r) => `<div class="task-item" style="font-size:0.78rem;"><span><strong>${esc(r.brandName)}</strong> (${esc(r.region)}) ${r.dltEntityId ? `· DLT ${esc(r.dltEntityId)}` : ''}</span><span class="pill pill-amber">${esc(r.status)}</span></div>`)
        .join('') || '<div class="muted" style="font-size:0.78rem;">No A2P 10DLC / TRAI DLT registrations yet.</div>';
    }
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

export function updateSmsSegmentBar() {
  const bar = document.getElementById('inbox-sms-calc');
  const ta = document.getElementById('inbox-composer-input');
  const chSel = document.getElementById('inbox-reply-channel');
  if (!bar || !ta || !chSel) return;
  const ch = chSel.value;
  if (ch !== 'sms' && ch !== 'mms') {
    bar.classList.add('hidden');
    return;
  }
  const c = calcSmsClient(ta.value, ch === 'mms');
  bar.classList.remove('hidden');
  bar.innerHTML = `<span><strong>${c.encoding}</strong> · ${c.chars}/${c.limit} · ${c.segments} seg · ~$${c.cost.toFixed(4)}</span>${c.warn ? `<span style="color:#b45309;font-weight:700;">⚠ ${esc(c.warn)}</span>` : ''}`;
}
