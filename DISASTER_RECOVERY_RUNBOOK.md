# LeadPulse Disaster Recovery Runbook

## 1. Recovery Objectives
- **RPO (Recovery Point Objective):** `<= 15 minutes` (Supabase Point-In-Time Recovery / WAL archiving on paid tier; daily snapshots on free tier).
- **RTO (Recovery Time Objective):** `<= 30 minutes` for API + Redis restore; `<= 60 minutes` for full database restore.

## 2. Schema Isolation Safety (`lp_v2` vs `public`)
- All LeadPulse v2 SaaS data lives exclusively inside Postgres schema **`lp_v2`**.
- Existing `public` schema (`21` tables for `leadpulse-app`) is untouched and must **never** be dropped during LeadPulse v2 migrations or rollbacks.

## 3. Application Rollback (Git Tags)
- Prototype baseline tag: `legacy-v0-prototype` (`63e9c63`).
- Every completed step is an atomic commit on `main`. Roll back cleanly via:
  1. `git log --oneline -n 20`
  2. `git revert <bad-commit>` (preferred over destructive `reset --hard` in production).
  3. `npm.cmd run typecheck; npm.cmd run build` and restart server.

## 4. Database Restore Drill
1. Open Supabase Dashboard → **Database → Backups / PITR** for project `kujetrdsupiwqorzygdq`.
2. Restore to a **new staging branch/project first** (never overwrite production blind).
3. Verify schema row counts & RLS:
   - `SELECT count(*) FROM information_schema.tables WHERE table_schema='lp_v2' AND table_type='BASE TABLE';`
   - `SELECT count(*) FROM pg_tables WHERE schemaname='lp_v2' AND NOT rowsecurity;` (must return `0`).
4. Run `npm.cmd run test:rls` against staging before switching `DATABASE_URL`.

## 5. Redis Outage Recovery
- Redis holds rate limits, BullMQ queues, magic-link SSO tokens, and offline idempotency keys.
- If Redis restarts cleanly, persistent PostgreSQL state remains authoritative. Check `/api/health/ready` until `redis: "ready"`.
- Re-queue failed/dead-letter jobs visible in `GET /api/platform/webhooks/dlq`.

## 6. Secret Rotation Procedure
1. Rotate `SESSION_SECRET` (invalidates sessions cleanly; users re-authenticate).
2. Re-encrypt third-party OAuth tokens (`stripe_accounts`, `calendar_connections`, `review_connections`, `ad_connections`) when rotating `ENCRYPTION_MASTER_KEY`.
3. Rotate provider keys (`STRIPE_WEBHOOK_SECRET`, `TWILIO_AUTH_TOKEN`, `DOCUMENSO_WEBHOOK_SECRET`, `EMAIL_WEBHOOK_SECRET`) one provider at a time and test signed webhooks immediately.
