(function () {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
  }

  function wireMobileBottomNav() {
    var nav = document.getElementById('mobile-bottom-nav');
    if (!nav) return;
    nav.querySelectorAll('[data-mob-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tab = btn.getAttribute('data-mob-tab');
        var crmSub = btn.getAttribute('data-mob-crm-tab');
        var target = document.querySelector('.nav-tab[data-tab="' + tab + '"]');
        if (target) target.click();
        if (crmSub) {
          var subBtn = document.querySelector('.crm-subtab[data-crm-tab="' + crmSub + '"]');
          if (subBtn) subBtn.click();
        }
        nav.querySelectorAll('[data-mob-tab]').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireMobileBottomNav);
  } else {
    wireMobileBottomNav();
  }
})();
