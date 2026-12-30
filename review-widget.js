(function () {
  var script = document.currentScript;
  if (!script) return;
  var key = script.getAttribute('data-widget-key');
  if (!key) return;
  var origin = new URL(script.src).origin;
  var mount = document.createElement('div');
  mount.className = 'lp-review-widget';
  script.parentNode.insertBefore(mount, script);

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  fetch(origin + '/api/public/reviews/widget/' + encodeURIComponent(key))
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (!data || !data.reviews) return;
      var dark = data.widget && data.widget.theme === 'dark';
      var bg = dark ? '#0f172a' : '#ffffff';
      var fg = dark ? '#f8fafc' : '#0f172a';
      var muted = dark ? '#94a3b8' : '#475569';
      var border = dark ? '#334155' : '#e2e8f0';

      if (data.aggregateSchema) {
        var ld = document.createElement('script');
        ld.type = 'application/ld+json';
        ld.textContent = JSON.stringify(data.aggregateSchema);
        document.head.appendChild(ld);
      }

      var cards = data.reviews
        .map(function (r) {
          var stars = '★'.repeat(r.rating) + '☆'.repeat(Math.max(0, 5 - r.rating));
          return (
            '<div style="min-width:240px;flex:0 0 auto;background:' + bg + ';color:' + fg + ';border:1px solid ' + border + ';border-radius:12px;padding:14px;">' +
            '<div style="color:#f59e0b;font-size:15px;letter-spacing:1px;">' + stars + '</div>' +
            '<p style="margin:8px 0;font-size:13px;line-height:1.45;">' + esc(r.comment || 'Great experience!') + '</p>' +
            '<div style="font-size:12px;color:' + muted + ';font-weight:600;">' + esc(r.reviewerName) + ' · ' + esc(r.platform) + '</div>' +
            '</div>'
          );
        })
        .join('');

      mount.innerHTML =
        '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;display:flex;gap:12px;overflow-x:auto;padding:8px 0;">' +
        (cards || '<div style="color:' + muted + ';font-size:13px;">No reviews yet.</div>') +
        '</div>';
    })
    .catch(function () {});
})();
