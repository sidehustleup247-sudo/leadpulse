// Synchronous anti-flash Light/Dark initializer (CSP-safe external script, matches leadpulse-app).
(function () {
  var key = 'lp_theme_mode';
  var mode = 'light';
  try {
    var saved = localStorage.getItem(key) || localStorage.getItem('leadpulse-theme');
    if (saved === 'dark' || saved === 'light') mode = saved;
  } catch (e) {}
  document.documentElement.setAttribute('data-theme', mode);
  document.documentElement.setAttribute('data-theme-mode', mode);
  if (mode === 'dark') document.documentElement.classList.add('dark');
  else document.documentElement.classList.remove('dark');
})();
