// Public Webinars (/w/:slug) & Help Center (/help) client script (strict CSP, zero inline JS)
(function () {
  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Webinar registration, chat Q&A & timed clickable CTA offer popups
  const slug = document.body?.getAttribute('data-webinar-slug') || '';
  if (slug) {
    let offers = [];
    try { offers = JSON.parse(document.body.getAttribute('data-webinar-offers') || '[]'); } catch {}
    const slot = document.getElementById('wb-offer-slot');
    let elapsed = 0;
    const tick = () => {
      if (!slot || !Array.isArray(offers) || !offers.length) return;
      const active = offers.find((o) => elapsed >= Number(o.showAtSeconds || 0) && elapsed <= Number(o.showAtSeconds || 0) + Math.max(10, Number(o.durationSeconds || 300)));
      if (active) {
        const href = /^https?:\/\//i.test(active.ctaUrl || '') || String(active.ctaUrl || '').startsWith('/') ? active.ctaUrl : '#';
        slot.innerHTML = '<strong>' + esc(active.title) + '</strong><p style="margin:6px 0;font-size:0.86rem;">' + esc(active.description || '') + '</p><a class="btn btn-primary" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(active.ctaLabel || 'Claim Offer') + '</a>';
        slot.classList.remove('hidden');
      } else {
        slot.classList.add('hidden');
      }
      elapsed += 1;
    };
    tick();
    window.setInterval(tick, 1000);

    document.getElementById('wb-reg-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const msg = document.getElementById('wb-reg-msg');
      if (msg) msg.textContent = 'Registering...';
      try {
        const res = await fetch('/api/public/webinars/' + encodeURIComponent(slug) + '/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: fd.get('name'), email: fd.get('email'), phone: fd.get('phone') || '' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Registration failed');
        if (msg) msg.textContent = data.deduplicated ? 'Already registered! Check your email/SMS for reminders.' : 'Registered! Reminders queued (24h, 1h & 10m before).';
      } catch (err) {
        if (msg) msg.textContent = err.message;
      }
    });

    document.getElementById('wb-chat-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      const res = await fetch('/api/public/webinars/' + encodeURIComponent(slug) + '/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderName: fd.get('senderName'), body: fd.get('body'), isQuestion: fd.get('isQuestion') === 'on' }),
      });
      if (res.ok) {
        const list = document.getElementById('wb-chat-list');
        if (list) {
          list.insertAdjacentHTML('beforeend', '<div style="padding:6px 0;border-bottom:1px solid #E6E3DC;font-size:0.84rem;"><strong>' + esc(fd.get('senderName')) + ':</strong> ' + esc(fd.get('body')) + '</div>');
        }
        form.reset();
      }
    });
  }

  // Help Center Yes/No feedback buttons
  document.querySelectorAll('.kb-fb-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-article-id');
      const helpful = btn.getAttribute('data-helpful') === 'true';
      const msg = document.getElementById('kb-fb-msg');
      try {
        const res = await fetch('/api/public/help/' + encodeURIComponent(id) + '/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ helpful }),
        });
        if (res.ok && msg) msg.textContent = 'Thanks for your feedback!';
      } catch {}
    });
  });
})();
