// LeadPulse Embeddable Web Chat Widget (zero dependencies, XSS-safe DOM, live WS + offline SMS handoff)
(function () {
  var sc = document.currentScript || document.querySelector('script[data-widget-key]');
  if (!sc) return;
  var wk = sc.getAttribute('data-widget-key');
  if (!wk) return;
  var base = sc.src ? new URL(sc.src).origin : window.location.origin;
  var wsBase = base.replace(/^http/, 'ws');
  var autoOpen = sc.getAttribute('data-open') === 'true';
  var storeKey = 'lp_chat_' + wk;

  var state = { open: false, cfg: null, cid: null, tok: null, ws: null, mode: 'live', msgs: [] };
  try {
    var saved = JSON.parse(localStorage.getItem(storeKey) || 'null');
    if (saved && saved.cid && saved.tok) { state.cid = saved.cid; state.tok = saved.tok; }
  } catch (e) {}

  var style = document.createElement('style');
  style.textContent =
    '.lpw-wrap{position:fixed;right:20px;bottom:20px;z-index:2147483000;font-family:Inter,system-ui,-apple-system,sans-serif}' +
    '.lpw-fab{width:56px;height:56px;border-radius:50%;border:0;color:#fff;font-size:24px;cursor:pointer;box-shadow:0 8px 26px rgba(15,23,42,.24)}' +
    '.lpw-panel{width:340px;max-width:calc(100vw - 32px);height:460px;max-height:calc(100vh - 96px);background:#fff;border-radius:16px;box-shadow:0 18px 48px rgba(15,23,42,.22);border:1px solid #e2e8f0;display:none;flex-direction:column;overflow:hidden;margin-bottom:12px}' +
    '.lpw-panel.open{display:flex}' +
    '.lpw-hdr{padding:14px 16px;color:#fff;display:flex;justify-content:space-between;align-items:center}' +
    '.lpw-hdr b{display:block;font-size:15px}.lpw-hdr small{opacity:.88;font-size:12px}' +
    '.lpw-x{background:transparent;border:0;color:#fff;font-size:18px;cursor:pointer}' +
    '.lpw-body{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#f8fafc}' +
    '.lpw-msg{max-width:82%;padding:8px 12px;border-radius:12px;font-size:13px;line-height:1.4;white-space:pre-wrap;word-break:break-word}' +
    '.lpw-in{align-self:flex-end;background:#2563eb;color:#fff;border-bottom-right-radius:4px}' +
    '.lpw-out{align-self:flex-start;background:#fff;color:#0f172a;border:1px solid #e2e8f0;border-bottom-left-radius:4px}' +
    '.lpw-typ{font-size:11px;color:#64748b;padding:0 12px 4px;display:none}' +
    '.lpw-form{padding:10px;border-top:1px solid #e2e8f0;display:flex;flex-direction:column;gap:6px;background:#fff}' +
    '.lpw-row{display:flex;gap:6px}' +
    '.lpw-inp{flex:1;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit}' +
    '.lpw-btn{border:0;border-radius:8px;padding:8px 12px;color:#fff;font-weight:700;cursor:pointer;font-size:13px}' +
    '.lpw-link{background:none;border:0;color:#2563eb;font-size:11px;cursor:pointer;padding:2px;text-align:center}';
  document.head.appendChild(style);

  var wrap = document.createElement('div');
  wrap.className = 'lpw-wrap';
  var panel = document.createElement('div');
  panel.className = 'lpw-panel';
  var hdr = document.createElement('div');
  hdr.className = 'lpw-hdr';
  var hdrText = document.createElement('div');
  var titleEl = document.createElement('b');
  titleEl.textContent = 'Chat with us';
  var subEl = document.createElement('small');
  subEl.textContent = 'We reply fast';
  hdrText.appendChild(titleEl);
  hdrText.appendChild(subEl);
  var closeBtn = document.createElement('button');
  closeBtn.className = 'lpw-x';
  closeBtn.textContent = '×';
  hdr.appendChild(hdrText);
  hdr.appendChild(closeBtn);

  var bodyEl = document.createElement('div');
  bodyEl.className = 'lpw-body';
  var typEl = document.createElement('div');
  typEl.className = 'lpw-typ';
  typEl.textContent = 'Agent is typing...';
  var footEl = document.createElement('div');
  footEl.className = 'lpw-form';

  panel.appendChild(hdr);
  panel.appendChild(bodyEl);
  panel.appendChild(typEl);
  panel.appendChild(footEl);

  var fab = document.createElement('button');
  fab.className = 'lpw-fab';
  fab.setAttribute('aria-label', 'Open chat');
  fab.textContent = '💬';
  wrap.appendChild(panel);
  wrap.appendChild(fab);
  document.body.appendChild(wrap);

  function color() { return (state.cfg && state.cfg.brandColor) || '#2563eb'; }

  function renderMessages() {
    bodyEl.innerHTML = '';
    if (!state.msgs.length) {
      var info = document.createElement('div');
      info.className = 'lpw-msg lpw-out';
      info.textContent = state.mode === 'offline_phone' && state.cfg ? state.cfg.offlinePrompt : (state.cfg && state.cfg.greetingSubtitle) || 'Send us a message!';
      bodyEl.appendChild(info);
    }
    state.msgs.forEach(function (m) {
      var d = document.createElement('div');
      d.className = 'lpw-msg ' + (m.direction === 'inbound' ? 'lpw-in' : 'lpw-out');
      if (m.direction === 'inbound') d.style.background = color();
      d.textContent = m.body;
      bodyEl.appendChild(d);
    });
    bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  function addUniqueMsg(m) {
    if (!m || !m.id) return;
    if (state.msgs.some(function (x) { return x.id === m.id; })) return;
    state.msgs.push(m);
    renderMessages();
  }

  function connectWs() {
    if (!state.cid || !state.tok) return;
    if (state.ws) { try { state.ws.close(); } catch (e) {} }
    var url = wsBase + '/ws/chat?widgetKey=' + encodeURIComponent(wk) + '&conversationId=' + encodeURIComponent(state.cid) + '&visitorToken=' + encodeURIComponent(state.tok);
    var ws = new WebSocket(url);
    state.ws = ws;
    ws.onmessage = function (ev) {
      try {
        var data = JSON.parse(ev.data);
        if (data.type === 'message.created' && data.message) addUniqueMsg(data.message);
        else if (data.type === 'typing' && data.actor === 'agent') typEl.style.display = data.isTyping ? 'block' : 'none';
      } catch (e) {}
    };
  }

  function loadHistory() {
    if (!state.cid || !state.tok) return;
    fetch(base + '/api/public/chat/' + encodeURIComponent(wk) + '/messages?conversationId=' + encodeURIComponent(state.cid) + '&visitorToken=' + encodeURIComponent(state.tok))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && Array.isArray(d.messages)) { state.msgs = d.messages; renderMessages(); connectWs(); }
        else { state.cid = null; state.tok = null; try { localStorage.removeItem(storeKey); } catch (e) {} renderFooter(); }
      })
      .catch(function () {});
  }

  function renderFooter() {
    footEl.innerHTML = '';
    if (state.cid && state.tok && state.mode === 'live') {
      var row = document.createElement('form');
      row.className = 'lpw-row';
      var inp = document.createElement('input');
      inp.className = 'lpw-inp';
      inp.placeholder = 'Type a message...';
      inp.setAttribute('aria-label', 'Chat message');
      var send = document.createElement('button');
      send.className = 'lpw-btn';
      send.style.background = color();
      send.textContent = 'Send';
      inp.oninput = function () {
        if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify({ type: 'typing', isTyping: inp.value.length > 0 }));
      };
      row.onsubmit = function (e) {
        e.preventDefault();
        var text = inp.value.trim();
        if (!text) return;
        inp.value = '';
        if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify({ type: 'typing', isTyping: false }));
        fetch(base + '/api/public/chat/' + encodeURIComponent(wk) + '/messages', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: state.cid, visitorToken: state.tok, body: text }),
        }).then(function (r) { return r.json(); }).then(function (d) { if (d.message) addUniqueMsg(d.message); });
      };
      row.appendChild(inp);
      row.appendChild(send);
      footEl.appendChild(row);
      return;
    }

    var form = document.createElement('form');
    form.style.display = 'flex'; form.style.flexDirection = 'column'; form.style.gap = '6px';
    var nameInp = document.createElement('input');
    nameInp.className = 'lpw-inp'; nameInp.placeholder = 'Your name'; nameInp.required = true;
    var contactInp = document.createElement('input');
    contactInp.className = 'lpw-inp';
    contactInp.placeholder = state.mode === 'offline_phone' ? 'Mobile phone (e.g. +15125550199)' : 'Email (optional)';
    if (state.mode === 'offline_phone') { contactInp.type = 'tel'; contactInp.required = true; }
    var msgInp = document.createElement('input');
    msgInp.className = 'lpw-inp'; msgInp.placeholder = 'How can we help?'; msgInp.required = true;
    var subBtn = document.createElement('button');
    subBtn.className = 'lpw-btn'; subBtn.style.background = color();
    subBtn.textContent = state.mode === 'offline_phone' ? 'Text Me Back' : 'Start Live Chat';

    form.onsubmit = function (e) {
      e.preventDefault();
      var payload = {
        mode: state.mode,
        name: nameInp.value.trim(),
        email: state.mode === 'live' ? contactInp.value.trim() : '',
        phone: state.mode === 'offline_phone' ? contactInp.value.trim() : '',
        initialMessage: msgInp.value.trim(),
      };
      fetch(base + '/api/public/chat/' + encodeURIComponent(wk) + '/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (!d.conversationId) return;
        state.cid = d.conversationId; state.tok = d.visitorToken;
        try { localStorage.setItem(storeKey, JSON.stringify({ cid: d.conversationId, tok: d.visitorToken })); } catch (e) {}
        if (d.initialMessage) addUniqueMsg(d.initialMessage);
        if (state.mode === 'offline_phone') {
          addUniqueMsg({ id: 'ack', direction: 'outbound', body: 'Thanks! We got your number and will text you shortly.' });
          state.mode = 'live';
        }
        connectWs();
        renderFooter();
      });
    };

    form.appendChild(nameInp);
    form.appendChild(contactInp);
    form.appendChild(msgInp);
    form.appendChild(subBtn);
    if (state.cfg && state.cfg.offlineModeEnabled) {
      var tog = document.createElement('button');
      tog.type = 'button'; tog.className = 'lpw-link'; tog.style.color = color();
      tog.textContent = state.mode === 'offline_phone' ? 'Switch to live chat' : 'Prefer a text? Leave your phone';
      tog.onclick = function () { state.mode = state.mode === 'offline_phone' ? 'live' : 'offline_phone'; renderMessages(); renderFooter(); };
      form.appendChild(tog);
    }
    footEl.appendChild(form);
  }

  function toggle(force) {
    state.open = typeof force === 'boolean' ? force : !state.open;
    panel.classList.toggle('open', state.open);
    if (state.open) { renderMessages(); renderFooter(); }
  }
  fab.onclick = function () { toggle(); };
  closeBtn.onclick = function () { toggle(false); };

  fetch(base + '/api/public/chat/' + encodeURIComponent(wk) + '/config')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d || !d.widget) return;
      state.cfg = d.widget;
      if (!d.widget.isOnline && d.widget.offlineModeEnabled) state.mode = 'offline_phone';
      hdr.style.background = color();
      fab.style.background = color();
      titleEl.textContent = d.widget.greetingTitle;
      subEl.textContent = d.widget.isOnline ? d.widget.greetingSubtitle : d.widget.offlinePrompt;
      if (state.cid && state.tok) loadHistory();
      if (autoOpen) toggle(true);
    })
    .catch(function () {});
})();
