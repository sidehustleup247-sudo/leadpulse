import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDefaultHomePageAst, sitePageAstSchema, BLOCK_TYPES } from '../server/src/sites/ast.js';
import {
  buildBrandCssVars,
  buildRssXml,
  buildSitemapXml,
  renderFullSiteHtml,
  sanitizeColor,
  sanitizeEmbedVideoUrl,
  sanitizeRichText,
  sanitizeUrl,
} from '../server/src/sites/renderer.js';
import { normalizeHostname } from '../server/src/sites/host-routing.js';

test('Step 5 AST validates all 15 website & blog block types plus Step 4 compatibility', () => {
  for (const required of [
    'section', 'container', 'grid', 'heading', 'rich_text', 'image', 'video',
    'button', 'nav', 'form_embed', 'pricing_table', 'faq', 'testimonial', 'countdown', 'footer',
  ]) {
    assert.ok((BLOCK_TYPES as readonly string[]).includes(required), `missing block ${required}`);
  }
  const ast = buildDefaultHomePageAst('Apex Growth');
  const parsed = sitePageAstSchema.parse(ast);
  assert.ok(parsed.nodes.length >= 5);
});

test('Step 5 sanitizer blocks XSS scripts, javascript: URLs, CSS injection, and untrusted embeds', () => {
  const html = sanitizeRichText('Hello **world** <script>alert(1)</script> [bad](javascript:alert(2)) [ok](https://example.com)');
  assert.ok(html.includes('<strong>world</strong>'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('href="https://example.com/"'));

  assert.equal(sanitizeUrl('javascript:alert(1)'), '#');
  assert.equal(sanitizeUrl('data:text/html,<script>x</script>'), '#');
  assert.equal(sanitizeUrl('//evil.example/x'), '#');
  assert.equal(sanitizeUrl('https://ok.example/path'), 'https://ok.example/path');

  assert.equal(sanitizeColor('#2563eb'), '#2563eb');
  assert.equal(sanitizeColor('red; background:url(javascript:1)'), '');

  assert.equal(sanitizeEmbedVideoUrl('https://youtu.be/dQw4w9WgXcQ'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  assert.equal(sanitizeEmbedVideoUrl('https://evil.example/embed/123'), null);
});

test('Step 5 renders Brand Board CSS vars, responsive overrides, sitemap.xml, and rss.xml', () => {
  const css = buildBrandCssVars({ primaryColor: '#059669', headingFont: 'Plus Jakarta Sans', buttonRadiusPx: 999 });
  assert.ok(css.includes('--lp-primary:#059669'));
  assert.ok(css.includes('--lp-btn-radius:999px'));

  const html = renderFullSiteHtml({
    title: 'Demo <Site>',
    description: 'SEO desc',
    brand: { primaryColor: '#059669' },
    bodyAst: {
      version: 1,
      nodes: [
        {
          id: 'h1',
          type: 'heading',
          props: { text: 'Hello <World>', level: 1 },
          style: { fontSizePx: 42, responsive: { mobile: { fontSizePx: 28 } } },
        },
        { id: 'cd1', type: 'countdown', props: { heading: 'Sale', targetIso: '2030-01-01T00:00:00Z' } },
      ],
    },
  });
  assert.ok(html.includes('Demo &lt;Site&gt;'));
  assert.ok(html.includes('Hello &lt;World&gt;'));
  assert.ok(html.includes('@media (max-width: 600px)'));
  assert.ok(html.includes('data-target="2030-01-01T00:00:00Z"'));

  const sm = buildSitemapXml('https://acme.example', [{ loc: '/' }, { loc: '/blog/post-1' }]);
  assert.ok(sm.includes('<loc>https://acme.example/blog/post-1</loc>'));
  const rss = buildRssXml({
    siteName: 'Acme & Co',
    siteDescription: 'Updates',
    origin: 'https://acme.example',
    posts: [{ title: 'Post <1>', slug: 'post-1', excerpt: 'Hi', publishedAt: '2026-01-01T00:00:00Z' }],
  });
  assert.ok(rss.includes('<title>Acme &amp; Co</title>'));
  assert.ok(rss.includes('<title>Post &lt;1&gt;</title>'));
});

test('normalizeHostname validates and normalizes Host headers strictly', () => {
  assert.equal(normalizeHostname('WWW.Example.COM:8080'), 'www.example.com');
  assert.equal(normalizeHostname('acme.sites.localhost:8080'), 'acme.sites.localhost');
  assert.equal(normalizeHostname('bad host\r\nX-Inject: 1'), '');
  assert.equal(normalizeHostname(''), '');
});
