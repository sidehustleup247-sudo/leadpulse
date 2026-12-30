(function () {
  var token = document.body.getAttribute('data-token') || '';
  if (!token) return;
  var booking = null;
  var cal = null;
  var chosenStart = null;
  var msgEl = document.getElementById('status-msg');
  function msg(t, ok) {
    msgEl.innerHTML = t ? '<div class="msg ' + (ok ? 'ok' : 'err') + '">' + t + '</div>' : '';
  }
  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  async function load() {
    var r = await fetch('/api/public/bookings/manage/' + encodeURIComponent(token));
    var d = await r.json();
    if (!r.ok) {
      document.getElementById('details').innerHTML =
        '<p><strong>Booking link unavailable</strong></p><p class="muted">' +
        esc(d.error || 'This link may have expired or already been cancelled.') +
        ' Contact the host if you need a fresh booking link.</p>';
      return;
    }
    booking = d.booking;
    cal = d.calendar;
    document.getElementById('details').innerHTML =
      '<p><strong>' +
      esc(cal.name) +
      '</strong> — Status: <strong>' +
      esc(booking.status) +
      '</strong></p>' +
      '<p>Visitor: ' +
      esc(booking.visitorName) +
      ' (' +
      esc(booking.visitorEmail) +
      ')</p>' +
      '<p>Time: ' +
      esc(new Date(booking.startsAt).toLocaleString()) +
      '</p>' +
      (booking.conferenceUrl
        ? '<p>Link: <a href="' + esc(booking.conferenceUrl) + '" target="_blank">' + esc(booking.conferenceUrl) + '</a></p>'
        : '');
    if (booking.status !== 'cancelled') {
      document.getElementById('actions').style.display = 'block';
      var dIn = document.getElementById('resched-date');
      dIn.value = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      loadSlots();
    }
  }
  async function loadSlots() {
    chosenStart = null;
    document.getElementById('btn-reschedule').disabled = true;
    var box = document.getElementById('resched-slots');
    var dVal = document.getElementById('resched-date').value;
    var r = await fetch(
      '/api/public/calendars/' +
        encodeURIComponent(cal.slug) +
        '/slots?date=' +
        encodeURIComponent(dVal) +
        '&tz=' +
        encodeURIComponent(booking.visitorTimezone || 'UTC')
    );
    var d = await r.json();
    if (!r.ok || !d.slots || !d.slots.length) {
      box.innerHTML = '<span class="muted">No slots on this date.</span>';
      return;
    }
    box.innerHTML = d.slots
      .map(function (s) {
        return (
          '<button type="button" class="slot" data-start="' +
          esc(s.startsAt) +
          '">' +
          esc(s.visitorLocalTime) +
          '</button>'
        );
      })
      .join('');
    box.querySelectorAll('.slot').forEach(function (btn) {
      btn.addEventListener('click', function () {
        box.querySelectorAll('.slot').forEach(function (b) {
          b.classList.remove('active');
        });
        btn.classList.add('active');
        chosenStart = btn.getAttribute('data-start');
        document.getElementById('btn-reschedule').disabled = false;
      });
    });
  }
  document.getElementById('resched-date').addEventListener('change', loadSlots);
  document.getElementById('btn-reschedule').addEventListener('click', async function () {
    if (!chosenStart) return;
    var r = await fetch(
      '/api/public/bookings/manage/' + encodeURIComponent(token) + '/reschedule',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startsAt: chosenStart, visitorTimezone: booking.visitorTimezone }),
      }
    );
    var d = await r.json();
    if (!r.ok) {
      msg(esc(d.error || 'Could not reschedule'), false);
      return;
    }
    msg('Booking rescheduled successfully.', true);
    load();
  });
  document.getElementById('btn-cancel').addEventListener('click', async function () {
    var r = await fetch('/api/public/bookings/manage/' + encodeURIComponent(token) + '/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Cancelled via self-serve link' }),
    });
    var d = await r.json();
    if (!r.ok) {
      msg(esc(d.error || 'Could not cancel'), false);
      return;
    }
    msg('Booking cancelled.', true);
    document.getElementById('actions').style.display = 'none';
    load();
  });
  load();
})();
