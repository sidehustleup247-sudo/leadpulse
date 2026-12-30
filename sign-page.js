(function () {
  var token = document.body.getAttribute('data-token') || '';
  if (!token) return;
  var errEl = document.getElementById('sign-error');
  var okEl = document.getElementById('sign-success');
  var form = document.getElementById('sign-form');
  var fieldsBox = document.getElementById('sign-fields-container');
  var otpBox = document.getElementById('otp-box');
  var embedWrap = document.getElementById('documenso-embed-wrap');

  function showErr(m) {
    errEl.textContent = m || '';
    errEl.classList.toggle('hidden', !m);
  }
  function showOk(m) {
    okEl.textContent = m || '';
    okEl.classList.toggle('hidden', !m);
  }
  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  async function load() {
    var r = await fetch('/api/public/sign/' + encodeURIComponent(token));
    var d = await r.json();
    if (!r.ok) {
      document.getElementById('sign-title').textContent = 'Signing Link Unavailable';
      document.getElementById('sign-status').textContent = 'Blocked';
      showErr((d.error || 'This signing link may be expired or already used.') + ' Ask the sender to issue a fresh signing link.');
      return;
    }
    document.getElementById('sign-title').textContent = d.document.title;
    document.getElementById('sign-status').textContent = d.signer.status;
    document.getElementById('sign-meta').textContent =
      'Signer: ' + d.signer.fullName + ' (' + d.signer.roleName + ') · Order #' + d.signer.signingOrder +
      ' · Original SHA-256: ' + (d.document.originalPdfSha256 || '').slice(0, 16) + '…';

    if (d.document.documensoEmbedUrl) {
      embedWrap.classList.remove('hidden');
      document.getElementById('documenso-frame').src = d.document.documensoEmbedUrl;
    }
    if (d.signer.requireOtpChannel && d.signer.requireOtpChannel !== 'none' && !d.signer.otpVerifiedAt) {
      otpBox.classList.remove('hidden');
    }
    if (d.signer.status === 'signed') {
      showOk('You have already signed this document.');
      return;
    }
    fieldsBox.innerHTML = (d.fields || [])
      .map(function (f) {
        return (
          '<label>' + esc(f.label || f.fieldType) + (f.required ? ' *' : '') + '</label>' +
          '<input data-field-id="' + esc(f.id) + '" placeholder="' + esc(f.fieldType) + '"' + (f.required ? ' required' : '') + ' />'
        );
      })
      .join('');
    form.classList.remove('hidden');
  }

  document.getElementById('btn-send-otp').addEventListener('click', async function () {
    showErr('');
    var r = await fetch('/api/public/sign/' + encodeURIComponent(token) + '/send-otp', { method: 'POST' });
    var d = await r.json();
    if (!r.ok) showErr(d.error || 'Could not send OTP');
    else showOk('Verification code sent via ' + d.channel.toUpperCase() + '.');
  });

  document.getElementById('btn-verify-otp').addEventListener('click', async function () {
    showErr('');
    var code = document.getElementById('otp-code-input').value.trim();
    var r = await fetch('/api/public/sign/' + encodeURIComponent(token) + '/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code }),
    });
    var d = await r.json();
    if (!r.ok) showErr(d.error || 'Invalid OTP');
    else { otpBox.classList.add('hidden'); showOk('Identity verified.'); }
  });

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    showErr('');
    var fieldValues = {};
    fieldsBox.querySelectorAll('[data-field-id]').forEach(function (el) {
      fieldValues[el.getAttribute('data-field-id')] = el.value;
    });
    var r = await fetch('/api/public/sign/' + encodeURIComponent(token) + '/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consentAccepted: document.getElementById('esign-consent').checked,
        consentCopy: document.getElementById('esign-consent-copy').textContent.trim(),
        signatureType: document.getElementById('sig-type').value,
        signatureData: document.getElementById('sig-data').value.trim(),
        fieldValues: fieldValues,
      }),
    });
    var d = await r.json();
    if (!r.ok) { showErr(d.error || 'Could not complete signing'); return; }
    form.classList.add('hidden');
    showOk(
      d.status === 'completed'
        ? '✓ Document completed & sealed! Final SHA-256: ' + d.finalSha256
        : '✓ Signature recorded! Waiting for remaining signer(s).'
    );
  });

  document.getElementById('btn-decline-sign').addEventListener('click', async function () {
    var reason = window.prompt('Reason for declining?', 'Need revisions');
    if (reason === null) return;
    var r = await fetch('/api/public/sign/' + encodeURIComponent(token) + '/decline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason }),
    });
    if (r.ok) { form.classList.add('hidden'); showErr('Document declined.'); }
  });

  load();
})();
