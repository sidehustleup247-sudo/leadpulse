// Step 5: Websites & Blog Visual JSON AST Editor (zero raw unsanitized HTML as source of truth!)

const BLOCK_CATALOG = [
  { type: 'section', label: 'Section' },
  { type: 'container', label: 'Container' },
  { type: 'grid', label: 'Grid / Flex' },
  { type: 'heading', label: 'Heading' },
  { type: 'rich_text', label: 'Rich Text' },
  { type: 'image', label: 'Image' },
  { type: 'video', label: 'Video' },
  { type: 'button', label: 'Button' },
  { type: 'nav', label: 'Nav Bar' },
  { type: 'form_embed', label: 'Form Embed' },
  { type: 'pricing_table', label: 'Pricing' },
  { type: 'faq', label: 'FAQ' },
  { type: 'testimonial', label: 'Testimonials' },
  { type: 'countdown', label: 'Countdown' },
  { type: 'footer', label: 'Footer' },
];

const state = {
  sites: [],
  brandBoard: null,
  posts: [],
  redirects: [],
  domains: [],
  versions: [],
  activeSiteId: null,
  activePageId: null,
  activeSubtab: 'editor',
  viewport: 'desktop',
  selectedNodeId: null,
  draftAst: { version: 1, nodes: [] },
  undoStack: [],
  redoStack: [],
};

let deps = {
  store: null,
  escapeHtml: (s) => String(s ?? ''),
  showToast: () => {},
};
const esc = (s) => deps.escapeHtml(s);
const safeUrl = (raw) => {
  const s = String(raw ?? '').trim();
  if (!s) return '#';
  if (s.startsWith('#') || (s.startsWith('/') && !s.startsWith('//')) || s.startsWith('./')) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '#';
  } catch {
    return '#';
  }
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function uid() {
  return `b-${Math.random().toString(36).slice(2, 8)}`;
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function pushUndo() {
  state.undoStack.push(clone(state.draftAst));
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

function makeDefaultNode(type) {
  const id = uid();
  switch (type) {
    case 'section': return { id, type, style: { paddingYPx: 32, paddingXPx: 20 }, props: {}, children: [{ id: uid(), type: 'heading', props: { text: 'New Section Heading', level: 2 } }] };
    case 'container': return { id, type, style: { maxWidthPx: 820, paddingPx: 16 }, props: {}, children: [{ id: uid(), type: 'rich_text', props: { markdown: 'Inside container block.' } }] };
    case 'grid': return { id, type, style: { columns: 2, gapPx: 16 }, props: { layout: 'grid' }, children: [{ id: uid(), type: 'text', props: { text: 'Column 1' } }, { id: uid(), type: 'text', props: { text: 'Column 2' } }] };
    case 'heading': return { id, type, style: { fontSizePx: 32, fontWeight: '800', marginBottomPx: 10 }, props: { text: 'Headline Goes Here', level: 2 } };
    case 'rich_text': return { id, type, style: { marginBottomPx: 14 }, props: { markdown: 'Write **bold**, *italic*, or a [link](https://example.com).' } };
    case 'image': return { id, type, props: { url: '', alt: 'Describe image', caption: '' } };
    case 'video': return { id, type, props: { url: '', caption: 'Paste YouTube/Vimeo https:// embed URL' } };
    case 'button': return { id, type, props: { label: 'Get Started →', href: '#contact', variant: 'primary', align: 'center' } };
    case 'nav': return { id, type, props: { brandText: 'My Site', links: [{ label: 'Home', href: './' }, { label: 'Blog', href: './blog' }], ctaLabel: 'Contact', ctaHref: '#contact' } };
    case 'form_embed': return { id, type, props: { title: 'Lead Capture Form', formSlug: '', heightPx: 420 } };
    case 'pricing_table': return { id, type, props: { heading: 'Pricing', plans: [{ name: 'Starter', price: '$97', interval: '/mo', features: ['Feature A', 'Feature B'], ctaLabel: 'Start', ctaHref: '#', highlighted: true }] } };
    case 'faq': return { id, type, props: { heading: 'FAQ', items: [{ q: 'How fast can I launch?', a: 'In minutes with LeadPulse Sites.' }] } };
    case 'testimonial': return { id, type, props: { items: [{ quote: 'Best lead platform we used.', author: 'Alex Rivera', role: 'CEO', rating: 5 }] } };
    case 'countdown': return { id, type, props: { heading: 'Offer Ends Soon', targetIso: new Date(Date.now() + 86400000 * 3).toISOString(), expiredText: 'Offer ended' } };
    case 'footer': return { id, type, props: { copyright: `© ${new Date().getUTCFullYear()} My Company`, links: [{ label: 'Home', href: './' }], note: '' } };
    default: return { id, type: 'text', props: { text: 'Block' } };
  }
}

export function initSitesBuilder(providedDeps) {
  deps = { ...deps, ...providedDeps };

  // Build 15-block palette
  const palette = document.getElementById('ast-block-palette');
  if (palette) {
    palette.innerHTML = BLOCK_CATALOG.map(
      (b) => `<button type="button" class="ast-palette-btn" data-add-block="${esc(b.type)}">+ ${esc(b.label)}</button>`
    ).join('');
    palette.querySelectorAll('.ast-palette-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        pushUndo();
        const node = makeDefaultNode(btn.dataset.addBlock);
        state.draftAst.nodes.push(node);
        state.selectedNodeId = node.id;
        renderEditor();
      })
    );
  }

  // Subtabs
  document.querySelectorAll('.sites-subtab').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.activeSubtab = btn.dataset.subtab;
      document.querySelectorAll('.sites-subtab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.sites-subpane').forEach((p) => p.classList.toggle('hidden', p.id !== `sites-pane-${state.activeSubtab}`));
    })
  );

  // Viewport buttons
  document.querySelectorAll('.vp-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.viewport = btn.dataset.vp;
      document.querySelectorAll('.vp-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const shell = document.getElementById('ast-preview-shell');
      if (shell) shell.className = `ast-preview-shell vp-${state.viewport}`;
      const lbl = document.getElementById('ast-vp-label');
      if (lbl) lbl.textContent = state.viewport === 'mobile' ? '390px Mobile' : state.viewport === 'tablet' ? '768px Tablet' : '100% Desktop';
    })
  );

  document.getElementById('btn-sites-refresh')?.addEventListener('click', () => void refreshSitesView());
  document.getElementById('sites-select')?.addEventListener('change', (e) => {
    state.activeSiteId = e.target.value;
    const site = getActiveSite();
    state.activePageId = site?.pages?.[0]?.id || null;
    loadActivePageDraft();
    void loadSiteSideData();
  });
  document.getElementById('sites-page-select')?.addEventListener('change', (e) => {
    state.activePageId = e.target.value;
    loadActivePageDraft();
    void loadPageVersions();
  });

  document.getElementById('btn-ast-undo')?.addEventListener('click', () => {
    if (!state.undoStack.length) return;
    state.redoStack.push(clone(state.draftAst));
    state.draftAst = state.undoStack.pop();
    renderEditor();
  });
  document.getElementById('btn-ast-redo')?.addEventListener('click', () => {
    if (!state.redoStack.length) return;
    state.undoStack.push(clone(state.draftAst));
    state.draftAst = state.redoStack.pop();
    renderEditor();
  });

  document.getElementById('sites-create-form')?.addEventListener('submit', (e) => void handleCreateSite(e));
  document.getElementById('sites-page-create-form')?.addEventListener('submit', (e) => void handleCreatePage(e));
  document.getElementById('btn-page-save-draft')?.addEventListener('click', () => void handleSaveDraft());
  document.getElementById('btn-page-publish')?.addEventListener('click', () => void handlePublishPage());
  document.getElementById('brand-board-form')?.addEventListener('submit', (e) => void handleSaveBrand(e));
  document.getElementById('blog-post-form')?.addEventListener('submit', (e) => void handleSaveBlogPost(e));
  document.getElementById('site-seo-form')?.addEventListener('submit', (e) => void handleSaveSeo(e));
  document.getElementById('site-redirect-form')?.addEventListener('submit', (e) => void handleAddRedirect(e));
  document.getElementById('site-domain-form')?.addEventListener('submit', (e) => void handleAddDomain(e));
}

function getActiveSite() {
  return state.sites.find((s) => s.id === state.activeSiteId) || null;
}

function getActivePage() {
  const site = getActiveSite();
  return site?.pages?.find((p) => p.id === state.activePageId) || null;
}

function loadActivePageDraft() {
  const pg = getActivePage();
  state.draftAst = pg?.draftAstJson ? clone(pg.draftAstJson) : { version: 1, nodes: [] };
  if (!Array.isArray(state.draftAst.nodes)) state.draftAst.nodes = [];
  state.selectedNodeId = state.draftAst.nodes[0]?.id || null;
  state.undoStack = [];
  state.redoStack = [];
  renderEditor();
}

export async function refreshSitesView() {
  const hint = document.getElementById('sites-auth-hint');
  const body = document.getElementById('sites-workspace-body');
  if (!deps.store?.session) {
    state.activeSiteId = null;
    state.activePageId = null;
    hint?.classList.remove('hidden');
    body?.classList.add('hidden');
    return;
  }
  hint?.classList.add('hidden');
  body?.classList.remove('hidden');

  try {
    const [sRes, bRes] = await Promise.all([api('/api/sites'), api('/api/brand-board')]);
    state.sites = sRes.sites || [];
    state.brandBoard = bRes.brandBoard || null;
    if (!state.activeSiteId || !state.sites.some((s) => s.id === state.activeSiteId)) {
      state.activeSiteId = state.sites[0]?.id || null;
    }
    const activeSite = getActiveSite();
    if (!state.activePageId || !activeSite?.pages?.some((p) => p.id === state.activePageId)) {
      state.activePageId = activeSite?.pages?.[0]?.id || null;
    }
    renderSiteSelectors();
    fillBrandForm();
    loadActivePageDraft();
    await loadSiteSideData();
  } catch (err) {
    deps.showToast(err, { type: 'error' });
  }
}

async function loadSiteSideData() {
  const site = getActiveSite();
  if (!site) {
    state.posts = [];
    state.redirects = [];
    state.domains = [];
    state.versions = [];
    renderBlogList();
    renderRedirects();
    renderDomains();
    renderVersions();
    return;
  }
  fillSeoForm(site);
  const pg = getActivePage();
  const [pRes, rRes, dRes, vRes] = await Promise.all([
    api(`/api/blog-posts?siteId=${encodeURIComponent(site.id)}`),
    api(`/api/url-redirects?siteId=${encodeURIComponent(site.id)}`),
    api('/api/custom-domains'),
    pg ? api(`/api/pages/${pg.id}/versions`) : Promise.resolve({ versions: [] }),
  ]);
  state.posts = pRes.posts || [];
  state.redirects = rRes.redirects || [];
  state.domains = (dRes.domains || []).filter((d) => d.siteId === site.id);
  state.versions = vRes.versions || [];
  renderBlogList();
  renderRedirects();
  renderDomains();
  renderVersions();
}

async function loadPageVersions() {
  const pg = getActivePage();
  if (!pg) {
    state.versions = [];
    renderVersions();
    return;
  }
  const res = await api(`/api/pages/${pg.id}/versions`);
  state.versions = res.versions || [];
  renderVersions();
}

function renderSiteSelectors() {
  const sSel = document.getElementById('sites-select');
  if (sSel) {
    sSel.innerHTML = state.sites.length
      ? state.sites.map((s) => `<option value="${esc(s.id)}" ${s.id === state.activeSiteId ? 'selected' : ''}>${esc(s.name)} (${esc(s.status)})</option>`).join('')
      : '<option value="">No sites yet — create one →</option>';
  }
  const site = getActiveSite();
  const pSel = document.getElementById('sites-page-select');
  if (pSel) {
    pSel.innerHTML = site?.pages?.length
      ? site.pages.map((p) => `<option value="${esc(p.id)}" ${p.id === state.activePageId ? 'selected' : ''}>${esc(p.title)} ${p.isHomepage ? '(Home)' : `/${esc(p.slug)}`}</option>`).join('')
      : '<option value="">No pages</option>';
  }
  const setLink = (id, href, show) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (show) { el.href = href; el.classList.remove('hidden'); }
    else el.classList.add('hidden');
  };
  const base = site ? `/s/${encodeURIComponent(site.slug)}` : '';
  setLink('btn-site-open-preview', base, Boolean(site));
  setLink('btn-site-open-blog', `${base}/blog`, Boolean(site));
  setLink('btn-site-open-rss', `${base}/rss.xml`, Boolean(site));
  setLink('btn-site-open-sitemap', `${base}/sitemap.xml`, Boolean(site));
}

function findNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    if (n.children) {
      const found = findNode(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

function renderEditor() {
  const pg = getActivePage();
  const statusPill = document.getElementById('sites-page-status-pill');
  if (statusPill) {
    statusPill.textContent = pg?.status || 'draft';
    statusPill.className = `pill ${pg?.status === 'published' ? 'pill-green' : 'pill-amber'}`;
  }
  renderOutline();
  renderInspector();
  renderPreview();
}

function renderOutline() {
  const list = document.getElementById('ast-node-list');
  if (!list) return;
  const nodes = state.draftAst.nodes || [];
  list.innerHTML =
    nodes
      .map(
        (n, i) => `<div class="ast-node-item ${n.id === state.selectedNodeId ? 'selected' : ''}" data-nid="${esc(n.id)}">
          <span><strong>${esc(n.type)}</strong>${n.props?.text ? ` · ${esc(String(n.props.text).slice(0, 18))}` : ''}</span>
          <span class="row-inline" style="gap:3px;">
            <button type="button" class="btn btn-secondary btn-sm btn-up" data-idx="${i}" style="padding:1px 5px;" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="btn btn-secondary btn-sm btn-dn" data-idx="${i}" style="padding:1px 5px;" ${i === nodes.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="btn btn-secondary btn-sm btn-del" data-idx="${i}" style="padding:1px 5px;">✕</button>
          </span>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.8rem;">No blocks yet — click a block above.</div>';

  list.querySelectorAll('.ast-node-item').forEach((row) =>
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      state.selectedNodeId = row.dataset.nid;
      renderEditor();
    })
  );
  list.querySelectorAll('.btn-up').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.idx);
    if (i <= 0) return;
    pushUndo();
    [nodes[i - 1], nodes[i]] = [nodes[i], nodes[i - 1]];
    renderEditor();
  }));
  list.querySelectorAll('.btn-dn').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.idx);
    if (i >= nodes.length - 1) return;
    pushUndo();
    [nodes[i], nodes[i + 1]] = [nodes[i + 1], nodes[i]];
    renderEditor();
  }));
  list.querySelectorAll('.btn-del').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.idx);
    pushUndo();
    nodes.splice(i, 1);
    state.selectedNodeId = nodes[0]?.id || null;
    renderEditor();
  }));
}

function renderInspector() {
  const box = document.getElementById('ast-inspector-body');
  if (!box) return;
  const node = findNode(state.draftAst.nodes, state.selectedNodeId);
  if (!node) {
    box.innerHTML = '<div class="muted" style="font-size:0.82rem;">Select a block to edit its content &amp; styles.</div>';
    return;
  }
  const p = node.props || {};
  const st = node.style || {};
  let propsFields = '';
  if ('text' in p || node.type === 'heading' || node.type === 'text') {
    propsFields += `<div class="field"><label>Text</label><input type="text" id="ins-text" value="${esc(p.text || '')}" /></div>`;
  }
  if (node.type === 'rich_text') {
    propsFields += `<div class="field"><label>Markdown (safe)</label><textarea id="ins-md" rows="3">${esc(p.markdown || '')}</textarea></div>`;
  }
  if (node.type === 'button') {
    propsFields += `<div class="field"><label>Label</label><input type="text" id="ins-label" value="${esc(p.label || '')}" /></div>
      <div class="field"><label>Href</label><input type="text" id="ins-href" value="${esc(p.href || '#')}" /></div>`;
  }
  if (node.type === 'image' || node.type === 'video') {
    propsFields += `<div class="field"><label>URL (https://)</label><input type="text" id="ins-url" value="${esc(p.url || '')}" /></div>
      <div class="field"><label>Caption / Alt</label><input type="text" id="ins-alt" value="${esc(p.alt || p.caption || '')}" /></div>`;
  }
  if (node.type === 'form_embed') {
    propsFields += `<div class="field"><label>Form Slug</label><input type="text" id="ins-form-slug" value="${esc(p.formSlug || '')}" placeholder="my-form-slug" /></div>`;
  }
  if (node.type === 'countdown') {
    propsFields += `<div class="field"><label>Heading</label><input type="text" id="ins-cd-head" value="${esc(p.heading || '')}" /></div>
      <div class="field"><label>Target ISO</label><input type="text" id="ins-cd-iso" value="${esc(p.targetIso || '')}" /></div>`;
  }

  box.innerHTML = `<div class="pill pill-blue" style="margin-bottom:8px;">${esc(node.type)} (${esc(node.id)})</div>
    ${propsFields}
    <div class="row-2">
      <div class="field"><label>Text Color</label><input type="color" id="ins-color" value="${esc(st.color || '#0f172a')}" style="height:36px;padding:2px;" /></div>
      <div class="field"><label>Bg Color</label><input type="color" id="ins-bg" value="${esc(st.backgroundColor || '#ffffff')}" style="height:36px;padding:2px;" /></div>
    </div>
    <div class="row-2">
      <div class="field"><label>Align</label><select id="ins-align"><option value="left" ${st.textAlign === 'left' ? 'selected' : ''}>Left</option><option value="center" ${st.textAlign === 'center' ? 'selected' : ''}>Center</option><option value="right" ${st.textAlign === 'right' ? 'selected' : ''}>Right</option></select></div>
      <div class="field"><label>Font px</label><input type="number" id="ins-fs" min="10" max="96" value="${esc(st.fontSizePx || 16)}" /></div>
    </div>
    <div class="row-2">
      <div class="field"><label>Padding Y</label><input type="number" id="ins-py" min="0" max="160" value="${esc(st.paddingYPx ?? 0)}" /></div>
      <div class="field"><label>Radius px</label><input type="number" id="ins-rad" min="0" max="999" value="${esc(st.borderRadiusPx ?? 0)}" /></div>
    </div>
    <button type="button" class="btn btn-primary btn-sm" id="btn-apply-node" style="width:100%;">Apply Block Changes</button>`;

  box.querySelector('#btn-apply-node')?.addEventListener('click', () => {
    pushUndo();
    node.props = node.props || {};
    node.style = node.style || {};
    const v = (id) => box.querySelector(`#${id}`)?.value;
    if (box.querySelector('#ins-text')) node.props.text = v('ins-text');
    if (box.querySelector('#ins-md')) node.props.markdown = v('ins-md');
    if (box.querySelector('#ins-label')) node.props.label = v('ins-label');
    if (box.querySelector('#ins-href')) node.props.href = v('ins-href');
    if (box.querySelector('#ins-url')) node.props.url = v('ins-url');
    if (box.querySelector('#ins-alt')) { if (node.type === 'image') node.props.alt = v('ins-alt'); else node.props.caption = v('ins-alt'); }
    if (box.querySelector('#ins-form-slug')) node.props.formSlug = v('ins-form-slug');
    if (box.querySelector('#ins-cd-head')) node.props.heading = v('ins-cd-head');
    if (box.querySelector('#ins-cd-iso')) node.props.targetIso = v('ins-cd-iso');
    node.style.color = v('ins-color');
    node.style.backgroundColor = v('ins-bg');
    node.style.textAlign = v('ins-align');
    node.style.fontSizePx = Number(v('ins-fs') || 16);
    node.style.paddingYPx = Number(v('ins-py') || 0);
    node.style.borderRadiusPx = Number(v('ins-rad') || 0);
    renderEditor();
  });
}

function renderPreviewNode(n) {
  const p = n.props || {};
  const st = n.style || {};
  const style = `color:${esc(st.color || '')};background:${esc(st.backgroundColor || '')};text-align:${esc(st.textAlign || '')};font-size:${st.fontSizePx ? `${st.fontSizePx}px` : ''};padding:${st.paddingYPx ? `${st.paddingYPx}px 16px` : ''};border-radius:${st.borderRadiusPx ? `${st.borderRadiusPx}px` : ''};margin-bottom:10px;`;
  const kids = (n.children || []).map(renderPreviewNode).join('');
  if (n.type === 'heading') return `<h2 style="${style};margin:0 0 10px;">${esc(p.text || 'Heading')}</h2>`;
  if (n.type === 'rich_text' || n.type === 'text') return `<p style="${style}">${esc(p.markdown || p.text || '')}</p>`;
  if (n.type === 'button') return `<div style="${style}"><a class="lps-btn lps-btn-primary" href="${esc(safeUrl(p.href))}">${esc(p.label || 'Button')}</a></div>`;
  if (n.type === 'nav') return `<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #e2e8f0;background:#fff;margin-bottom:10px;"><strong>${esc(p.brandText || 'Brand')}</strong><span class="muted" style="font-size:0.78rem;">${(p.links || []).map((l) => esc(l.label)).join(' · ')}</span></div>`;
  if (n.type === 'section' || n.type === 'container') return `<div style="${style};border:1px dashed #cbd5e1;padding:14px;">${kids}</div>`;
  if (n.type === 'grid') return `<div style="display:grid;grid-template-columns:repeat(${st.columns || 2},1fr);gap:${st.gapPx || 12}px;margin-bottom:10px;">${kids}</div>`;
  if (n.type === 'pricing_table') return `<div style="${style};padding:12px;border:1px solid #e2e8f0;border-radius:10px;background:#fff;"><strong>${esc(p.heading || 'Pricing')}</strong> — ${(p.plans || []).map((pl) => `${esc(pl.name)} ${esc(pl.price)}`).join(' | ')}</div>`;
  if (n.type === 'faq') return `<div style="${style};padding:10px;border:1px solid #e2e8f0;border-radius:10px;background:#fff;"><strong>${esc(p.heading || 'FAQ')}</strong> (${(p.items || []).length} items)</div>`;
  if (n.type === 'testimonial') return `<div style="${style};padding:10px;border:1px solid #e2e8f0;border-radius:10px;background:#fff;font-style:italic;">“${esc(p.items?.[0]?.quote || p.quote || 'Testimonial')}”</div>`;
  if (n.type === 'countdown') return `<div style="background:#0f172a;color:#fff;padding:12px;border-radius:10px;text-align:center;margin-bottom:10px;">${esc(p.heading || 'Countdown')} — 03d 00h 00m</div>`;
  if (n.type === 'footer') return `<div style="background:#0f172a;color:#cbd5e1;padding:12px;text-align:center;font-size:0.78rem;margin-top:12px;">${esc(p.copyright || 'Footer')}</div>`;
  return `<div style="padding:10px;border:1px dashed #cbd5e1;border-radius:8px;margin-bottom:10px;text-align:center;font-size:0.8rem;">[${esc(n.type)}] ${esc(p.title || p.alt || p.caption || '')}</div>`;
}

function renderPreview() {
  const canvas = document.getElementById('ast-preview-canvas');
  if (!canvas) return;
  const b = state.brandBoard || {};
  canvas.style.setProperty('--lp-primary', b.primaryColor || '#2563eb');
  canvas.style.setProperty('--lp-btn-radius', `${b.buttonRadiusPx ?? 10}px`);
  canvas.style.background = b.backgroundColor || '#f8fafc';
  canvas.style.color = b.textColor || '#0f172a';
  canvas.style.padding = '16px';
  canvas.innerHTML = (state.draftAst.nodes || []).map(renderPreviewNode).join('') || '<div class="muted" style="text-align:center;padding:24px;">Empty page AST</div>';
}

function renderVersions() {
  const box = document.getElementById('page-versions-list');
  if (!box) return;
  const pg = getActivePage();
  box.innerHTML =
    state.versions
      .map(
        (v) => `<div class="ast-ver-item">
          <span><strong>v${v.versionNumber}</strong> ${pg?.publishedVersionId === v.id ? '<span class="pill pill-green">live</span>' : ''}<div class="muted" style="font-size:0.7rem;">${esc(v.changeNote || 'Published')}</div></span>
          <button type="button" class="btn btn-secondary btn-sm btn-rollback-ver" data-vid="${esc(v.id)}" style="padding:3px 7px;font-size:0.72rem;">Rollback</button>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.78rem;">No published versions yet.</div>';
  box.querySelectorAll('.btn-rollback-ver').forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!pg) return;
      try {
        const res = await api(`/api/pages/${pg.id}/rollback/${btn.dataset.vid}`, { method: 'POST' });
        if (res.page) Object.assign(pg, res.page);
        if (res.version) state.versions.unshift(res.version);
        state.draftAst = clone(res.page?.draftAstJson || state.draftAst);
        renderEditor();
        renderVersions();
        deps.showToast(`Rolled back → new immutable v${res.version.versionNumber}`);
      } catch (err) {
        deps.showToast(err, { type: 'error' });
      }
    })
  );
}

function fillBrandForm() {
  const form = document.getElementById('brand-board-form');
  const b = state.brandBoard;
  if (!form || !b) return;
  for (const k of ['name', 'primaryColor', 'secondaryColor', 'accentColor', 'backgroundColor', 'textColor', 'headingFont', 'bodyFont', 'logoUrl', 'faviconUrl', 'buttonRadiusPx', 'buttonStyle']) {
    if (form.elements[k] && b[k] !== undefined) form.elements[k].value = b[k];
  }
}

function fillSeoForm(site) {
  const form = document.getElementById('site-seo-form');
  if (!form || !site) return;
  form.elements.seoTitle.value = site.seoTitle || '';
  form.elements.seoDescription.value = site.seoDescription || '';
  form.elements.ogImageUrl.value = site.ogImageUrl || '';
  form.elements.robotsTxt.value = site.robotsTxt || '';
  form.elements.sitemapEnabled.checked = Boolean(site.sitemapEnabled);
  form.elements.rssEnabled.checked = Boolean(site.rssEnabled);
}

function renderBlogList() {
  const box = document.getElementById('sites-blog-list');
  const site = getActiveSite();
  if (!box) return;
  box.innerHTML =
    state.posts
      .map(
        (p) => `<div class="task-item">
          <div><strong>${esc(p.title)}</strong> <span class="pill ${p.status === 'published' ? 'pill-green' : p.status === 'scheduled' ? 'pill-blue' : 'pill-amber'}">${esc(p.status)}</span>
            <div class="muted" style="font-size:0.74rem;">${esc(p.category)} · /blog/${esc(p.slug)}</div>
          </div>
          ${site ? `<a class="btn btn-secondary btn-sm" href="/s/${encodeURIComponent(site.slug)}/blog/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ''}
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.82rem;">No blog posts yet.</div>';
}

function renderRedirects() {
  const box = document.getElementById('site-redirects-list');
  if (!box) return;
  box.innerHTML =
    state.redirects
      .map(
        (r) => `<div class="task-item" style="font-size:0.8rem;">
          <span><code>${esc(r.sourcePath)}</code> → <code>${esc(r.targetUrl)}</code> <span class="pill pill-slate">${r.statusCode}</span> (${r.hitsCount} hits)</span>
          <button type="button" class="btn btn-secondary btn-sm btn-del-redir" data-id="${esc(r.id)}">✕</button>
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.82rem;">No redirects configured.</div>';
  box.querySelectorAll('.btn-del-redir').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/url-redirects/${b.dataset.id}`, { method: 'DELETE' });
      await loadSiteSideData();
    })
  );
}

function renderDomains() {
  const box = document.getElementById('site-domains-list');
  if (!box) return;
  box.innerHTML =
    state.domains
      .map(
        (d) => `<div class="question-editor-box" style="margin-bottom:8px;">
          <div class="row-inline" style="justify-content:space-between;">
            <span><strong>${esc(d.hostname)}</strong> <span class="pill pill-slate">${esc(d.provider)}</span> <span class="pill ${d.verifiedAt ? 'pill-green' : 'pill-amber'}">${d.verifiedAt ? 'verified' : esc(d.sslStatus)}</span></span>
            <div class="row-inline" style="gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm btn-ver-dom" data-id="${esc(d.id)}">Verify DNS</button>
              <button type="button" class="btn btn-secondary btn-sm btn-del-dom" data-id="${esc(d.id)}">Remove</button>
            </div>
          </div>
          ${(d.dnsRecordsJson || []).map((rec) => `<div class="dns-code-box">${esc(rec.type)}  ${esc(rec.name)}  →  ${esc(rec.value)}</div>`).join('')}
          ${d.lastError ? `<div class="muted" style="color:#dc2626;font-size:0.75rem;margin-top:4px;">${esc(d.lastError)}</div>` : ''}
        </div>`
      )
      .join('') || '<div class="muted" style="font-size:0.82rem;">No custom domains connected yet.</div>';
  box.querySelectorAll('.btn-ver-dom').forEach((b) =>
    b.addEventListener('click', async () => {
      const res = await api(`/api/custom-domains/${b.dataset.id}/verify`, { method: 'POST' });
      deps.showToast(res.verified ? 'Domain verified & active!' : res.error || 'Not yet verified in DNS.');
      await loadSiteSideData();
    })
  );
  box.querySelectorAll('.btn-del-dom').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/custom-domains/${b.dataset.id}`, { method: 'DELETE' });
      await loadSiteSideData();
    })
  );
}

async function handleCreateSite(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api('/api/sites', { method: 'POST', body: JSON.stringify({ name: String(fd.get('name') || '').trim() }) });
    e.target.reset();
    state.activeSiteId = res.site.id;
    state.activePageId = res.site.pages?.[0]?.id || null;
    deps.showToast(`Created site "${res.site.name}"`);
    await refreshSitesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleCreatePage(e) {
  e.preventDefault();
  if (!state.activeSiteId) return;
  const fd = new FormData(e.target);
  try {
    const res = await api('/api/pages', { method: 'POST', body: JSON.stringify({ siteId: state.activeSiteId, title: String(fd.get('title') || '').trim() }) });
    e.target.reset();
    state.activePageId = res.page.id;
    deps.showToast(`Created page "${res.page.title}"`);
    await refreshSitesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveDraft() {
  const pg = getActivePage();
  if (!pg) return;
  try {
    await api(`/api/pages/${pg.id}`, { method: 'PATCH', body: JSON.stringify({ draftAst: state.draftAst }) });
    deps.showToast('Draft JSON AST saved');
    await refreshSitesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handlePublishPage() {
  const pg = getActivePage();
  if (!pg) return;
  try {
    await api(`/api/pages/${pg.id}`, { method: 'PATCH', body: JSON.stringify({ draftAst: state.draftAst }) });
    const res = await api(`/api/pages/${pg.id}/publish`, { method: 'POST', body: JSON.stringify({ changeNote: 'Published from visual editor' }) });
    if (res.page) Object.assign(pg, res.page);
    if (res.version) state.versions.unshift(res.version);
    const site = getActiveSite();
    if (site) site.status = 'published';
    renderSiteSelectors();
    renderEditor();
    renderVersions();
    deps.showToast(`Published immutable v${res.version.versionNumber}`);
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveBrand(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const payload = Object.fromEntries(fd.entries());
  payload.buttonRadiusPx = Number(payload.buttonRadiusPx || 10);
  try {
    const res = await api('/api/brand-board', { method: 'PUT', body: JSON.stringify(payload) });
    state.brandBoard = res.brandBoard;
    renderPreview();
    deps.showToast('Global Brand Board saved');
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveBlogPost(e) {
  e.preventDefault();
  if (!state.activeSiteId) return;
  const fd = new FormData(e.target);
  const schedRaw = String(fd.get('scheduledFor') || '').trim();
  try {
    await api('/api/blog-posts', {
      method: 'POST',
      body: JSON.stringify({
        siteId: state.activeSiteId,
        title: String(fd.get('title') || '').trim(),
        category: String(fd.get('category') || 'General').trim(),
        tags: String(fd.get('tags') || '').split(',').map((t) => t.trim()).filter(Boolean),
        status: String(fd.get('status') || 'draft'),
        scheduledFor: schedRaw ? new Date(schedRaw).toISOString() : null,
        excerpt: String(fd.get('excerpt') || '').trim(),
        coverImageUrl: String(fd.get('coverImageUrl') || '').trim(),
        seoTitle: String(fd.get('seoTitle') || '').trim(),
        contentAst: { version: 1, nodes: [{ id: 'p1', type: 'rich_text', props: { markdown: String(fd.get('markdown') || '') } }] },
      }),
    });
    e.target.reset();
    deps.showToast('Blog post saved');
    await loadSiteSideData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleSaveSeo(e) {
  e.preventDefault();
  if (!state.activeSiteId) return;
  const fd = new FormData(e.target);
  try {
    await api(`/api/sites/${state.activeSiteId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        seoTitle: String(fd.get('seoTitle') || ''),
        seoDescription: String(fd.get('seoDescription') || ''),
        ogImageUrl: String(fd.get('ogImageUrl') || ''),
        robotsTxt: String(fd.get('robotsTxt') || ''),
        sitemapEnabled: fd.get('sitemapEnabled') === 'on',
        rssEnabled: fd.get('rssEnabled') === 'on',
      }),
    });
    deps.showToast('SEO & robots.txt saved');
    await refreshSitesView();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleAddRedirect(e) {
  e.preventDefault();
  if (!state.activeSiteId) return;
  const fd = new FormData(e.target);
  try {
    await api('/api/url-redirects', {
      method: 'POST',
      body: JSON.stringify({
        siteId: state.activeSiteId,
        sourcePath: String(fd.get('sourcePath') || ''),
        targetUrl: String(fd.get('targetUrl') || ''),
        statusCode: Number(fd.get('statusCode') || 301),
      }),
    });
    e.target.reset();
    deps.showToast('Redirect added');
    await loadSiteSideData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}

async function handleAddDomain(e) {
  e.preventDefault();
  if (!state.activeSiteId) return;
  const fd = new FormData(e.target);
  try {
    await api('/api/custom-domains', {
      method: 'POST',
      body: JSON.stringify({
        siteId: state.activeSiteId,
        hostname: String(fd.get('hostname') || '').trim(),
        provider: String(fd.get('provider') || 'manual'),
      }),
    });
    e.target.reset();
    deps.showToast('Custom domain added — configure DNS records below');
    await loadSiteSideData();
  } catch (err) { deps.showToast(err, { type: 'error' }); }
}
