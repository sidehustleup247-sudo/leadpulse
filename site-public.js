// Lightweight public site runtime (ZERO admin code, zero cookies read!)
(function () {
  // Mobile nav toggle
  document.querySelectorAll('.lps-nav-toggle').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var nav = btn.closest('.lps-nav')?.querySelector('.lps-nav-links');
      if (nav) nav.classList.toggle('open');
    });
  });

  // Live countdown timers
  function tickCountdowns() {
    var now = Date.now();
    document.querySelectorAll('.lps-countdown').forEach(function (el) {
      var target = Date.parse(el.getAttribute('data-target') || '');
      var digits = el.querySelector('.lps-cd-digits');
      if (!digits || !isFinite(target)) return;
      var diff = Math.max(0, target - now);
      if (diff === 0) {
        digits.textContent = el.getAttribute('data-expired') || 'Offer ended';
        return;
      }
      var d = Math.floor(diff / 86400000);
      var h = Math.floor((diff % 86400000) / 3600000);
      var m = Math.floor((diff % 3600000) / 60000);
      var s = Math.floor((diff % 60000) / 1000);
      digits.textContent = d + 'd ' + String(h).padStart(2, '0') + 'h ' + String(m).padStart(2, '0') + 'm ' + String(s).padStart(2, '0') + 's';
    });
  }
  tickCountdowns();
  setInterval(tickCountdowns, 1000);
})();
