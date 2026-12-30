import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { getSystemDb, withTenantDb } from '../db/index.js';
import {
  activities,
  auditLogs,
  communityMembers,
  consentRecords,
  contacts,
  dataExportJobs,
  deletionRequests,
  enrollments,
  formSubmissions,
  opportunities,
  orders,
  trackingEvents,
} from '../db/schema.js';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Zero-dependency valid ZIP archive builder (PK\x03\x04 STORE entries + central directory + EOCD).
 * Opens cleanly in Windows Explorer, macOS Archive Utility, unzip, and Python zipfile!
 */
export function buildZipBuffer(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const dataBuf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // STORE (uncompressed)
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export async function generatePrivacyExportZip(params: {
  userId: string;
  workspaceId: string;
  regulation: 'GDPR' | 'CCPA' | 'DPDP';
  subjectContactId?: string | null;
}) {
  const payload = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, async (tx) => {
    const cFilter = params.subjectContactId
      ? and(eq(contacts.workspaceId, params.workspaceId), eq(contacts.id, params.subjectContactId))
      : eq(contacts.workspaceId, params.workspaceId);
    const cRows = await tx.select().from(contacts).where(cFilter);
    const oRows = await tx.select().from(opportunities).where(eq(opportunities.workspaceId, params.workspaceId));
    const aRows = await tx.select().from(activities).where(eq(activities.workspaceId, params.workspaceId));
    const ordRows = await tx.select().from(orders).where(eq(orders.workspaceId, params.workspaceId));
    const conRows = await tx.select().from(consentRecords).where(eq(consentRecords.workspaceId, params.workspaceId));
    const alRows = await tx.select().from(auditLogs).where(eq(auditLogs.workspaceId, params.workspaceId));
    return { contacts: cRows, opportunities: oRows, activities: aRows, orders: ordRows, consents: conRows, auditLogs: alRows };
  });

  const zip = buildZipBuffer([
    { name: 'manifest.json', content: JSON.stringify({ regulation: params.regulation, workspaceId: params.workspaceId, exportedAt: new Date().toISOString() }, null, 2) },
    { name: 'contacts.json', content: JSON.stringify(payload.contacts, null, 2) },
    { name: 'opportunities.json', content: JSON.stringify(payload.opportunities, null, 2) },
    { name: 'activities.json', content: JSON.stringify(payload.activities, null, 2) },
    { name: 'orders.json', content: JSON.stringify(payload.orders, null, 2) },
    { name: 'consents.json', content: JSON.stringify(payload.consents, null, 2) },
    { name: 'audit_logs.json', content: JSON.stringify(payload.auditLogs, null, 2) },
  ]);
  const sha = crypto.createHash('sha256').update(zip).digest('hex');

  const [job] = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .insert(dataExportJobs)
      .values({
        workspaceId: params.workspaceId,
        requestedByUserId: params.userId,
        scope: params.subjectContactId ? 'contact' : 'workspace',
        subjectContactId: params.subjectContactId ?? null,
        regulation: params.regulation,
        status: 'completed',
        zipObjectKey: `workspaces/${params.workspaceId}/exports/privacy-${Date.now()}.zip`,
        zipSha256: sha,
        byteSize: zip.length,
      })
      .returning()
  );
  return { job, zipBytes: zip, sha256: sha };
}

/**
 * Cascading Right-to-Erasure job (GDPR / CCPA / India DPDP).
 * Deletes/anonymizes mutable PII records cleanly while preserving immutable audit integrity.
 */
export async function executeRightToErasure(params: {
  userId: string;
  workspaceId: string;
  regulation: 'GDPR' | 'CCPA' | 'DPDP';
  subjectEmail?: string;
  subjectContactId?: string | null;
}) {
  const email = (params.subjectEmail || '').trim().toLowerCase();
  const sysDb = getSystemDb();

  const summary = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, async (tx) => {
    const targetContacts = params.subjectContactId
      ? await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.workspaceId, params.workspaceId), eq(contacts.id, params.subjectContactId)))
      : email
      ? await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.workspaceId, params.workspaceId), sql`lower(${contacts.email}) = ${email}`))
      : [];

    const cIds = targetContacts.map((c) => c.id);
    let scrubbedContacts = 0;
    let deletedConsents = 0;
    let deletedSubmissions = 0;
    let deletedTracking = 0;

    for (const cid of cIds) {
      const d1 = await tx.delete(consentRecords).where(and(eq(consentRecords.workspaceId, params.workspaceId), eq(consentRecords.contactId, cid))).returning({ id: consentRecords.id });
      deletedConsents += d1.length;
      const d2 = await tx.delete(formSubmissions).where(and(eq(formSubmissions.workspaceId, params.workspaceId), eq(formSubmissions.contactId, cid))).returning({ id: formSubmissions.id });
      deletedSubmissions += d2.length;
      const d3 = await sysDb.delete(trackingEvents).where(and(eq(trackingEvents.workspaceId, params.workspaceId), eq(trackingEvents.contactId, cid))).returning({ id: trackingEvents.id });
      deletedTracking += d3.length;

      await tx
        .update(contacts)
        .set({
          firstName: 'Deleted',
          lastName: 'User',
          fullName: 'Deleted Data Subject',
          email: `erased+${cid.slice(0, 8)}@redacted.invalid`,
          phoneRaw: '',
          phoneE164: null,
          notes: '',
          customFieldsJson: {},
          dndEmail: true,
          dndSms: true,
          deletedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(contacts.id, cid));
      scrubbedContacts += 1;
    }

    return {
      scrubbedContacts,
      deletedConsents,
      deletedSubmissions,
      deletedTracking,
      note: 'Immutable audit trails (activities, document_events) retained per legal compliance; mutable PII redacted.',
    };
  });

  const [reqRow] = await withTenantDb({ userId: params.userId, workspaceId: params.workspaceId }, (tx) =>
    tx
      .insert(deletionRequests)
      .values({
        workspaceId: params.workspaceId,
        requestedByUserId: params.userId,
        subjectEmail: email,
        subjectContactId: params.subjectContactId ?? null,
        regulation: params.regulation,
        status: 'completed',
        cascadeSummaryJson: summary,
        completedAt: new Date(),
      })
      .returning()
  );
  return reqRow;
}
