// Synchronous anti-flash theme initializer (CSP-safe external script, zero unsafe-inline).
(function () {
  var key = 'lp_theme_mode';
  var mode = 'system';
  try {
    var saved = localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark' || saved === 'system') mode = saved;
  } catch (e) {}
  var isDark = mode === 'dark' || (mode === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme-mode', mode);
})();
