(function (w, d) {
  var sc = d.currentScript;
  var wsId = (sc && sc.getAttribute('data-workspace-id')) || '';
  var endpoint = ((sc && sc.getAttribute('data-endpoint')) || '').replace(/\/$/, '');
  var requireConsent = sc && sc.getAttribute('data-require-consent') === 'true';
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
  function track(eventType, extra) {
    if (!wsId || !consent) return false;
    var vid = getId('lp_vid', localStorage, 'v');
    var sid = getId('lp_sid', sessionStorage, 's');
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
      metadata: (extra && extra.metadata) || {},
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

  w.lpTrack = { track: track, identify: identify, grantConsent: grantConsent, revokeConsent: revokeConsent };
  if (consent) track('pageview');
  d.addEventListener('click', function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest('[data-lp-cta]') : null;
    if (el) track('cta_click', { ctaLabel: el.getAttribute('data-lp-cta') || el.textContent.trim().slice(0, 80) });
  }, { passive: true });
})(window, document);
