// Idempotent legacy migration script for LeadPulse Step 1 of 18
// Imports legacy-backup/db.json (or data/db.json) and presets.js DEFAULT_PRESETS via legacy_id.
// Supports --dry-run to preview parsed records without touching PostgreSQL.

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { DEFAULT_PRESETS } from '../presets.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function resolveLegacyDbPath() {
  const backupPath = path.join(ROOT, 'legacy-backup', 'db.json');
  if (fs.existsSync(backupPath)) return backupPath;
  const dataPath = path.join(ROOT, 'data', 'db.json');
  if (fs.existsSync(dataPath)) return dataPath;
  return null;
}

function loadLegacyPayload() {
  const filePath = resolveLegacyDbPath();
  let parsed = null;
  if (filePath) {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  const funnelsMap = new Map();
  // Always ensure DEFAULT_PRESETS are available as baseline funnels keyed by legacy id
  for (const preset of DEFAULT_PRESETS) {
    funnelsMap.set(preset.id, preset);
  }
  // Override/add any customized funnels from db.json
  if (parsed && Array.isArray(parsed.funnels)) {
    for (const f of parsed.funnels) {
      if (f && f.id) funnelsMap.set(String(f.id), f);
    }
  }

  const leads = parsed && Array.isArray(parsed.leads) ? parsed.leads : [];
  const activeFunnelId =
    (parsed && typeof parsed.activeFunnelId === 'string' && parsed.activeFunnelId) ||
    DEFAULT_PRESETS[0].id;

  return {
    sourceFile: filePath,
    funnels: [...funnelsMap.values()],
    leads,
    activeFunnelId,
  };
}

async function run() {
  const dryRun = process.argv.includes('--dry-run');
  const payload = loadLegacyPayload();

  console.log(
    `[migrate-legacy] source=${payload.sourceFile || 'presets.js only (no db.json found)'} funnels=${payload.funnels.length} leads=${payload.leads.length} dryRun=${dryRun}`
  );

  if (dryRun) {
    console.log('[migrate-legacy] funnel legacy_ids:', payload.funnels.map((f) => f.id).join(', '));
    console.log('[migrate-legacy] dry-run complete; zero DB writes executed.');
    return;
  }

  const connStr = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
  if (!connStr) {
    throw new Error('Missing DATABASE_URL. Copy .env.example to .env and configure PostgreSQL first.');
  }

  const targetSlug = process.env.LEGACY_TARGET_WORKSPACE_SLUG || '';
  const targetEmail = process.env.LEGACY_TARGET_EMAIL || '';

  const client = new pg.Client({ connectionString: connStr });
  await client.connect();
  try {
    await client.query('BEGIN');

    // Locate target workspace (either explicit slug, explicit owner email, or earliest workspace)
    let target;
    if (targetSlug) {
      const r = await client.query(
        `SELECT w.id AS workspace_id, wm.user_id
         FROM lp_v2.workspaces w
         JOIN lp_v2.workspace_memberships wm ON wm.workspace_id = w.id
         WHERE w.slug = $1
         ORDER BY wm.created_at ASC
         LIMIT 1`,
        [targetSlug]
      );
      target = r.rows[0];
    } else if (targetEmail) {
      const r = await client.query(
        `SELECT wm.workspace_id, u.id AS user_id
         FROM lp_v2.users u
         JOIN lp_v2.workspace_memberships wm ON wm.user_id = u.id
         WHERE lower(u.email) = lower($1)
         ORDER BY wm.created_at ASC
         LIMIT 1`,
        [targetEmail]
      );
      target = r.rows[0];
    } else {
      const r = await client.query(
        `SELECT wm.workspace_id, wm.user_id
         FROM lp_v2.workspace_memberships wm
         ORDER BY wm.created_at ASC
         LIMIT 1`
      );
      target = r.rows[0];
    }

    if (!target) {
      throw new Error(
        'No workspace found. Sign up once via the LeadPulse Account button (or set LEGACY_TARGET_WORKSPACE_SLUG / LEGACY_TARGET_EMAIL) before running migrate:legacy.'
      );
    }

    // Run writes strictly under leadpulse_app RLS role
    await client.query('SET LOCAL ROLE leadpulse_app');
    await client.query('SET LOCAL search_path = lp_v2');
    await client.query('SELECT set_config($1, $2, true), set_config($3, $4, true)', [
      'app.current_user_id',
      target.user_id,
      'app.current_workspace_id',
      target.workspace_id,
    ]);

    for (let i = 0; i < payload.funnels.length; i++) {
      const f = payload.funnels[i];
      await client.query(
        `INSERT INTO lp_v2.legacy_funnels (
          workspace_id, legacy_id, slug, category, brand_name, accent_color,
          headline, subheadline, offer_badge, cta_text, webhook_url, questions_json, sort_order, deleted_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,NULL,now())
        ON CONFLICT (workspace_id, legacy_id) DO UPDATE SET
          slug = EXCLUDED.slug,
          category = EXCLUDED.category,
          brand_name = EXCLUDED.brand_name,
          accent_color = EXCLUDED.accent_color,
          headline = EXCLUDED.headline,
          subheadline = EXCLUDED.subheadline,
          offer_badge = EXCLUDED.offer_badge,
          cta_text = EXCLUDED.cta_text,
          webhook_url = EXCLUDED.webhook_url,
          questions_json = EXCLUDED.questions_json,
          sort_order = EXCLUDED.sort_order,
          deleted_at = NULL,
          updated_at = now()`,
        [
          target.workspace_id,
          String(f.id),
          String(f.slug || f.id),
          String(f.category || 'General'),
          String(f.brandName || 'LeadPulse'),
          String(f.accentColor || '#2563eb'),
          String(f.headline || ''),
          String(f.subheadline || ''),
          String(f.offerBadge || ''),
          String(f.ctaText || 'Submit Request'),
          String(f.webhookUrl || ''),
          JSON.stringify(Array.isArray(f.questions) ? f.questions : []),
          i,
        ]
      );
    }

    for (const l of payload.leads) {
      if (!l || !l.id) continue;
      const createdAt = l.createdAt && !Number.isNaN(new Date(l.createdAt).getTime())
        ? new Date(l.createdAt).toISOString()
        : new Date().toISOString();
      await client.query(
        `INSERT INTO lp_v2.legacy_leads (
          workspace_id, legacy_id, source, category, name, email, phone,
          company, website, address, status, score, notes, created_at, deleted_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,now())
        ON CONFLICT (workspace_id, legacy_id) DO UPDATE SET
          source = EXCLUDED.source,
          category = EXCLUDED.category,
          name = EXCLUDED.name,
          email = EXCLUDED.email,
          phone = EXCLUDED.phone,
          company = EXCLUDED.company,
          website = EXCLUDED.website,
          address = EXCLUDED.address,
          status = EXCLUDED.status,
          score = EXCLUDED.score,
          notes = EXCLUDED.notes,
          deleted_at = NULL,
          updated_at = now()`,
        [
          target.workspace_id,
          String(l.id),
          String(l.source || 'Inbound Funnel'),
          String(l.category || 'General'),
          String(l.name || 'Unknown'),
          String(l.email || ''),
          String(l.phone || ''),
          String(l.company || ''),
          String(l.website || ''),
          String(l.address || ''),
          String(l.status || 'New'),
          Number.isFinite(Number(l.score)) ? Math.max(0, Math.min(100, Math.round(Number(l.score)))) : 75,
          String(l.notes || ''),
          createdAt,
        ]
      );
    }

    await client.query(
      `UPDATE lp_v2.workspaces SET active_legacy_funnel_id = $1, updated_at = now() WHERE id = $2`,
      [payload.activeFunnelId, target.workspace_id]
    );

    await client.query('COMMIT');
    console.log(
      `[migrate-legacy] Successfully imported ${payload.funnels.length} funnel(s) and ${payload.leads.length} lead(s) into workspace ${target.workspace_id}.`
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

run().catch((err) => {
  console.error('[migrate-legacy] FAILED:', err.message);
  process.exit(1);
});
