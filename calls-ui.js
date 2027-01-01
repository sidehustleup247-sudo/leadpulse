let callCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const callState = {
  softphoneConfigured: false,
  pools: [],
  numbers: [],
  ivrs: [],
  calls: [],
  voiceAi: { config: null, agents: [], sessions: [], aiPersonas: [], calendars: [] },
  activePane: 'softphone',
};

async function cApi(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function switchCallPane(pane) {
  callState.activePane = pane;
  document.querySelectorAll('.call-subtab').forEach((b) => b.classList.toggle('active', b.dataset.cpane === pane));
  document.querySelectorAll('.call-subpane').forEach((p) => p.classList.toggle('hidden', p.id !== `call-pane-${pane}`));
  if (pane === 'voice-ai') renderVoiceAiPane();
}

function renderVoiceAiPane() {
  const esc = callCtx.escapeHtml;
  const va = callState.voiceAi || {};
  const cfg = va.config || {};
  const banner = document.getElementById('voice-ai-config-banner');
  if (banner) {
    if (cfg.ready) {
      banner.className = 'status-banner ok';
      banner.textContent = `Twilio Voice & OpenAI Realtime (${cfg.realtimeModel || 'gpt-4o-realtime-preview'}) ready. Mandatory disclosure plays before every stream.`;
    } else {
      banner.className = 'status-banner warn';
      banner.textContent = cfg.reason || 'Twilio Voice / OpenAI Realtime keys are missing. Calls safely fall back to human transfer or voicemail (never simulated audio).';
    }
  }

  const personaSel = document.getElementById('voice-ai-persona-select');
  if (personaSel) {
    personaSel.innerHTML =
      '<option value="">No linked Step 5 AI persona</option>' +
      (va.aiPersonas || []).map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.provider)})</option>`).join('');
  }
  const calSel = document.getElementById('voice-ai-calendar-select');
  if (calSel) {
    calSel.innerHTML =
      '<option value="">All active calendars</option>' +
      (va.calendars || []).map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  }

  const listEl = document.getElementById('voice-ai-agents-list');
  if (listEl) {
    const agents = va.agents || [];
    listEl.innerHTML = agents.length
      ? agents
          .map(
            (a) => `<div style="padding:7px 0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;">
              <div>
                <strong>${esc(a.name)}</strong> <span class="pill ${a.isActive ? 'pill-green' : 'pill-slate'}">${a.isActive ? 'Active' : 'Off'}</span>
                <div class="muted" style="font-size:0.74rem;">${esc(a.pipelineMode)} · voice: ${esc(a.voiceId)} · max ${Number(a.maxCallSeconds || 300)}s · numbers: ${(a.enabledNumbersJson || []).map(esc).join(', ') || 'none'}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-del-voice-agent="${esc(a.id)}">Delete</button>
            </div>`
          )
          .join('')
      : '<div class="muted">No Voice AI receptionists configured yet.</div>';
    listEl.querySelectorAll('[data-del-voice-agent]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await cApi(`/api/calls/voice-ai/agents/${btn.dataset.delVoiceAgent}`, { method: 'DELETE' });
          callCtx.showToast('Voice AI receptionist removed');
          await refreshCallsModal();
        } catch (err) {
          callCtx.showToast(err, { type: 'error' });
        }
      })
    );
  }

  const tbody = document.getElementById('voice-ai-sessions-tbody');
  if (tbody) {
    const sessions = va.sessions || [];
    tbody.innerHTML = sessions.length
      ? sessions
          .map(
            (s) => `<tr>
              <td style="font-size:0.76rem;"><strong>${esc(s.fromE164 || 'Unknown')}</strong><div class="muted" style="font-family:monospace;">${esc(s.callSid)}</div></td>
              <td><span class="pill ${s.status === 'completed' ? 'pill-green' : s.status === 'transferred' ? 'pill-blue' : 'pill-amber'}">${esc(s.status)}</span><div class="muted" style="font-size:0.72rem;">${esc(s.outcome)}</div></td>
              <td style="max-width:220px;font-size:0.76rem;"><span class="pill pill-slate">${esc(s.sentiment)}</span> ${esc(s.summary || s.transcript || 'No transcript yet')}</td>
              <td style="font-size:0.75rem;">${s.bookedBookingId ? `Booking: ${esc(s.bookedBookingId.slice(0, 8))}` : ''}${s.transferredTo ? `Transfer: ${esc(s.transferredTo)}` : (!s.bookedBookingId ? '—' : '')}</td>
              <td style="font-size:0.75rem;font-variant-numeric:tabular-nums;">$${(Number(s.costMicros || 0) / 1_000_000).toFixed(4)}<div class="muted">${Number(s.durationSeconds || 0)}s</div></td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="5" class="muted">No Voice AI sessions recorded yet.</td></tr>';
  }
}

function renderCallsModal() {
  const esc = callCtx.escapeHtml;
  const sdkStatus = document.getElementById('call-sdk-status');
  if (sdkStatus) {
    sdkStatus.textContent = callState.softphoneConfigured
      ? 'Twilio Voice WebRTC Ready'
      : 'WebRTC token needs TWILIO_API_KEY, TWILIO_API_SECRET & TWILIO_TWIML_APP_SID in .env';
    sdkStatus.className = callState.softphoneConfigured ? 'pill pill-green' : 'pill pill-amber';
  }

  // Pool dropdown inside number provisioning
  const poolSel = document.getElementById('call-buy-pool-select');
  if (poolSel) {
    poolSel.innerHTML =
      `<option value="">No pool</option>` +
      callState.pools.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.poolType)})</option>`).join('');
  }
  const ivrSel = document.getElementById('call-pool-ivr-select');
  if (ivrSel) {
    ivrSel.innerHTML =
      `<option value="">Direct Forward / Ring Group</option>` +
      callState.ivrs.map((i) => `<option value="${esc(i.id)}">${esc(i.name)}</option>`).join('');
  }

  // Pools list
  const poolsEl = document.getElementById('call-pools-list');
  if (poolsEl) {
    poolsEl.innerHTML = callState.pools.length
      ? callState.pools
          .map((p) => {
            const snippet = `<script src="${window.location.origin}/lp-dni.js" data-pool-key="${p.poolKey}"></script>`;
            const nums = callState.numbers.filter((n) => n.poolId === p.id);
            return `
              <div class="question-editor-box" style="margin-bottom:8px;">
                <div class="row-inline" style="justify-content:space-between;">
                  <strong>${esc(p.name)}</strong>
                  <span class="pill pill-blue">${esc(p.poolType)} · ${esc(p.disclosureJurisdiction)}</span>
                </div>
                <div class="muted" style="font-size:0.76rem;margin:4px 0;">
                  Numbers: ${nums.length ? nums.map((n) => esc(n.phoneE164)).join(', ') : 'None yet'} ·
                  Disclosure: ${p.recordingDisclosureEnabled ? 'Mandatory On' : 'Off'} ·
                  Dual-Ch Rec: ${p.recordingEnabled ? 'On' : 'Off'}
                </div>
                <input type="text" readonly value="${esc(snippet)}" style="font-family:monospace;font-size:0.72rem;padding:4px 6px;margin-top:4px;" />
              </div>`;
          })
          .join('')
      : `<div class="muted" style="font-size:0.82rem;">No tracking pools yet. Create a dynamic DNI or static source pool above.</div>`;
  }

  // IVRs list
  const ivrsEl = document.getElementById('call-ivrs-list');
  if (ivrsEl) {
    ivrsEl.innerHTML = callState.ivrs.length
      ? callState.ivrs
          .map(
            (f) => `
            <div class="question-editor-box" style="margin-bottom:6px;">
              <strong>${esc(f.name)}</strong>
              <div class="muted" style="font-size:0.78rem;">"${esc(f.greetingText)}"</div>
              <div style="font-size:0.75rem;margin-top:4px;">${(f.menuOptionsJson || [])
                .map((o) => `Press <strong>${esc(o.digit)}</strong>: ${esc(o.label)} → ${esc(o.action)}`)
                .join(' · ')}</div>
            </div>`
          )
          .join('')
      : `<div class="muted" style="font-size:0.82rem;">No IVR menus created yet.</div>`;
  }

  // Calls log table
  const tbody = document.getElementById('call-logs-tbody');
  if (tbody) {
    tbody.innerHTML = callState.calls.length
      ? callState.calls
          .map((c) => {
            const attr = c.attributionJson || {};
            const attrLabel = attr.utmCampaign || attr.source || 'Direct';
            const tr = c.transcript;
            const rec = c.recording;
            return `
              <tr>
                <td><strong>${esc(c.fromE164)}</strong><div class="muted" style="font-size:0.74rem;">→ ${esc(c.toE164)} (${esc(c.direction)})</div></td>
                <td><span class="pill ${c.status === 'completed' ? 'pill-green' : ['no_answer','busy','voicemail'].includes(c.status) ? 'pill-amber' : 'pill-blue'}">${esc(c.status)}</span><div class="muted" style="font-size:0.72rem;">${esc(c.durationSeconds)}s</div></td>
                <td><span class="pill pill-blue">${esc(attrLabel)}</span>${attr.gclid ? '<div class="muted" style="font-size:0.7rem;">gclid</div>' : ''}</td>
                <td style="max-width:220px;font-size:0.76rem;">
                  ${tr ? `<span class="pill pill-green">${esc(tr.sentiment)}</span> ${esc(tr.summary)}` : '<span class="muted">Not transcribed</span>'}
                </td>
                <td>
                  <div class="row-inline" style="gap:4px;flex-wrap:wrap;">
                    ${rec ? `<button type="button" class="btn btn-secondary btn-sm" data-play-rec="${esc(rec.id)}">Play</button>` : ''}
                    <button type="button" class="btn btn-secondary btn-sm" data-transcribe-call="${esc(c.id)}">AI Summary</button>
                    ${attr.gclid ? `<button type="button" class="btn btn-secondary btn-sm" data-gads-call="${esc(c.id)}">Ads Upload</button>` : ''}
                  </div>
                </td>
              </tr>`;
          })
          .join('')
      : `<tr><td colspan="5" class="muted">No tracked calls yet.</td></tr>`;

    tbody.querySelectorAll('[data-play-rec]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const data = await cApi(`/api/calls/recordings/${btn.getAttribute('data-play-rec')}/playback-url`);
          window.open(data.downloadUrl, '_blank', 'noopener');
        } catch (err) {
          callCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-transcribe-call]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await cApi(`/api/calls/${btn.getAttribute('data-transcribe-call')}/transcribe`, { method: 'POST', body: '{}' });
          callCtx.showToast('Transcript & sentiment updated!');
          await refreshCallsModal();
        } catch (err) {
          callCtx.showToast(err, { type: 'error' });
        }
      });
    });

    tbody.querySelectorAll('[data-gads-call]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const data = await cApi(`/api/calls/${btn.getAttribute('data-gads-call')}/upload-google-ads`, { method: 'POST', body: '{}' });
          callCtx.showToast(`Google Ads hook status: ${data.result?.status}`);
          await refreshCallsModal();
        } catch (err) {
          callCtx.showToast(err, { type: 'error' });
        }
      });
    });
  }
}

export async function refreshCallsModal() {
  const authNote = document.getElementById('calls-auth-notice');
  const content = document.getElementById('calls-workspace-content');
  if (!callCtx.store?.session) {
    authNote?.classList.remove('hidden');
    content?.classList.add('hidden');
    renderCallsModal();
    return;
  }
  authNote?.classList.add('hidden');
  content?.classList.remove('hidden');
  try {
    const [data, vaData] = await Promise.all([
      cApi('/api/calls/overview'),
      cApi('/api/calls/voice-ai').catch(() => ({ config: null, agents: [], sessions: [], aiPersonas: [], calendars: [] })),
    ]);
    callState.softphoneConfigured = Boolean(data.softphoneConfigured);
    callState.pools = data.pools || [];
    callState.numbers = data.numbers || [];
    callState.ivrs = data.ivrs || [];
    callState.calls = data.calls || [];
    callState.voiceAi = vaData;
    renderCallsModal();
    renderVoiceAiPane();
  } catch (err) {
    callCtx.showToast(err, { type: 'error' });
  }
}

export function openCallsModal() {
  if (typeof window.__lpSwitchTab === 'function') {
    window.__lpSwitchTab('calls');
    return;
  }
  void refreshCallsModal();
}

export function initCallsUi(ctx) {
  callCtx = ctx;

  // Sidebar item #btn-open-calls-modal uses data-tab="calls" via switchTab; keep Inbox shortcut wired
  document.getElementById('btn-inbox-open-calls')?.addEventListener('click', openCallsModal);

  document.querySelectorAll('.call-subtab').forEach((btn) => {
    btn.addEventListener('click', () => switchCallPane(btn.dataset.cpane));
  });

  document.getElementById('btn-install-missed-call-wf')?.addEventListener('click', async () => {
    try {
      const res = await cApi('/api/calls/install-missed-call-workflow', { method: 'POST' });
      callCtx.showToast(`Installed & published "${res.workflow?.name}"!`);
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('call-pool-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await cApi('/api/calls/pools', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          poolType: f.poolType.value,
          sourceLabel: f.sourceLabel.value.trim(),
          swapTargetNumber: f.swapTargetNumber.value.trim(),
          forwardToNumber: f.forwardToNumber.value.trim(),
          whisperMessage: f.whisperMessage.value.trim(),
          disclosureJurisdiction: f.disclosureJurisdiction.value,
          recordingEnabled: f.recordingEnabled.checked,
          recordingDisclosureEnabled: f.recordingDisclosureEnabled.checked,
          ivrFlowId: f.ivrFlowId.value || null,
        }),
      });
      f.reset();
      callCtx.showToast('Tracking pool created!');
      await refreshCallsModal();
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('call-num-search-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const box = document.getElementById('call-num-results');
    try {
      const data = await cApi('/api/calls/numbers/search', {
        method: 'POST',
        body: JSON.stringify({ numberType: f.numberType.value, areaCode: f.areaCode.value.trim() }),
      });
      if (box) {
        const esc = callCtx.escapeHtml;
        box.innerHTML = (data.numbers || [])
          .map(
            (n) => `<div class="row-inline" style="justify-content:space-between;font-size:0.8rem;padding:4px 0;">
              <span>${esc(n.phoneE164)} (${esc(n.numberType)})</span>
              <button type="button" class="btn btn-primary btn-sm" data-buy-cnum="${esc(n.phoneE164)}" data-ctype="${esc(n.numberType)}">Assign to Pool</button>
            </div>`
          )
          .join('');
        box.querySelectorAll('[data-buy-cnum]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              const poolId = document.getElementById('call-buy-pool-select')?.value || null;
              await cApi('/api/calls/numbers/buy', {
                method: 'POST',
                body: JSON.stringify({
                  phoneE164: btn.getAttribute('data-buy-cnum'),
                  numberType: btn.getAttribute('data-ctype'),
                  poolId,
                }),
              });
              callCtx.showToast('Tracking number assigned!');
              await refreshCallsModal();
            } catch (err) {
              callCtx.showToast(err, { type: 'error' });
            }
          });
        });
      }
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('call-ivr-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await cApi('/api/calls/ivr', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          greetingText: f.greetingText.value.trim(),
          menuOptions: [
            { digit: '1', label: 'Sales', action: 'forward', target: f.opt1Target.value.trim() },
            { digit: '2', label: 'Voicemail', action: 'voicemail', target: '' },
          ],
        }),
      });
      f.reset();
      callCtx.showToast('IVR menu saved!');
      await refreshCallsModal();
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('call-softphone-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await cApi('/api/calls/softphone/log', {
        method: 'POST',
        body: JSON.stringify({
          toPhone: f.toPhone.value.trim(),
          durationSeconds: Number(f.durationSeconds.value || 0),
          status: f.status.value,
          notes: f.notes.value.trim(),
        }),
      });
      f.reset();
      callCtx.showToast('Call logged!');
      await refreshCallsModal();
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-softphone-token')?.addEventListener('click', async () => {
    try {
      const data = await cApi('/api/calls/softphone/token');
      callCtx.showToast(`WebRTC token minted for ${data.identity}!`);
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('voice-ai-agent-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const nums = String(f.enabledNumbers.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await cApi('/api/calls/voice-ai/agents', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          pipelineMode: f.pipelineMode.value,
          aiAgentId: f.aiAgentId.value || null,
          defaultCalendarId: f.defaultCalendarId.value || null,
          voiceId: f.voiceId.value,
          maxCallSeconds: Number(f.maxCallSeconds.value || 300),
          greeting: f.greeting.value.trim(),
          recordingDisclosureText: f.recordingDisclosureText.value.trim(),
          fallbackTransferNumber: f.fallbackTransferNumber.value.trim(),
          enabledNumbers: nums,
          smsFollowupEnabled: f.smsFollowupEnabled.checked,
          isActive: f.isActive.checked,
        }),
      });
      callCtx.showToast('Voice AI receptionist saved!');
      await refreshCallsModal();
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-voice-ai-preview-twiml')?.addEventListener('click', async () => {
    const f = document.getElementById('voice-ai-agent-form');
    const pre = document.getElementById('voice-ai-twiml-preview');
    if (!f || !pre) return;
    try {
      const data = await cApi('/api/calls/voice-ai/preview-twiml', {
        method: 'POST',
        body: JSON.stringify({
          recordingDisclosureText: f.recordingDisclosureText.value.trim(),
          fallbackTransferNumber: f.fallbackTransferNumber.value.trim(),
          maxCallSeconds: Number(f.maxCallSeconds.value || 300),
        }),
      });
      pre.textContent = data.xml || '';
      pre.classList.remove('hidden');
      callCtx.showToast(`Preview mode: ${data.mode}`);
    } catch (err) {
      callCtx.showToast(err, { type: 'error' });
    }
  });
}
