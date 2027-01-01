(function (w, d) {
  var sc = d.currentScript;
  var wsId = (sc && sc.getAttribute('data-workspace-id')) || '';
  var endpoint = ((sc && sc.getAttribute('data-endpoint')) || '').replace(/\/$/, '');
  var requireConsent = sc && sc.getAttribute('data-require-consent') === 'true';
  var affModel = (sc && sc.getAttribute('data-aff-model')) || 'last_touch';
  var affDays = Number((sc && sc.getAttribute('data-aff-days')) || 30) || 30;
  var consent = !requireConsent || localStorage.getItem('lp_consent') === '1';

  function uid(p) {
    return p + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }
  function getId(key, store, p) {
    try {
      var v = store.getItem(key);
      if (!v) { v = uid(p); store.setItem(key, v); }
      return v;
    } catch (e) { return uid(p); }
  }
  function qp(name) {
    try { return new URLSearchParams(w.location.search).get(name) || ''; } catch (e) { return ''; }
  }
  function send(path, payload) {
    var url = endpoint + path;
    var body = JSON.stringify(payload);
    try {
      if (navigator.sendBeacon) {
        var blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }
    } catch (e) {}
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
  }
  function captureRef() {
    var code = (qp('ref') || qp('aff') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code) return getRef();
    try {
      var cur = localStorage.getItem('lp_ref') || '';
      var curTs = Number(localStorage.getItem('lp_ref_ts') || 0);
      var expired = !curTs || Date.now() - curTs > affDays * 86400000;
      if (affModel === 'first_touch' && cur && !expired) return cur;
      localStorage.setItem('lp_ref', code);
      localStorage.setItem('lp_ref_ts', String(Date.now()));
      d.cookie = 'lp_ref=' + encodeURIComponent(code) + '; max-age=' + (affDays * 86400) + '; path=/; SameSite=Lax';
    } catch (e) {}
    send('/api/public/affiliates/click', {
      workspaceId: wsId,
      referralCode: code,
      visitorId: getId('lp_vid', localStorage, 'v'),
      referrer: d.referrer || '',
      landingUrl: w.location.href,
    });
    return code;
  }
  function getRef() {
    try {
      var cur = localStorage.getItem('lp_ref') || '';
      var curTs = Number(localStorage.getItem('lp_ref_ts') || 0);
      if (cur && curTs && Date.now() - curTs <= affDays * 86400000) return cur;
    } catch (e) {}
    return '';
  }
  function track(eventType, extra) {
    if (!wsId || !consent) return false;
    var vid = getId('lp_vid', localStorage, 'v');
    var sid = getId('lp_sid', sessionStorage, 's');
    var refCode = getRef();
    var meta = (extra && extra.metadata) || {};
    if (refCode && !meta.refCode) meta.refCode = refCode;
    send('/api/track/event', {
      workspaceId: wsId,
      visitorId: vid,
      sessionId: sid,
      eventType: eventType || 'pageview',
      pageUrl: w.location.href,
      referrer: d.referrer || '',
      ctaLabel: (extra && extra.ctaLabel) || '',
      utmSource: qp('utm_source'),
      utmMedium: qp('utm_medium'),
      utmCampaign: qp('utm_campaign'),
      utmTerm: qp('utm_term'),
      utmContent: qp('utm_content'),
      gclid: qp('gclid'),
      fbclid: qp('fbclid'),
      msclkid: qp('msclkid'),
      ttclid: qp('ttclid'),
      consentGranted: consent,
      metadata: meta,
    });
    return true;
  }
  function identify(contactId) {
    if (!wsId || !contactId || !consent) return false;
    send('/api/track/stitch', { workspaceId: wsId, visitorId: getId('lp_vid', localStorage, 'v'), contactId: contactId });
    return true;
  }
  function grantConsent() {
    consent = true;
    try { localStorage.setItem('lp_consent', '1'); } catch (e) {}
    track('pageview');
  }
  function revokeConsent() {
    consent = false;
    try { localStorage.setItem('lp_consent', '0'); } catch (e) {}
  }

  w.lpTrack = { track: track, identify: identify, grantConsent: grantConsent, revokeConsent: revokeConsent, getRef: getRef };
  if (consent) { captureRef(); track('pageview'); }
  d.addEventListener('click', function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest('[data-lp-cta]') : null;
    if (el) track('cta_click', { ctaLabel: el.getAttribute('data-lp-cta') || el.textContent.trim().slice(0, 80) });
  }, { passive: true });
})(window, document);
