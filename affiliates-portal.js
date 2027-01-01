(function () {
  var slug = document.body.getAttribute('data-program-slug') || '';
  var msgEl = document.getElementById('aff-msg');
  var authGrid = document.getElementById('aff-auth-grid');
  var dashEl = document.getElementById('aff-dash');
  var tokKey = 'lp_aff_token';

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(c) { return '$' + (Number(c || 0) / 100).toFixed(2); }
  function setMsg(t, bad) {
    if (!msgEl) return;
    msgEl.textContent = t;
    msgEl.style.color = bad ? '#B91C1C' : '#1F4E3A';
  }

  async function loadDash(token) {
    var r = await fetch('/api/public/affiliates/dashboard', { headers: { Authorization: 'Bearer ' + token } });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) { localStorage.removeItem(tokKey); return; }
    authGrid.classList.add('hidden');
    dashEl.classList.remove('hidden');
    var swipes = (d.program.swipeAssets || []).map(function (a) {
      return '<div style="padding:8px;border:1px solid #E6E3DC;border-radius:8px;margin-top:6px;"><strong>' + esc(a.title) + '</strong><div style="font-size:0.84rem;color:#57534E;white-space:pre-wrap;">' + esc(a.body) + '</div></div>';
    }).join('');
    dashEl.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;"><strong>Welcome, ' + esc(d.affiliate.name) + ' (' + esc(d.affiliate.status) + ')</strong><button id="aff-logout" class="btn">Sign Out</button></div>' +
      '<div style="margin-top:10px;padding:10px;background:#FAF9F7;border:1px solid #E6E3DC;border-radius:8px;font-size:0.85rem;">Your Referral Link: <code>' + esc(d.affiliate.referralLink) + '</code></div>' +
      '<div class="stats">' +
        '<div class="stat"><div class="muted">Clicks</div><strong style="font-size:1.2rem;">' + d.stats.clicks + '</strong></div>' +
        '<div class="stat"><div class="muted">Pending</div><strong style="font-size:1.2rem;">' + fmt(d.stats.pendingCents) + '</strong></div>' +
        '<div class="stat"><div class="muted">Approved</div><strong style="font-size:1.2rem;">' + fmt(d.stats.approvedCents) + '</strong></div>' +
        '<div class="stat"><div class="muted">Paid</div><strong style="font-size:1.2rem;">' + fmt(d.stats.paidCents) + '</strong></div>' +
      '</div>' +
      (swipes ? '<h3>Swipe Assets</h3>' + swipes : '') +
      '<h3>Payout History</h3>' +
      ((d.payouts || []).map(function (p) { return '<div class="muted" style="padding:4px 0;border-bottom:1px solid #E6E3DC;">' + fmt(p.amountCents) + ' ' + esc(p.currency) + ' · ' + esc(p.status) + ' · ref ' + esc(p.reference) + '</div>'; }).join('') || '<div class="muted">No payouts yet.</div>');
    document.getElementById('aff-logout').onclick = function () { localStorage.removeItem(tokKey); location.reload(); };
  }

  document.getElementById('aff-signup-form')?.addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.currentTarget;
    var r = await fetch('/api/public/affiliates/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        programSlug: slug, name: f.name.value, email: f.email.value, password: f.password.value,
        payoutMethod: f.payoutMethod.value, payoutDetails: f.payoutDetails.value, parentRef: f.parentRef.value,
      }),
    });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) return setMsg(d.error || 'Signup failed.', true);
    localStorage.setItem(tokKey, d.token);
    setMsg('Welcome aboard! Code: ' + d.affiliate.referralCode);
    loadDash(d.token);
  });

  document.getElementById('aff-login-form')?.addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.currentTarget;
    var r = await fetch('/api/public/affiliates/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: f.email.value, password: f.password.value }),
    });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) return setMsg(d.error || 'Login failed.', true);
    localStorage.setItem(tokKey, d.token);
    loadDash(d.token);
  });

  var existing = localStorage.getItem(tokKey);
  if (existing) loadDash(existing);
})();
