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
        '<div style="width:48px;height:48px;border-radius:999px;background:#047857;color:#fff;display:grid;place-items:center;margin:0 auto 12px;font-size:1.3rem;" aria-hidden="true">✓</div>' +
        '<h2>Booking Confirmed!</h2>' +
        '<p><strong>' +
        esc(calData.name) +
        '</strong></p>' +
        '<p>' +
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
        '<p style="margin-top:12px;"><a href="' +
        esc(data.manageUrl) +
        '">Reschedule or Cancel Booking</a></p>';
      notifyHeight();
    } catch {
      showErr('Network error while booking.');
      btn.disabled = false;
      btn.textContent = 'Confirm Booking';
    }
  });

  loadMeta();
})();
