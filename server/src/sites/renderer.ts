import type { AstNode, BrandBoardInput, SitePageAst, StyleSubset } from './ast.js';

export function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeXml(str: unknown): string {
  return escapeHtml(str);
}

/**
 * Strictly allowlists safe navigation/asset URLs. Blocks javascript:, vbscript:, data:text/html, etc.
 */
export function sanitizeUrl(raw: unknown, opts?: { allowMailTel?: boolean; fallback?: string }): string {
  const s = String(raw ?? '').trim();
  const fallback = opts?.fallback ?? '#';
  if (!s) return fallback;
  if (s.startsWith('#') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) {
    if (/^\/\//.test(s)) return fallback; // block protocol-relative
    return s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    if (opts?.allowMailTel && (parsed.protocol === 'mailto:' || parsed.protocol === 'tel:')) return s;
    return fallback;
  } catch {
    return fallback;
  }
}

export function sanitizeEmbedVideoUrl(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'www.youtube-nocookie.com') {
      if (u.pathname.startsWith('/embed/')) return u.toString();
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '');
      if (/^[a-zA-Z0-9_-]{6,20}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}`;
    }
    if (host === 'player.vimeo.com' && u.pathname.startsWith('/video/')) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeColor(raw: unknown, fallback = ''): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/.test(s)) return s;
  return fallback;
}

export function sanitizeFontName(raw: unknown, fallback = 'Inter'): string {
  const s = String(raw ?? '').trim();
  if (/^[a-zA-Z0-9 ,'"-]{1,64}$/.test(s) && !s.includes(';')) return s;
  return fallback;
}

/**
 * Converts a safe Markdown subset to HTML with ZERO raw HTML pass-through.
 * Any <script>, <img onerror=...>, or HTML tag is HTML-escaped BEFORE formatting!
 */
export function sanitizeRichText(markdown: unknown): string {
  const raw = String(markdown ?? '');
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inList = false;

  const formatInline = (text: string): string => {
    let s = escapeHtml(text);
    // Links: [label](https://...)
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
      const safe = sanitizeUrl(url.replace(/&amp;/g, '&'), { allowMailTel: true, fallback: '#' });
      return `<a href="${escapeHtml(safe)}" rel="noopener noreferrer">${label}</a>`;
    });
    // Bold **text** and italic *text*
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    return s;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      continue;
    }
    if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      if (!inList) {
        out.push('<ul class="lps-list">');
        inList = true;
      }
      out.push(`<li>${formatInline(trimmed.slice(2))}</li>`);
      continue;
    }
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
    if (trimmed.startsWith('### ')) out.push(`<h3>${formatInline(trimmed.slice(4))}</h3>`);
    else if (trimmed.startsWith('## ')) out.push(`<h2>${formatInline(trimmed.slice(3))}</h2>`);
    else if (trimmed.startsWith('# ')) out.push(`<h1>${formatInline(trimmed.slice(2))}</h1>`);
    else out.push(`<p>${formatInline(trimmed)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('\n');
}

function buildStyleDecls(st?: StyleSubset): string {
  if (!st) return '';
  const d: string[] = [];
  if (st.color) { const c = sanitizeColor(st.color); if (c) d.push(`color:${c}`); }
  if (st.backgroundColor) { const c = sanitizeColor(st.backgroundColor); if (c) d.push(`background-color:${c}`); }
  if (typeof st.fontSizePx === 'number') d.push(`font-size:${Math.min(96, Math.max(10, st.fontSizePx))}px`);
  if (st.fontWeight) d.push(`font-weight:${st.fontWeight}`);
  if (st.textAlign) d.push(`text-align:${st.textAlign}`);
  if (typeof st.paddingPx === 'number') d.push(`padding:${st.paddingPx}px`);
  if (typeof st.paddingYPx === 'number') d.push(`padding-top:${st.paddingYPx}px;padding-bottom:${st.paddingYPx}px`);
  if (typeof st.paddingXPx === 'number') d.push(`padding-left:${st.paddingXPx}px;padding-right:${st.paddingXPx}px`);
  if (typeof st.marginBottomPx === 'number') d.push(`margin-bottom:${st.marginBottomPx}px`);
  if (typeof st.borderRadiusPx === 'number') d.push(`border-radius:${st.borderRadiusPx}px`);
  if (st.borderColor && typeof st.borderWidthPx === 'number' && st.borderWidthPx > 0) {
    const bc = sanitizeColor(st.borderColor);
    if (bc) d.push(`border:${st.borderWidthPx}px solid ${bc}`);
  }
  if (typeof st.maxWidthPx === 'number') d.push(`max-width:${st.maxWidthPx}px`);
  if (typeof st.gapPx === 'number') d.push(`gap:${st.gapPx}px`);
  if (st.shadow && st.shadow !== 'none') {
    const map: Record<string, string> = {
      sm: '0 1px 3px rgba(15,23,42,.08)',
      md: '0 6px 18px rgba(15,23,42,.10)',
      lg: '0 14px 36px rgba(15,23,42,.14)',
    };
    if (map[st.shadow]) d.push(`box-shadow:${map[st.shadow]}`);
  }
  return d.join(';');
}

export function renderNodeHtml(
  node: AstNode,
  opts: { responsiveCss: string[]; basePrefix?: string; previewMode?: boolean }
): string {
  const safeId = `n-${String(node.id || 'x').replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const p = node.props || {};
  const anchor = typeof p.anchorId === 'string' && /^[a-zA-Z0-9_-]+$/.test(p.anchorId) ? ` id="${escapeHtml(p.anchorId)}"` : '';
  const inlineStyle = buildStyleDecls(node.style);
  const styleAttr = inlineStyle ? ` style="${escapeHtml(inlineStyle)}"` : '';

  if (node.style?.responsive?.tablet) {
    const decls = buildStyleDecls(node.style.responsive.tablet);
    if (decls) opts.responsiveCss.push(`@media (max-width: 900px) { .lps-node-${safeId} { ${decls} } }`);
  }
  if (node.style?.responsive?.mobile) {
    const decls = buildStyleDecls(node.style.responsive.mobile);
    if (decls) opts.responsiveCss.push(`@media (max-width: 600px) { .lps-node-${safeId} { ${decls} } }`);
  }

  const cls = `lps-node-${safeId}`;
  const childrenHtml = (node.children || []).map((c) => renderNodeHtml(c, opts)).join('\n');

  switch (node.type) {
    case 'section':
      return `<section${anchor} class="lps-section ${cls}"${styleAttr}>${childrenHtml}</section>`;
    case 'container':
      return `<div${anchor} class="lps-container ${cls}"${styleAttr}>${childrenHtml}</div>`;
    case 'grid': {
      const cols = Number(node.style?.columns || p.columns || 2);
      const layout = p.layout === 'flex' ? 'lps-flex' : `lps-grid lps-cols-${Math.min(4, Math.max(1, cols))}`;
      return `<div${anchor} class="${layout} ${cls}"${styleAttr}>${childrenHtml}</div>`;
    }
    case 'heading': {
      const lvl = Math.min(4, Math.max(1, Number(p.level || 2)));
      return `<h${lvl}${anchor} class="lps-h lps-h${lvl} ${cls}"${styleAttr}>${escapeHtml(p.text || 'Heading')}</h${lvl}>`;
    }
    case 'rich_text':
      return `<div${anchor} class="lps-richtext ${cls}"${styleAttr}>${sanitizeRichText(p.markdown ?? p.text ?? '')}</div>`;
    case 'text':
      return `<p${anchor} class="lps-text ${cls}"${styleAttr}>${escapeHtml(p.text || '')}</p>`;
    case 'image': {
      const src = sanitizeUrl(p.url, { fallback: '' });
      if (!src) return `<div class="lps-placeholder ${cls}"${styleAttr}>Image placeholder (${escapeHtml(p.alt || 'no URL')})</div>`;
      const cap = p.caption ? `<figcaption>${escapeHtml(p.caption)}</figcaption>` : '';
      return `<figure class="lps-figure ${cls}"${styleAttr}><img src="${escapeHtml(src)}" alt="${escapeHtml(p.alt || '')}" loading="lazy" />${cap}</figure>`;
    }
    case 'video': {
      const embed = sanitizeEmbedVideoUrl(p.url);
      if (!embed) return `<div class="lps-video-box ${cls}"${styleAttr}>${escapeHtml(p.caption || 'Video Embed Placeholder')}</div>`;
      return `<div class="lps-video-wrap ${cls}"${styleAttr}><iframe src="${escapeHtml(embed)}" title="${escapeHtml(p.caption || 'Video')}" allowfullscreen loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
    }
    case 'button': {
      const href = sanitizeUrl(p.href, { allowMailTel: true, fallback: '#' });
      const variant = p.variant === 'outline' ? 'lps-btn-outline' : p.variant === 'secondary' ? 'lps-btn-secondary' : 'lps-btn-primary';
      const align = p.align === 'center' ? 'text-align:center;' : p.align === 'right' ? 'text-align:right;' : '';
      return `<div class="${cls}" style="${align}${escapeHtml(inlineStyle)}"><a class="lps-btn ${variant}" href="${escapeHtml(href)}">${escapeHtml(p.label || 'Learn More')}</a></div>`;
    }
    case 'nav': {
      const links = Array.isArray(p.links) ? p.links : [];
      const logo = sanitizeUrl(p.logoUrl, { fallback: '' });
      const brandInner = logo
        ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(p.brandText || 'Logo')}" class="lps-nav-logo" />`
        : '';
      const navLinks = links
        .slice(0, 8)
        .map((l: any) => `<a href="${escapeHtml(sanitizeUrl(l?.href, { allowMailTel: true }))}">${escapeHtml(l?.label || 'Link')}</a>`)
        .join('');
      const cta = p.ctaLabel
        ? `<a class="lps-btn lps-btn-primary lps-btn-sm" href="${escapeHtml(sanitizeUrl(p.ctaHref, { allowMailTel: true }))}">${escapeHtml(p.ctaLabel)}</a>`
        : '';
      return `<header class="lps-nav ${cls}"${styleAttr}><div class="lps-nav-inner">
        <a class="lps-brand" href="./">${brandInner}<span>${escapeHtml(p.brandText || 'Brand')}</span></a>
        <button type="button" class="lps-nav-toggle" aria-label="Toggle Menu">☰</button>
        <nav class="lps-nav-links">${navLinks}${cta}</nav>
      </div></header>`;
    }
    case 'form_embed': {
      const slug = String(p.formSlug || '').trim();
      if (slug && /^[a-zA-Z0-9_-]+$/.test(slug)) {
        const h = Math.min(1200, Math.max(240, Number(p.heightPx || 460)));
        const src = `${opts.basePrefix || ''}/f/${encodeURIComponent(slug)}`;
        return `<div class="lps-form-embed ${cls}"${styleAttr}><iframe src="${escapeHtml(src)}" style="width:100%;height:${h}px;border:0;border-radius:12px;" title="${escapeHtml(p.title || 'Embedded Form')}"></iframe></div>`;
      }
      return `<div class="lps-placeholder ${cls}"${styleAttr}>${escapeHtml(p.title || 'Form / Survey Embed — set formSlug in editor')}</div>`;
    }
    case 'pricing_table': {
      const plans = Array.isArray(p.plans) ? p.plans : [];
      const heading = p.heading ? `<h2 class="lps-h lps-h2" style="text-align:center;margin-bottom:24px;">${escapeHtml(p.heading)}</h2>` : '';
      const cards = plans
        .slice(0, 4)
        .map((pl: any) => {
          const feats = (Array.isArray(pl?.features) ? pl.features : [])
            .slice(0, 12)
            .map((f: unknown) => `<li>✓ ${escapeHtml(f)}</li>`)
            .join('');
          const hi = pl?.highlighted ? ' lps-plan-hi' : '';
          return `<div class="lps-plan${hi}">
            <div class="lps-plan-name">${escapeHtml(pl?.name || 'Plan')}</div>
            <div class="lps-plan-price">${escapeHtml(pl?.price || '$99')}<span>${escapeHtml(pl?.interval || '/mo')}</span></div>
            <ul class="lps-plan-feats">${feats}</ul>
            <a class="lps-btn ${pl?.highlighted ? 'lps-btn-primary' : 'lps-btn-outline'}" href="${escapeHtml(sanitizeUrl(pl?.ctaHref, { allowMailTel: true }))}">${escapeHtml(pl?.ctaLabel || 'Get Started')}</a>
          </div>`;
        })
        .join('');
      return `<section${anchor} class="lps-section ${cls}"${styleAttr}><div class="lps-container">${heading}<div class="lps-pricing-grid">${cards}</div></div></section>`;
    }
    case 'faq': {
      const items = Array.isArray(p.items) ? p.items : [];
      const heading = p.heading ? `<h2 class="lps-h lps-h2" style="text-align:center;margin-bottom:20px;">${escapeHtml(p.heading)}</h2>` : '';
      const rows = items
        .slice(0, 20)
        .map(
          (it: any) => `<details class="lps-faq-item"><summary>${escapeHtml(it?.q || 'Question')}</summary><p>${escapeHtml(it?.a || '')}</p></details>`
        )
        .join('');
      return `<section${anchor} class="lps-section ${cls}"${styleAttr}><div class="lps-container" style="max-width:780px;">${heading}${rows}</div></section>`;
    }
    case 'testimonial': {
      const list = Array.isArray(p.items)
        ? p.items
        : [{ quote: p.quote || '', author: p.author || '', role: p.role || '', rating: p.rating || 5 }];
      return `<div class="${cls}"${styleAttr}>${list
        .slice(0, 6)
        .map((it: any) => {
          const stars = '★'.repeat(Math.min(5, Math.max(0, Number(it?.rating ?? 5))));
          return `<blockquote class="lps-quote"><div class="lps-stars">${stars}</div><p>“${escapeHtml(it?.quote || '')}”</p><footer><strong>${escapeHtml(it?.author || '')}</strong>${it?.role ? ` · ${escapeHtml(it.role)}` : ''}</footer></blockquote>`;
        })
        .join('')}</div>`;
    }
    case 'countdown': {
      const target = String(p.targetIso || '');
      return `<div class="lps-countdown ${cls}" data-target="${escapeHtml(target)}" data-expired="${escapeHtml(p.expiredText || 'Offer ended')}"${styleAttr}>
        <div class="lps-cd-label">${escapeHtml(p.heading || 'Limited-Time Offer Ends In')}</div>
        <div class="lps-cd-digits" aria-live="polite">--d --h --m --s</div>
      </div>`;
    }
    case 'footer': {
      const links = (Array.isArray(p.links) ? p.links : [])
        .slice(0, 10)
        .map((l: any) => `<a href="${escapeHtml(sanitizeUrl(l?.href, { allowMailTel: true }))}">${escapeHtml(l?.label || 'Link')}</a>`)
        .join('');
      return `<footer class="lps-footer ${cls}"${styleAttr}><div class="lps-container lps-footer-inner">
        <div>${escapeHtml(p.copyright || '')}</div>
        <div class="lps-footer-links">${links}</div>
        ${p.note ? `<div class="lps-footer-note">${escapeHtml(p.note)}</div>` : ''}
      </div></footer>`;
    }
    case 'divider':
      return `<hr class="lps-divider ${cls}"${styleAttr} />`;
    default:
      return `<div class="lps-placeholder ${cls}"${styleAttr}>${escapeHtml(p.title || node.type)}</div>`;
  }
}

export function buildBrandCssVars(brand: Partial<BrandBoardInput>): string {
  const vars = [
    `--lp-primary:${sanitizeColor(brand.primaryColor, '#2563eb')}`,
    `--lp-secondary:${sanitizeColor(brand.secondaryColor, '#0f172a')}`,
    `--lp-accent:${sanitizeColor(brand.accentColor, '#7c3aed')}`,
    `--lp-bg:${sanitizeColor(brand.backgroundColor, '#f8fafc')}`,
    `--lp-surface:${sanitizeColor(brand.surfaceColor, '#ffffff')}`,
    `--lp-text:${sanitizeColor(brand.textColor, '#0f172a')}`,
    `--lp-muted:${sanitizeColor(brand.mutedColor, '#475569')}`,
    `--lp-font-heading:${sanitizeFontName(brand.headingFont, 'Inter')},sans-serif`,
    `--lp-font-body:${sanitizeFontName(brand.bodyFont, 'Inter')},sans-serif`,
    `--lp-btn-radius:${Math.min(999, Math.max(0, Number(brand.buttonRadiusPx ?? 10)))}px`,
  ];
  return `:root{${vars.join(';')}}`;
}

export function renderFullSiteHtml(params: {
  title: string;
  description?: string;
  canonicalUrl?: string;
  ogImageUrl?: string;
  noindex?: boolean;
  brand: Partial<BrandBoardInput>;
  headerAst?: SitePageAst | null;
  bodyAst: SitePageAst;
  footerAst?: SitePageAst | null;
  extraBodyHtml?: string;
  assetPrefix?: string;
  isolationNotice?: string;
}): string {
  const responsiveCss: string[] = [];
  const renderOpts = { responsiveCss, basePrefix: '' };
  const hdr = params.headerAst ? params.headerAst.nodes.map((n) => renderNodeHtml(n, renderOpts)).join('\n') : '';
  const body = params.extraBodyHtml ?? params.bodyAst.nodes.map((n) => renderNodeHtml(n, renderOpts)).join('\n');
  const ftr = params.footerAst ? params.footerAst.nodes.map((n) => renderNodeHtml(n, renderOpts)).join('\n') : '';

  const ogImg = sanitizeUrl(params.ogImageUrl, { fallback: '' });
  const canon = sanitizeUrl(params.canonicalUrl, { fallback: '' });
  const fav = sanitizeUrl(params.brand.faviconUrl, { fallback: '' });
  const cssAsset = `${params.assetPrefix || ''}/site-public.css`;
  const jsAsset = `${params.assetPrefix || ''}/site-public.js`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(params.title)}</title>
  ${params.description ? `<meta name="description" content="${escapeHtml(params.description)}" />` : ''}
  ${params.noindex ? `<meta name="robots" content="noindex,nofollow" />` : ''}
  ${canon ? `<link rel="canonical" href="${escapeHtml(canon)}" />` : ''}
  ${fav ? `<link rel="icon" href="${escapeHtml(fav)}" />` : ''}
  <meta property="og:title" content="${escapeHtml(params.title)}" />
  ${params.description ? `<meta property="og:description" content="${escapeHtml(params.description)}" />` : ''}
  <meta property="og:type" content="website" />
  ${ogImg ? `<meta property="og:image" content="${escapeHtml(ogImg)}" />` : ''}
  <link rel="stylesheet" href="${escapeHtml(cssAsset)}" />
  <style>${buildBrandCssVars(params.brand)}\n${responsiveCss.join('\n')}</style>
</head>
<body class="lps-body">
  ${params.isolationNotice ? `<div class="lps-sandbox-banner">${escapeHtml(params.isolationNotice)}</div>` : ''}
  ${hdr}
  <main class="lps-main">${body}</main>
  ${ftr}
  <script src="${escapeHtml(jsAsset)}" defer></script>
</body>
</html>`;
}

export function buildSitemapXml(origin: string, urls: Array<{ loc: string; lastmod?: string }>): string {
  const entries = urls
    .map(
      (u) => `  <url><loc>${escapeXml(`${origin}${u.loc.startsWith('/') ? u.loc : '/' + u.loc}`)}</loc>${u.lastmod ? `<lastmod>${escapeXml(u.lastmod)}</lastmod>` : ''}</url>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

export function buildRssXml(params: {
  siteName: string;
  siteDescription: string;
  origin: string;
  posts: Array<{ title: string; slug: string; excerpt: string; publishedAt: string; authorName?: string }>;
}): string {
  const items = params.posts
    .map(
      (p) => `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${escapeXml(`${params.origin}/blog/${encodeURIComponent(p.slug)}`)}</link>
      <guid>${escapeXml(`${params.origin}/blog/${encodeURIComponent(p.slug)}`)}</guid>
      <description>${escapeXml(p.excerpt)}</description>
      <pubDate>${new Date(p.publishedAt).toUTCString()}</pubDate>
      ${p.authorName ? `<author>${escapeXml(p.authorName)}</author>` : ''}
    </item>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(params.siteName)}</title>
    <link>${escapeXml(params.origin)}</link>
    <description>${escapeXml(params.siteDescription)}</description>
${items}
  </channel>
</rss>
`;
}
