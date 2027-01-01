(function () {
  var slug = document.body.getAttribute('data-slug') || '';
  if (!slug) return;
  var calData = null;
  var selectedSlot = null;
  var tzInput = document.getElementById('tz-select');
  var dateInput = document.getElementById('date-input');
  var errBox = document.getElementById('err-box');
  var slotsBox = document.getElementById('slots-box');
  var bookForm = document.getElementById('book-form');
  var confirmBox = document.getElementById('confirm-box');
  var svcSelect = document.getElementById('service-select');
  var params = new URLSearchParams(location.search);
  var browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  tzInput.value = params.get('tz') || browserTz;
  var tomorrow = new Date(Date.now() + 86400000);
  dateInput.value = params.get('date') || tomorrow.toISOString().slice(0, 10);

  function showErr(msg) {
    errBox.textContent = msg || '';
    errBox.style.display = msg ? 'block' : 'none';
  }
  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function notifyHeight() {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: 'lp_booking_resize', height: document.body.scrollHeight + 24 },
        '*'
      );
    }
  }

  async function loadMeta() {
    var res = await fetch('/api/public/calendars/' + encodeURIComponent(slug));
    var data = await res.json();
    if (!res.ok) {
      showErr((data.error || 'Calendar not found') + ' — double-check the booking link or contact the host for an updated URL.');
      return;
    }
    calData = data.calendar;
    if (
      calData.calendarType === 'service_menu' &&
      Array.isArray(calData.serviceMenu) &&
      calData.serviceMenu.length
    ) {
      document.getElementById('service-wrap').classList.remove('hidden');
      svcSelect.innerHTML = calData.serviceMenu
        .map(function (s) {
          return (
            '<option value="' +
            esc(s.id) +
            '">' +
            esc(s.name) +
            ' (' +
            s.durationMinutes +
            ' min' +
            (s.priceCents > 0 ? ' · $' + (s.priceCents / 100).toFixed(2) : '') +
            ')</option>'
          );
        })
        .join('');
    }
    var intakeEl = document.getElementById('intake-fields');
    if (Array.isArray(data.intakeFields) && data.intakeFields.length) {
      intakeEl.innerHTML = data.intakeFields
        .map(function (f) {
          var req = f.required ? ' required' : '';
          if (f.type === 'dropdown' || f.type === 'radio') {
            return (
              '<label>' +
              esc(f.label) +
              (f.required ? ' *' : '') +
              '</label><select data-intake="' +
              esc(f.key) +
              '"' +
              req +
              '><option value="">Select...</option>' +
              f.options
                .map(function (o) {
                  return '<option value="' + esc(o) + '">' + esc(o) + '</option>';
                })
                .join('') +
              '</select>'
            );
          }
          if (f.type === 'long_text') {
            return (
              '<label>' +
              esc(f.label) +
              (f.required ? ' *' : '') +
              '</label><textarea rows="2" data-intake="' +
              esc(f.key) +
              '"' +
              req +
              '></textarea>'
            );
          }
          return (
            '<label>' +
            esc(f.label) +
            (f.required ? ' *' : '') +
            '</label><input type="text" data-intake="' +
            esc(f.key) +
            '"' +
            req +
            ' />'
          );
        })
        .join('');
    }
    await loadSlots();
  }

  async function loadSlots() {
    showErr('');
    selectedSlot = null;
    bookForm.classList.add('hidden');
    slotsBox.innerHTML = '<div class="muted">Loading slots...</div>';
    var qs = new URLSearchParams({ date: dateInput.value, tz: tzInput.value || 'UTC' });
    if (svcSelect.value) qs.set('serviceId', svcSelect.value);
    var res = await fetch('/api/public/calendars/' + encodeURIComponent(slug) + '/slots?' + qs.toString());
    var data = await res.json();
    if (!res.ok) {
      slotsBox.innerHTML = '';
      showErr(data.error || 'Could not load slots');
      return;
    }
    if (!data.slots || !data.slots.length) {
      slotsBox.innerHTML =
        '<div class="muted" style="grid-column:1/-1;">No available times on this date.</div>';
      notifyHeight();
      return;
    }
    slotsBox.innerHTML = data.slots
      .map(function (s, idx) {
        var tag = s.ambiguousOccurrence
          ? 'DST #' + (s.ambiguousOccurrence === 'first' ? '1' : '2')
          : calData && calData.calendarType === 'class_group'
          ? s.seatsRemaining + ' left'
          : '';
        return (
          '<button type="button" class="slot-btn" data-idx="' +
          idx +
          '">' +
          esc(s.visitorLocalTime) +
          (tag ? '<small>' + esc(tag) + '</small>' : '') +
          '</button>'
        );
      })
      .join('');
    slotsBox.querySelectorAll('.slot-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        slotsBox.querySelectorAll('.slot-btn').forEach(function (b) {
          b.classList.remove('active');
        });
        btn.classList.add('active');
        selectedSlot = data.slots[Number(btn.getAttribute('data-idx'))];
        document.getElementById('selected-summary').textContent =
          'Selected: ' +
          selectedSlot.visitorDate +
          ' at ' +
          selectedSlot.visitorLocalTime +
          ' (' +
          selectedSlot.visitorTimezone +
          ') · ' +
          selectedSlot.durationMinutes +
          ' min';
        bookForm.classList.remove('hidden');
        notifyHeight();
      });
    });
    notifyHeight();
  }

  dateInput.addEventListener('change', loadSlots);
  tzInput.addEventListener('change', loadSlots);
  svcSelect.addEventListener('change', loadSlots);

  bookForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    if (!selectedSlot) {
      showErr('Please select a time slot.');
      return;
    }
    var btn = document.getElementById('submit-btn');
    btn.disabled = true;
    btn.textContent = 'Booking...';
    showErr('');
    var intakeAnswers = {};
    document.querySelectorAll('[data-intake]').forEach(function (el) {
      intakeAnswers[el.getAttribute('data-intake')] = el.value;
    });
    try {
      var res = await fetch('/api/public/calendars/' + encodeURIComponent(slug) + '/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startsAt: selectedSlot.startsAt,
          visitorTimezone: tzInput.value || 'UTC',
          visitorName: document.getElementById('v-name').value.trim(),
          visitorEmail: document.getElementById('v-email').value.trim(),
          visitorPhone: document.getElementById('v-phone').value.trim(),
          serviceId: svcSelect.value || null,
          intakeAnswers: intakeAnswers,
          notes: document.getElementById('v-notes').value.trim(),
        }),
      });
      var data = await res.json();
      if (!res.ok) {
        showErr(data.error || 'Could not complete booking.');
        btn.disabled = false;
        btn.textContent = 'Confirm Booking';
        if (res.status === 409) await loadSlots();
        return;
      }
      document.getElementById('booking-flow').classList.add('hidden');
      confirmBox.classList.remove('hidden');
      var b = data.booking;
      confirmBox.innerHTML =
        '<div class="lp-complete-check" style="background:#E6F1EC;color:#2D6A4F;" aria-hidden="true">' +
        '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' +
        '</div>' +
        '<h2>Booking Confirmed</h2>' +
        '<p><strong>' +
        esc(calData.name) +
        '</strong></p>' +
        '<p style="font-variant-numeric:tabular-nums;">' +
        esc(selectedSlot.visitorDate) +
        ' at ' +
        esc(selectedSlot.visitorLocalTime) +
        ' (' +
        esc(selectedSlot.visitorTimezone) +
        ')</p>' +
        (b.conferenceUrl
          ? '<p><strong>Meeting Link:</strong> <a href="' +
            esc(b.conferenceUrl) +
            '" target="_blank" rel="noopener">' +
            esc(b.conferenceUrl) +
            '</a></p>'
          : '') +
        (b.depositClientSecret
          ? '<p class="muted">Deposit payment intent created: <code>' +
            esc(b.depositPaymentIntentId) +
            '</code></p>'
          : '') +
        '<ol class="lp-next-steps">' +
        '<li><span class="lp-next-step-num" aria-hidden="true">1</span><span><strong>Calendar invite sent</strong> — check your inbox for the confirmation and meeting details.</span></li>' +
        '<li><span class="lp-next-step-num" aria-hidden="true">2</span><span><strong>Friendly reminder</strong> — we will remind you before the session starts so you never miss it.</span></li>' +
        '<li><span class="lp-next-step-num" aria-hidden="true">3</span><span><strong>Need to adjust?</strong> — use the link below anytime to reschedule or cancel in one click.</span></li>' +
        '</ol>' +
        '<p class="lp-trust-note" style="justify-content:center;">Your contact details stay private and are only used for this booking.</p>' +
        '<div class="lp-confirm-actions">' +
        '<a class="lp-btn lp-btn-primary" href="' +
        esc(data.manageUrl) +
        '">Reschedule or Cancel</a>' +
        '<button type="button" class="lp-btn lp-btn-secondary" id="btn-print-booking">Print Confirmation</button>' +
        '</div>';
      var printBtn = document.getElementById('btn-print-booking');
      if (printBtn) printBtn.addEventListener('click', function () { window.print(); });
      notifyHeight();
    } catch {
      showErr('Network error while booking.');
      btn.disabled = false;
      btn.textContent = 'Confirm Booking';
    }
  });

  loadMeta();
})();
