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
    var done = d.status === 'completed';
    okEl.classList.remove('hidden');
    okEl.innerHTML =
      '<div style="text-align:center;padding:8px 0;">' +
      '<div style="width:52px;height:52px;border-radius:999px;background:#E6F1EC;color:#2D6A4F;display:grid;place-items:center;margin:0 auto 12px;" aria-hidden="true">' +
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' +
      '</div>' +
      '<h3 style="margin:0 0 6px;">' + (done ? 'Document Completed & Sealed' : 'Signature Recorded') + '</h3>' +
      '<p style="margin:0 0 12px;font-size:.9rem;">' +
      (done
        ? 'All required parties have signed. Your tamper-evident copy is now locked.'
        : 'Thank you — we are now waiting for the remaining signer(s) to finish.') +
      '</p>' +
      (d.finalSha256
        ? '<p style="font-size:.76rem;word-break:break-all;margin:0 0 12px;">Verification hash: <code id="sign-final-hash">' + esc(d.finalSha256) + '</code></p>'
        : '') +
      '<ol style="text-align:left;list-style:none;padding:12px 14px;margin:0 0 12px;border-radius:10px;border:1px solid rgba(24,21,18,.1);background:rgba(24,21,18,.03);display:grid;gap:7px;font-size:.82rem;">' +
      '<li>1. Your electronic consent, IP address, and timestamp are logged in the audit trail.</li>' +
      '<li>2. ' + (done ? 'Copies of the signed document and completion certificate are sent to every signer.' : 'The next signer receives their secure link automatically.') + '</li>' +
      '<li>3. Keep this confirmation page or print a copy for your records.</li>' +
      '</ol>' +
      '<p style="font-size:.74rem;opacity:.8;margin:0 0 12px;">Protected by cryptographic integrity verification (SHA-256).</p>' +
      '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">' +
      '<button type="button" id="btn-print-signed">Print Confirmation</button>' +
      (d.finalSha256 ? '<button type="button" id="btn-copy-hash">Copy Verification Hash</button>' : '') +
      '</div></div>';
    document.getElementById('sign-status').textContent = done ? 'completed' : 'signed';
    var pr = document.getElementById('btn-print-signed');
    if (pr) pr.addEventListener('click', function () { window.print(); });
    var cp = document.getElementById('btn-copy-hash');
    if (cp) cp.addEventListener('click', function () {
      if (navigator.clipboard && d.finalSha256) navigator.clipboard.writeText(d.finalSha256).then(function () { cp.textContent = 'Copied!'; }).catch(function () {});
    });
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
