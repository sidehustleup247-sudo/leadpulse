(function () {
  var script = document.currentScript;
  if (!script) return;
  var poolKey = script.getAttribute('data-pool-key');
  if (!poolKey) return;
  var origin = new URL(script.src).origin;
  var storageKey = 'lp_dni_tok_' + poolKey;

  function formatDisplay(e164) {
    var m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || '');
    return m ? '(' + m[1] + ') ' + m[2] + '-' + m[3] : e164;
  }

  function swapDomPhone(oldTarget, newE164) {
    if (!newE164) return;
    var display = formatDisplay(newE164);
    var oldDigits = String(oldTarget || '').replace(/\D/g, '');
    var links = document.querySelectorAll('a[href^="tel:"]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var hrefDigits = (a.getAttribute('href') || '').replace(/\D/g, '');
      if (!oldDigits || hrefDigits.indexOf(oldDigits) !== -1) {
        a.setAttribute('href', 'tel:' + newE164);
        if (a.textContent && /\d{3}/.test(a.textContent)) {
          a.textContent = display;
        }
      }
    }
    if (!oldTarget) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && node.nodeValue.indexOf(oldTarget) !== -1) {
        node.nodeValue = node.nodeValue.split(oldTarget).join(display);
      }
    }
  }

  function readParams() {
    var p = new URLSearchParams(window.location.search);
    var vid = localStorage.getItem('lp_dni_vid');
    if (!vid) {
      vid = 'v_' + Math.random().toString(36).slice(2, 12);
      try { localStorage.setItem('lp_dni_vid', vid); } catch (e) {}
    }
    return {
      poolKey: poolKey,
      existingSessionToken: (function () {
        try { return localStorage.getItem(storageKey) || undefined; } catch (e) { return undefined; }
      })(),
      visitorId: vid,
      utmSource: p.get('utm_source') || '',
      utmMedium: p.get('utm_medium') || '',
      utmCampaign: p.get('utm_campaign') || '',
      utmTerm: p.get('utm_term') || '',
      utmContent: p.get('utm_content') || '',
      gclid: p.get('gclid') || '',
      fbclid: p.get('fbclid') || '',
      referrer: document.referrer || '',
      landingUrl: window.location.href,
    };
  }

  fetch(origin + '/api/dni/assign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(readParams()),
  })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (!data || !data.assignedPhone) return;
      try { localStorage.setItem(storageKey, data.sessionToken); } catch (e) {}
      swapDomPhone(data.swapTarget || script.getAttribute('data-target-phone') || '', data.assignedPhone);
      setInterval(function () {
        fetch(origin + '/api/dni/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken: data.sessionToken }),
        }).catch(function () {});
      }, 5 * 60 * 1000);
    })
    .catch(function () {});
})();
