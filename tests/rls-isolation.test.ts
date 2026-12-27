import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { closeDb, getSystemDb, withTenantDb } from '../server/src/db/index.js';
import {
  agencies,
  apiKeys,
  auditLogs,
  customDomains,
  jobs,
  legacyFunnels,
  legacyLeads,
  mediaAssets,
  users,
  webhookEndpoints,
  workspaceMemberships,
  workspaces,
} from '../server/src/db/schema.js';
import { encryptSecret, generateApiKey, hashPassword } from '../server/src/crypto.js';

const HAS_DB = Boolean(process.env.DATABASE_URL);

test(
  'PostgreSQL RLS strictly isolates Workspace A from reading, updating, or deleting Workspace B rows',
  { skip: !HAS_DB ? 'DATABASE_URL not configured yet' : false },
  async () => {
    const sysDb = getSystemDb();
    const runTag = crypto.randomBytes(5).toString('hex');
    const masterKey =
      process.env.ENCRYPTION_MASTER_KEY && /^[0-9a-fA-F]{64}$/.test(process.env.ENCRYPTION_MASTER_KEY)
        ? process.env.ENCRYPTION_MASTER_KEY
        : crypto.randomBytes(32).toString('hex');

    let agencyAId = '';
    let agencyBId = '';
    let userAId = '';
    let userBId = '';

    try {
      const [agencyA] = await sysDb
        .insert(agencies)
        .values({ name: `Test Agency A ${runTag}`, slug: `rls-agency-a-${runTag}` })
        .returning();
      const [agencyB] = await sysDb
        .insert(agencies)
        .values({ name: `Test Agency B ${runTag}`, slug: `rls-agency-b-${runTag}` })
        .returning();
      agencyAId = agencyA.id;
      agencyBId = agencyB.id;

      const [wsA] = await sysDb
        .insert(workspaces)
        .values({ agencyId: agencyA.id, name: 'Workspace A', slug: `rls-ws-a-${runTag}` })
        .returning();
      const [wsB] = await sysDb
        .insert(workspaces)
        .values({ agencyId: agencyB.id, name: 'Workspace B', slug: `rls-ws-b-${runTag}` })
        .returning();

      const [userA] = await sysDb
        .insert(users)
        .values({
          email: `rls-a-${runTag}@example.com`,
          passwordHash: hashPassword('TestPass123!'),
          fullName: 'User A',
        })
        .returning();
      const [userB] = await sysDb
        .insert(users)
        .values({
          email: `rls-b-${runTag}@example.com`,
          passwordHash: hashPassword('TestPass123!'),
          fullName: 'User B',
        })
        .returning();
      userAId = userA.id;
      userBId = userB.id;

      await sysDb.insert(workspaceMemberships).values([
        { workspaceId: wsA.id, userId: userA.id, role: 'owner' },
        { workspaceId: wsB.id, userId: userB.id, role: 'owner' },
      ]);

      // Seed Workspace B data across ALL tenant-scoped tables under B's RLS context
      const keyB = generateApiKey();
      const bIds = await withTenantDb({ userId: userB.id, workspaceId: wsB.id }, async (tx) => {
        const [dom] = await tx
          .insert(customDomains)
          .values({
            workspaceId: wsB.id,
            hostname: `b-${runTag}.leadpulse.test`,
            verificationToken: 'tok-b',
          })
          .returning();
        const [ak] = await tx
          .insert(apiKeys)
          .values({
            workspaceId: wsB.id,
            createdByUserId: userB.id,
            name: 'Key B',
            keyPrefix: keyB.keyPrefix,
            keyHash: keyB.keyHash,
          })
          .returning();
        const [ma] = await tx
          .insert(mediaAssets)
          .values({
            workspaceId: wsB.id,
            uploadedByUserId: userB.id,
            storageProvider: 'r2',
            bucket: 'private',
            objectKey: `workspaces/${wsB.id}/test-${runTag}.png`,
            originalFilename: 'secret.png',
            mimeType: 'image/png',
            sizeBytes: 123,
          })
          .returning();
        const [wh] = await tx
          .insert(webhookEndpoints)
          .values({
            workspaceId: wsB.id,
            name: 'Webhook B',
            url: 'https://example.com/hook-b',
            signingSecretEncrypted: encryptSecret('secret-b', masterKey),
          })
          .returning();
        const [al] = await tx
          .insert(auditLogs)
          .values({
            workspaceId: wsB.id,
            actorUserId: userB.id,
            action: 'test.b',
            entityType: 'workspace',
            entityId: wsB.id,
          })
          .returning();
        const [jb] = await tx
          .insert(jobs)
          .values({
            workspaceId: wsB.id,
            jobType: 'system.ping',
            idempotencyKey: `b-job-${runTag}`,
          })
          .returning();
        const [fnl] = await tx
          .insert(legacyFunnels)
          .values({
            workspaceId: wsB.id,
            legacyId: `fnl-b-${runTag}`,
            slug: `slug-b-${runTag}`,
            category: 'Dental',
            brandName: 'B Dental',
            headline: 'B Secret Funnel',
          })
          .returning();
        const [ld] = await tx
          .insert(legacyLeads)
          .values({
            workspaceId: wsB.id,
            legacyId: `lead-b-${runTag}`,
            name: 'B Secret Lead',
          })
          .returning();
        return { dom, ak, ma, wh, al, jb, fnl, ld };
      });

      // Attempt cross-tenant READ, UPDATE, DELETE as User A in Workspace A
      await withTenantDb({ userId: userA.id, workspaceId: wsA.id }, async (tx) => {
        assert.equal((await tx.select().from(customDomains).where(eq(customDomains.id, bIds.dom.id))).length, 0);
        assert.equal((await tx.select().from(apiKeys).where(eq(apiKeys.id, bIds.ak.id))).length, 0);
        assert.equal((await tx.select().from(mediaAssets).where(eq(mediaAssets.id, bIds.ma.id))).length, 0);
        assert.equal((await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, bIds.wh.id))).length, 0);
        assert.equal((await tx.select().from(auditLogs).where(eq(auditLogs.id, bIds.al.id))).length, 0);
        assert.equal((await tx.select().from(jobs).where(eq(jobs.id, bIds.jb.id))).length, 0);
        assert.equal((await tx.select().from(legacyFunnels).where(eq(legacyFunnels.id, bIds.fnl.id))).length, 0);
        assert.equal((await tx.select().from(legacyLeads).where(eq(legacyLeads.id, bIds.ld.id))).length, 0);
        assert.equal((await tx.select().from(workspaces).where(eq(workspaces.id, wsB.id))).length, 0);

        const upd = await tx
          .update(legacyLeads)
          .set({ name: 'HIJACKED' })
          .where(eq(legacyLeads.id, bIds.ld.id))
          .returning();
        assert.equal(upd.length, 0);

        const del = await tx
          .delete(legacyLeads)
          .where(eq(legacyLeads.id, bIds.ld.id))
          .returning();
        assert.equal(del.length, 0);
      });

      // Attempt spoofed session setting workspaceId = wsB while userId = userA -> MUST return 0 rows!
      await withTenantDb({ userId: userA.id, workspaceId: wsB.id }, async (tx) => {
        const spoofed = await tx.select().from(legacyLeads).where(eq(legacyLeads.id, bIds.ld.id));
        assert.equal(spoofed.length, 0);
      });

      // Attempt cross-tenant INSERT into Workspace B as User A -> MUST throw RLS violation
      await assert.rejects(async () => {
        await withTenantDb({ userId: userA.id, workspaceId: wsA.id }, async (tx) => {
          await tx.insert(legacyLeads).values({
            workspaceId: wsB.id,
            legacyId: `spoof-${runTag}`,
            name: 'Spoofed Lead',
          });
        });
      });

      // Confirm Workspace B's lead is completely untouched
      const [stillThere] = await withTenantDb({ userId: userB.id, workspaceId: wsB.id }, async (tx) =>
        tx.select().from(legacyLeads).where(eq(legacyLeads.id, bIds.ld.id))
      );
      assert.equal(stillThere?.name, 'B Secret Lead');
    } finally {
      if (agencyAId) await sysDb.delete(agencies).where(eq(agencies.id, agencyAId)).catch(() => undefined);
      if (agencyBId) await sysDb.delete(agencies).where(eq(agencies.id, agencyBId)).catch(() => undefined);
      if (userAId) await sysDb.delete(users).where(eq(users.id, userAId)).catch(() => undefined);
      if (userBId) await sysDb.delete(users).where(eq(users.id, userBId)).catch(() => undefined);
      await closeDb();
    }
  }
);
