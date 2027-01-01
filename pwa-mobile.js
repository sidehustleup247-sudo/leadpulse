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

  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var rawData = window.atob(base64);
    var outputArray = new Uint8Array(rawData.length);
    for (var i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  window.__lpWebPush = {
    getStatus: async function () {
      var supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
      var res = await fetch('/api/mobile/vapid-public-key', { credentials: 'include' }).then(function (r) { return r.json(); }).catch(function () { return { configured: false, publicKey: null }; });
      return {
        supported: supported,
        permission: supported ? Notification.permission : 'unsupported',
        vapidConfigured: Boolean(res && res.configured && res.publicKey),
        publicKey: (res && res.publicKey) || null,
      };
    },
    subscribeBrowserPush: async function (deviceName) {
      var status = await window.__lpWebPush.getStatus();
      if (!status.supported) return { ok: false, error: 'Browser does not support Web Push notifications.' };
      if (!status.vapidConfigured || !status.publicKey) return { ok: false, error: 'VAPID_PUBLIC_KEY is not configured on the server.' };
      var permission = await Notification.requestPermission();
      if (permission !== 'granted') return { ok: false, error: 'Notification permission was denied.' };
      var reg = await navigator.serviceWorker.ready;
      var sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(status.publicKey),
        });
      }
      var subJson = sub.toJSON ? sub.toJSON() : JSON.parse(JSON.stringify(sub));
      var saveRes = await fetch('/api/mobile/devices/register', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: deviceName || ('Web Browser (' + (navigator.platform || 'Desktop') + ')'),
          platform: 'web',
          pushProvider: 'web_push',
          pushToken: sub.endpoint,
          subscriptionJson: subJson,
        }),
      });
      var data = await saveRes.json().catch(function () { return {}; });
      if (!saveRes.ok) return { ok: false, error: data.error || ('Failed to register browser push (' + saveRes.status + ')') };
      return { ok: true, subscription: subJson, result: data };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireMobileBottomNav);
  } else {
    wireMobileBottomNav();
  }
})();
