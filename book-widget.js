(function () {
  var script = document.currentScript;
  if (!script) return;
  var slug = script.getAttribute('data-calendar-slug');
  if (!slug) return;
  var mode = script.getAttribute('data-mode') || 'inline';
  var accent = script.getAttribute('data-color') || '#2563eb';
  var label = script.getAttribute('data-button-label') || 'Book a Time';
  var origin = new URL(script.src).origin;
  var src = origin + '/book/' + encodeURIComponent(slug) + '?embed=1';

  function makeIframe() {
    var iframe = document.createElement('iframe');
    iframe.src = src;
    iframe.title = 'LeadPulse Booking Calendar';
    iframe.style.width = '100%';
    iframe.style.minHeight = '520px';
    iframe.style.border = '1px solid #e2e8f0';
    iframe.style.borderRadius = '14px';
    iframe.style.background = '#fff';
    iframe.setAttribute('loading', 'lazy');
    return iframe;
  }

  if (mode === 'popup') {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText =
      'background:' +
      accent +
      ';color:#fff;border:0;border-radius:10px;padding:11px 18px;font-weight:700;cursor:pointer;font-family:inherit;font-size:14px;';
    script.parentNode.insertBefore(btn, script);

    btn.addEventListener('click', function () {
      var overlay = document.createElement('div');
      overlay.style.cssText =
        'position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:18px;z-index:99999;';
      var box = document.createElement('div');
      box.style.cssText =
        'position:relative;width:100%;max-width:880px;max-height:92vh;overflow:auto;background:#fff;border-radius:16px;padding:8px;';
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = '✕';
      close.style.cssText =
        'position:absolute;top:12px;right:12px;z-index:2;border:1px solid #e2e8f0;background:#fff;border-radius:999px;width:32px;height:32px;cursor:pointer;font-weight:700;';
      var iframe = makeIframe();
      iframe.style.border = '0';
      close.addEventListener('click', function () {
        overlay.remove();
      });
      overlay.addEventListener('click', function (e) {
        if (e.target === overlay) overlay.remove();
      });
      box.appendChild(close);
      box.appendChild(iframe);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
    });
    return;
  }

  var frame = makeIframe();
  script.parentNode.insertBefore(frame, script);
  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.type !== 'lp_booking_resize') return;
    if (ev.source !== frame.contentWindow) return;
    var h = Number(ev.data.height);
    if (h >= 240 && h <= 2400) {
      frame.style.height = h + 'px';
    }
  });
})();
