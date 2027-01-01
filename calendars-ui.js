const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let calCtx = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};

const calState = {
  calendars: [],
  members: [],
  intakeForms: [],
  bookings: [],
  connections: [],
  selectedCalendarId: null,
  refreshSeq: 0,
};

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function getSelectedCalendar() {
  return (
    calState.calendars.find((c) => c.id === calState.selectedCalendarId) ||
    calState.calendars[0] ||
    null
  );
}

function renderCalendarsView() {
  const esc = calCtx.escapeHtml;
  const authNote = document.getElementById('cal-auth-notice');
  const workspacePane = document.getElementById('cal-workspace-content');
  if (!authNote || !workspacePane) return;

  if (!calCtx.store?.session) {
    authNote.classList.remove('hidden');
    workspacePane.classList.add('hidden');
    return;
  }
  authNote.classList.add('hidden');
  workspacePane.classList.remove('hidden');

  // Intake form select options
  const formSelect = document.getElementById('cal-create-intake');
  if (formSelect) {
    formSelect.innerHTML =
      `<option value="">None</option>` +
      calState.intakeForms
        .map((f) => `<option value="${esc(f.id)}">${esc(f.name)} (/f/${esc(f.slug)})</option>`)
        .join('');
  }

  // Calendar list
  const listEl = document.getElementById('cal-list');
  if (listEl) {
    if (!calState.calendars.length) {
      listEl.innerHTML = window.__lpEmptyState
        ? window.__lpEmptyState({
            title: 'No calendars yet',
            body: 'Create a 1:1, round-robin, or group booking calendar to publish your /book link.',
          })
        : `<div class="muted" style="font-size:0.86rem;">No calendars yet. Create your first booking calendar on the left.</div>`;
    } else {
      const selected = getSelectedCalendar();
      calState.selectedCalendarId = selected?.id || null;
      listEl.innerHTML = calState.calendars
        .map((c) => {
          const active = c.id === calState.selectedCalendarId;
          const shareUrl = `${window.location.origin}/book/${encodeURIComponent(c.slug)}`;
          return `
            <div class="cal-item ${active ? 'active' : ''}" data-cal-id="${esc(c.id)}">
              <div class="row-inline" style="justify-content:space-between;">
                <strong style="display:inline-flex;align-items:center;gap:6px;">
                  <span style="width:10px;height:10px;border-radius:999px;background:${esc(c.color || '#9A4320')};display:inline-block;"></span>
                  ${esc(c.name)}
                </strong>
                <span class="pill pill-blue">${esc(c.calendarType.replace('_', ' '))}</span>
              </div>
              <div class="muted" style="font-size:0.78rem;margin-top:4px;">
                ${c.durationMinutes} min · ${esc(c.timezone)}${c.capacity > 1 ? ` · Cap ${c.capacity}` : ''}${c.depositAmountCents > 0 ? ` · $${(c.depositAmountCents / 100).toFixed(2)} deposit` : ''}
              </div>
              <div class="row-inline" style="gap:6px;margin-top:8px;flex-wrap:wrap;">
                <a class="btn btn-secondary btn-sm" href="${esc(shareUrl)}" target="_blank" rel="noopener">Open /book/${esc(c.slug)} ↗</a>
                <button type="button" class="btn btn-secondary btn-sm" data-copy-embed="${esc(c.slug)}">Copy Embed</button>
                <button type="button" class="btn btn-secondary btn-sm" data-del-cal="${esc(c.id)}">Delete</button>
              </div>
            </div>`;
        })
        .join('');

      listEl.querySelectorAll('.cal-item').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('button, a')) return;
          calState.selectedCalendarId = el.dataset.calId;
          renderCalendarsView();
        });
      });

      listEl.querySelectorAll('[data-copy-embed]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const slug = btn.getAttribute('data-copy-embed');
          const snippet = `<script src="${window.location.origin}/book-widget.js" data-calendar-slug="${slug}" data-mode="inline"></script>`;
          try {
            await navigator.clipboard.writeText(snippet);
            calCtx.showToast('Booking widget embed snippet copied!');
          } catch {
            calCtx.showToast(snippet);
          }
        });
      });

      listEl.querySelectorAll('[data-del-cal]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-del-cal');
          try {
            await apiJson(`/api/calendars/${id}`, { method: 'DELETE' });
            calState.calendars = calState.calendars.filter((c) => c.id !== id);
            if (calState.selectedCalendarId === id) {
              calState.selectedCalendarId = calState.calendars[0]?.id || null;
            }
            renderCalendarsView();
            calCtx.showToast('Calendar deleted');
          } catch (err) {
            calCtx.showToast(err, { type: 'error' });
          }
        });
      });
    }
  }

  // Selected calendar rules & overrides panel
  renderRulesEditor();
  renderConnections();
  renderBookingsTable();
}

function renderRulesEditor() {
  const esc = calCtx.escapeHtml;
  const wrap = document.getElementById('cal-rules-wrap');
  const title = document.getElementById('cal-selected-title');
  const embedPreview = document.getElementById('cal-embed-snippet');
  const cal = getSelectedCalendar();
  if (!wrap || !title) return;

  if (!cal) {
    title.textContent = 'Select a calendar';
    wrap.innerHTML = `<div class="muted" style="font-size:0.84rem;">Choose a calendar to manage weekly hours, date overrides, and hosts.</div>`;
    if (embedPreview) embedPreview.value = '';
    return;
  }

  title.textContent = `Schedule: ${cal.name}`;
  if (embedPreview) {
    embedPreview.value = `<script src="${window.location.origin}/book-widget.js" data-calendar-slug="${cal.slug}" data-mode="inline"></script>`;
  }

  const ruleRows = DAYS.map((label, dow) => {
    const existing = (cal.rules || []).find((r) => r.dayOfWeek === dow && !r.hostUserId);
    const active = existing ? existing.isActive !== false : dow >= 1 && dow <= 5;
    const start = existing?.startTime || '09:00';
    const end = existing?.endTime || '17:00';
    return `
      <div class="cal-rule-row">
        <label style="min-width:60px;font-weight:600;display:flex;align-items:center;gap:6px;">
          <input type="checkbox" data-rule-dow="${dow}" ${active ? 'checked' : ''} /> ${label}
        </label>
        <input type="time" data-rule-start="${dow}" value="${esc(start)}" style="width:120px;padding:4px 6px;" />
        <span class="muted">to</span>
        <input type="time" data-rule-end="${dow}" value="${esc(end)}" style="width:120px;padding:4px 6px;" />
      </div>`;
  }).join('');

  const overridesHtml = (cal.overrides || []).length
    ? cal.overrides
        .map(
          (o) => `
        <div class="row-inline" style="justify-content:space-between;font-size:0.8rem;padding:4px 0;border-bottom:1px solid var(--border);">
          <span><strong>${esc(o.overrideDate)}</strong> — ${o.isUnavailable ? 'Unavailable' : `${esc(o.startTime)}–${esc(o.endTime)}`} ${o.reason ? `(${esc(o.reason)})` : ''}</span>
          <button type="button" class="btn btn-secondary btn-sm" data-del-ov="${esc(o.id)}">✕</button>
        </div>`
        )
        .join('')
    : `<div class="muted" style="font-size:0.8rem;">No date overrides configured.</div>`;

  wrap.innerHTML = `
    <div style="margin-bottom:12px;">
      ${ruleRows}
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-cal-rules" style="margin-top:8px;">Save Weekly Hours</button>
    </div>
    <div style="border-top:1px solid var(--border);padding-top:10px;">
      <div class="muted" style="font-weight:700;font-size:0.8rem;margin-bottom:6px;">Date Overrides (Blackout or Custom Hours)</div>
      <div class="row-inline" style="gap:6px;flex-wrap:wrap;margin-bottom:8px;">
        <input type="date" id="cal-ov-date" style="width:148px;" />
        <select id="cal-ov-type" style="width:130px;">
          <option value="unavailable">Unavailable</option>
          <option value="custom">Custom Hours</option>
        </select>
        <input type="time" id="cal-ov-start" value="10:00" style="width:105px;" />
        <input type="time" id="cal-ov-end" value="14:00" style="width:105px;" />
        <input type="text" id="cal-ov-reason" placeholder="Holiday / PTO" style="flex:1;min-width:120px;" />
        <button type="button" class="btn btn-secondary btn-sm" id="btn-add-cal-ov">Add Override</button>
      </div>
      <div>${overridesHtml}</div>
    </div>`;

  document.getElementById('btn-save-cal-rules')?.addEventListener('click', async () => {
    const rules = [];
    for (let dow = 0; dow < 7; dow++) {
      const cb = wrap.querySelector(`[data-rule-dow="${dow}"]`);
      if (!cb?.checked) continue;
      const startTime = wrap.querySelector(`[data-rule-start="${dow}"]`)?.value || '09:00';
      const endTime = wrap.querySelector(`[data-rule-end="${dow}"]`)?.value || '17:00';
      rules.push({ dayOfWeek: dow, startTime, endTime, isActive: true });
    }
    try {
      const res = await apiJson(`/api/calendars/${cal.id}/rules`, {
        method: 'POST',
        body: JSON.stringify({ rules }),
      });
      cal.rules = res.rules;
      calCtx.showToast('Weekly availability saved!');
    } catch (err) {
      calCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-add-cal-ov')?.addEventListener('click', async () => {
    const overrideDate = document.getElementById('cal-ov-date')?.value;
    if (!overrideDate) {
      calCtx.showToast('Pick a date for the override.');
      return;
    }
    const isUnavailable = document.getElementById('cal-ov-type')?.value === 'unavailable';
    try {
      const res = await apiJson(`/api/calendars/${cal.id}/overrides`, {
        method: 'POST',
        body: JSON.stringify({
          overrideDate,
          isUnavailable,
          startTime: isUnavailable ? null : document.getElementById('cal-ov-start')?.value || '10:00',
          endTime: isUnavailable ? null : document.getElementById('cal-ov-end')?.value || '14:00',
          reason: document.getElementById('cal-ov-reason')?.value.trim() || '',
        }),
      });
      cal.overrides = [...(cal.overrides || []), res.override];
      renderRulesEditor();
      calCtx.showToast('Date override added');
    } catch (err) {
      calCtx.showToast(err, { type: 'error' });
    }
  });

  wrap.querySelectorAll('[data-del-ov]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ovId = btn.getAttribute('data-del-ov');
      try {
        await apiJson(`/api/calendars/${cal.id}/overrides/${ovId}`, { method: 'DELETE' });
        cal.overrides = (cal.overrides || []).filter((o) => o.id !== ovId);
        renderRulesEditor();
        calCtx.showToast('Override removed');
      } catch (err) {
        calCtx.showToast(err, { type: 'error' });
      }
    });
  });
}

function renderConnections() {
  const esc = calCtx.escapeHtml;
  const el = document.getElementById('cal-connections-list');
  if (!el) return;
  if (!calState.connections.length) {
    el.innerHTML = `<div class="muted" style="font-size:0.82rem;">No external calendars connected yet. Connect Google Calendar or Microsoft Outlook for 2-way busy-block sync &amp; auto-Meet/Teams links.</div>`;
    return;
  }
  el.innerHTML = calState.connections
    .map(
      (conn) => `
      <div class="row-inline" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:0.82rem;">
        <div>
          <strong>${esc(conn.provider === 'google' ? 'Google Calendar' : 'Microsoft Outlook')}</strong>
          <span class="muted">· ${esc(conn.accountEmail || 'Connected')}</span>
          <span class="pill ${conn.status === 'active' ? 'pill-green' : 'pill-amber'}">${esc(conn.status)}</span>
        </div>
        <div class="row-inline" style="gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm" data-renew-conn="${esc(conn.id)}">Renew Watch</button>
          <button type="button" class="btn btn-secondary btn-sm" data-disc-conn="${esc(conn.id)}">Disconnect</button>
        </div>
      </div>`
    )
    .join('');

  el.querySelectorAll('[data-renew-conn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiJson(`/api/calendar-connections/${btn.getAttribute('data-renew-conn')}/renew`, { method: 'POST' });
        calCtx.showToast('Webhook watch renewed!');
        await refreshCalendarsView();
      } catch (err) {
        calCtx.showToast(err, { type: 'error' });
      }
    });
  });
  el.querySelectorAll('[data-disc-conn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiJson(`/api/calendar-connections/${btn.getAttribute('data-disc-conn')}`, { method: 'DELETE' });
        calCtx.showToast('Disconnected calendar.');
        await refreshCalendarsView();
      } catch (err) {
        calCtx.showToast(err, { type: 'error' });
      }
    });
  });
}

function renderBookingsTable() {
  const esc = calCtx.escapeHtml;
  const tbody = document.getElementById('cal-bookings-tbody');
  if (!tbody) return;
  if (!calState.bookings.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">No bookings yet. Share a /book/slug link to accept appointments.</td></tr>`;
    return;
  }
  const calMap = new Map(calState.calendars.map((c) => [c.id, c.name]));
  tbody.innerHTML = calState.bookings
    .map((b) => {
      const pillClass =
        b.status === 'confirmed'
          ? 'pill-green'
          : b.status === 'cancelled'
          ? 'pill-amber'
          : 'pill-blue';
      return `
        <tr>
          <td><strong>${esc(b.visitorName)}</strong><div class="muted" style="font-size:0.76rem;">${esc(b.visitorEmail)}</div></td>
          <td>${esc(calMap.get(b.calendarId) || 'Calendar')}</td>
          <td>${esc(new Date(b.startsAt).toLocaleString())}<div class="muted" style="font-size:0.74rem;">${esc(b.visitorTimezone)}</div></td>
          <td>
            <span class="pill ${pillClass}">${esc(b.status)}</span>
            ${b.conferenceUrl ? `<div><a href="${esc(b.conferenceUrl)}" target="_blank" rel="noopener" style="font-size:0.74rem;">Meeting Link ↗</a></div>` : ''}
          </td>
          <td>
            <div class="row-inline" style="gap:4px;">
              <button type="button" class="btn btn-secondary btn-sm" data-bstatus="no_show" data-bid="${esc(b.id)}">No-Show</button>
              <button type="button" class="btn btn-secondary btn-sm" data-bstatus="cancelled" data-bid="${esc(b.id)}">Cancel</button>
            </div>
          </td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-bstatus]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-bid');
      const status = btn.getAttribute('data-bstatus');
      try {
        await apiJson(`/api/bookings/${id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status }),
        });
        calCtx.showToast(`Booking marked ${status}`);
        await refreshCalendarsView();
      } catch (err) {
        calCtx.showToast(err, { type: 'error' });
      }
    });
  });
}

export async function refreshCalendarsView() {
  if (!calCtx.store?.session) {
    calState.calendars = [];
    calState.bookings = [];
    calState.connections = [];
    renderCalendarsView();
    return;
  }
  const seq = ++calState.refreshSeq;
  try {
    const [calRes, bookRes, connRes] = await Promise.all([
      apiJson('/api/calendars'),
      apiJson('/api/bookings'),
      apiJson('/api/calendar-connections'),
    ]);
    if (seq !== calState.refreshSeq) return;
    calState.calendars = calRes.calendars || [];
    calState.members = calRes.members || [];
    calState.intakeForms = calRes.intakeForms || [];
    calState.bookings = bookRes.bookings || [];
    calState.connections = connRes.connections || [];
    if (!calState.selectedCalendarId && calState.calendars[0]) {
      calState.selectedCalendarId = calState.calendars[0].id;
    }
    renderCalendarsView();
  } catch (err) {
    if (seq === calState.refreshSeq) calCtx.showToast(err, { type: 'error' });
  }
}

export function initCalendarsModule(ctx) {
  calCtx = ctx;

  const typeSelect = document.getElementById('cal-create-type');
  const rrWrap = document.getElementById('cal-rr-mode-wrap');
  const capWrap = document.getElementById('cal-capacity-wrap');
  const syncTypeFields = () => {
    const v = typeSelect?.value || 'personal';
    rrWrap?.classList.toggle('hidden', v !== 'round_robin');
    capWrap?.classList.toggle('hidden', v !== 'class_group');
  };
  typeSelect?.addEventListener('change', syncTypeFields);
  syncTypeFields();

  document.getElementById('cal-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const fb = window.__lpFeedback;
    fb?.clearFieldErrors(f);
    if (!f.name.value.trim()) {
      fb?.showFieldError(f.name, 'Enter a calendar name.');
      return;
    }
    const payload = {
      name: f.name.value.trim(),
      description: f.description.value.trim(),
      calendarType: f.calendarType.value,
      roundRobinMode: f.roundRobinMode.value,
      timezone: f.timezone.value.trim() || 'America/New_York',
      durationMinutes: Number(f.durationMinutes.value || 30),
      slotIncrementMinutes: Number(f.slotIncrementMinutes.value || 30),
      bufferBeforeMinutes: Number(f.bufferBeforeMinutes.value || 0),
      bufferAfterMinutes: Number(f.bufferAfterMinutes.value || 0),
      minNoticeMinutes: Number(f.minNoticeMinutes.value || 60),
      bookingHorizonDays: Number(f.bookingHorizonDays.value || 60),
      dailyCap: f.dailyCap.value ? Number(f.dailyCap.value) : null,
      capacity: Number(f.capacity.value || 1),
      intakeFormId: f.intakeFormId.value || null,
      depositAmountCents: Math.round(Number(f.depositDollars.value || 0) * 100),
      autoConference: f.autoConference.value,
      color: f.color.value || '#9A4320',
    };
    const submitBtn = f.querySelector('button[type="submit"]');
    const run = async () => {
      try {
        const res = await apiJson('/api/calendars', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        f.reset();
        f.timezone.value = 'America/New_York';
        f.durationMinutes.value = '30';
        f.slotIncrementMinutes.value = '30';
        syncTypeFields();
      calState.calendars = [
        { ...res.calendar, hosts: [], rules: [], overrides: [] },
        ...calState.calendars,
      ];
      calState.selectedCalendarId = res.calendar.id;
      renderCalendarsView();
      calCtx.showToast(`Created calendar "${res.calendar.name}"!`, { type: 'success' });
      void refreshCalendarsView();
    } catch (err) {
      calCtx.showToast(err, { type: 'error', context: 'creating calendar', retry: run });
    }
    };
    await (fb ? fb.withButtonLoading(submitBtn, 'Creating...', run) : run());
  });

  document.getElementById('btn-connect-google-cal')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/calendar-connections/google/authorize', { method: 'POST' });
      if (res.authorizeUrl) window.location.href = res.authorizeUrl;
    } catch (err) {
      calCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-connect-ms-cal')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/calendar-connections/microsoft/authorize', { method: 'POST' });
      if (res.authorizeUrl) window.location.href = res.authorizeUrl;
    } catch (err) {
      calCtx.showToast(err, { type: 'error' });
    }
  });

  document.getElementById('btn-refresh-calendars')?.addEventListener('click', () => {
    void refreshCalendarsView();
  });

  renderCalendarsView();
}
