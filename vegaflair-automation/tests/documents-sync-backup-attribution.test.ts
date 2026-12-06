import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerCustomer } from '../src/services/identity.js';
import {
  createQrUploadSession,
  ingestUploadedDocument,
  MAX_DOCUMENT_UPLOAD_BYTES,
  reviewUploadedDocument,
  validateUploadSessionToken,
} from '../src/services/documents.js';
import {
  getAllNineSheetSections,
  processSyncOutbox,
  setSheetsFailureSimulation,
  syncClientToSheets,
} from '../src/services/sheets.js';
import {
  createEncryptedBackupSnapshot,
  restoreSheetsProjectionFromBackup,
  verifyBackupIntegrity,
} from '../src/services/backup.js';
import { getConversionOverview, recordAttributionEvent } from '../src/services/attribution.js';
import { createDirectAtelierOrder } from '../src/services/owner.js';
import { createTestHarness } from './test-helper.js';

describe('Documents, QR Sessions, 9-Section Sheets Sync, Backups & Attribution', () => {
  it('validates document uploads, QR session expiry, uncertainty detection, human approval, versioning, and wrong-client guard', async () => {
    const h = await createTestHarness();
    try {
      const regA = await registerCustomer(h.env, {
        fullName: 'Amara Okonkwo',
        whatsappPhone: '08035550101',
        contactPermission: true,
        privacyAccepted: true,
      });
      const regB = await registerCustomer(h.env, {
        fullName: 'Zainab Bello',
        whatsappPhone: '08095550102',
        contactPermission: true,
        privacyAccepted: true,
      });
      if (!regA.ok || regA.outcome !== 'created' || !regB.ok || regB.outcome !== 'created') assert.fail();

      const cliA = await h.env.DB.prepare('SELECT id, client_code FROM clients WHERE client_code = ?').bind(regA.client.clientCode).first<{ id: string; client_code: string }>();
      const cliB = await h.env.DB.prepare('SELECT id, client_code FROM clients WHERE client_code = ?').bind(regB.client.clientCode).first<{ id: string; client_code: string }>();

      // Unsupported file type rejected (415)
      const badType = await ingestUploadedDocument(h.env, {
        filename: 'malware.exe',
        mimeType: 'application/x-msdownload',
        bytes: new Uint8Array([1, 2, 3]),
        uploadedBy: 'owner-1',
      });
      assert.equal(badType.ok, false);
      if (!badType.ok) assert.equal(badType.status, 415);

      // Oversized file rejected (413)
      const hugeBytes = new Uint8Array(MAX_DOCUMENT_UPLOAD_BYTES + 10);
      const tooBig = await ingestUploadedDocument(h.env, {
        filename: 'huge.png',
        mimeType: 'image/png',
        bytes: hugeBytes,
        uploadedBy: 'owner-1',
      });
      assert.equal(tooBig.ok, false);
      if (!tooBig.ok) assert.equal(tooBig.status, 413);

      // Invalid & expired QR upload sessions rejected
      const badQr = await validateUploadSessionToken(h.env, 'invalid-token');
      assert.equal(badQr.ok, false);
      if (!badQr.ok) assert.equal(badQr.status, 401);

      const expiredQr = await createQrUploadSession(h.env, {
        ownerId: 'owner-1',
        baseUrl: 'http://192.168.1.50:8787',
        ttlMs: -500,
      });
      const expCheck = await validateUploadSessionToken(h.env, expiredQr.token);
      assert.equal(expCheck.ok, false);
      if (!expCheck.ok) assert.equal(expCheck.status, 410);

      // Valid QR upload session with multi-file upload via HTTP endpoint (non-loopback origin)
      const qr = await createQrUploadSession(h.env, {
        ownerId: 'owner-1',
        baseUrl: 'http://192.168.1.50:8787',
      });
      assert.ok(qr.qrSvg.includes('<svg'));
      assert.ok(qr.uploadUrl.startsWith('http://192.168.1.50:8787/mobile-upload?token='));

      const uploadRes = await h.request(`/api/upload-sessions/upload?token=${encodeURIComponent(qr.token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          files: [
            {
              filename: 'amara-v1.txt',
              mimeType: 'text/plain',
              textContent: `Client: Amara Okonkwo\nClient ID: ${cliA!.client_code}\nUnits: cm\nBust: 91\nWaist: 71?\nHips: 104\nDress length: 152`,
            },
            {
              filename: 'amara-reject.txt',
              mimeType: 'text/plain',
              textContent: 'Illegible smudge',
            },
          ],
        }),
      });
      assert.equal(uploadRes.status, 201);
      assert.equal(uploadRes.json.count, 2);

      // Verify phone-scoped upload receipt does NOT leak client PII or proposed matches
      const receipts = uploadRes.json.uploads as Array<Record<string, unknown>>;
      assert.equal(receipts[0]!.proposedMatch, undefined);
      assert.equal(receipts[0]!.extractedFields, undefined);
      assert.ok(typeof receipts[0]!.documentCode === 'string');

      // Fetch full parsed documents via authenticated Owner Atelier endpoint
      const ownerDocsRes = await h.request('/api/owner/documents', {
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      assert.equal(ownerDocsRes.status, 200);
      const ownerDocs = ownerDocsRes.json.documents as Array<{
        id: string;
        original_filename: string;
        uncertaintyFlags: Array<{ field: string }>;
        extractedFields: { units: string; waist: number | null };
      }>;
      const docV1 = ownerDocs.find((d) => d.original_filename === 'amara-v1.txt')!;
      const docReject = ownerDocs.find((d) => d.original_filename === 'amara-reject.txt')!;

      // Uncertainty highlighted for "Waist: 71?" (never guessed!) and units preserved as cm
      assert.equal(docV1.extractedFields.units, 'cm');
      assert.equal(docV1.extractedFields.waist, null);
      assert.ok(docV1.uncertaintyFlags.some((f) => f.field === 'waist'));

      // Rejected document does NOT create measurements
      const rej = await reviewUploadedDocument(h.env, {
        documentId: docReject.id,
        ownerId: 'owner-1',
        decision: 'rejected',
        reviewNotes: 'Illegible photo',
      });
      assert.equal(rej.ok, true);
      const measCnt0 = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM measurements').first<{ cnt: number }>();
      assert.equal(measCnt0?.cnt, 0);

      // Wrong-client attachment prevention
      const mismatch = await reviewUploadedDocument(h.env, {
        documentId: docV1.id,
        ownerId: 'owner-1',
        decision: 'approved',
        clientId: cliB!.id,
        expectedClientCode: cliA!.client_code,
      });
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) assert.equal(mismatch.status, 409);

      // Owner corrects Waist and approves v1
      const app1 = await reviewUploadedDocument(h.env, {
        documentId: docV1.id,
        ownerId: 'owner-1',
        decision: 'approved',
        clientId: cliA!.id,
        expectedClientCode: cliA!.client_code,
        correctedFields: { waist: 72, units: 'cm' },
      });
      assert.equal(app1.ok, true);
      if (app1.ok) assert.equal(app1.versionNumber, 1);

      // Second approved document creates v2 and supersedes v1 (preserving history!)
      const doc2 = await ingestUploadedDocument(h.env, {
        filename: 'amara-v2.txt',
        mimeType: 'text/plain',
        bytes: new TextEncoder().encode(`Client ID: ${cliA!.client_code}\nUnits: cm\nBust: 92\nWaist: 73\nHips: 105`),
        uploadedBy: 'owner-1',
      });
      if (!doc2.ok) assert.fail();
      const app2 = await reviewUploadedDocument(h.env, {
        documentId: (doc2.document as { id: string }).id,
        ownerId: 'owner-1',
        decision: 'approved',
        clientId: cliA!.id,
      });
      assert.equal(app2.ok, true);
      if (app2.ok) assert.equal(app2.versionNumber, 2);

      const versions = await h.env.DB
        .prepare('SELECT version_number, verification_status, waist FROM measurements WHERE client_id = ? ORDER BY version_number ASC')
        .bind(cliA!.id)
        .all<{ version_number: number; verification_status: string; waist: number }>();
      assert.equal(versions.results.length, 2);
      assert.equal(versions.results[0]!.verification_status, 'superseded');
      assert.equal(versions.results[0]!.waist, 72);
      assert.equal(versions.results[1]!.verification_status, 'approved');
      assert.equal(versions.results[1]!.waist, 73);
    } finally {
      h.close();
    }
  });

  it('handles 9-section Sheets sync outages, idempotent retries, encrypted cold backups, and RBAC-protected recovery', async () => {
    const h = await createTestHarness();
    try {
      const reg = await registerCustomer(h.env, {
        fullName: 'Tolu Adeyemi',
        whatsappPhone: '08125550103',
        contactPermission: true,
        privacyAccepted: true,
        acquisitionSource: 'tiktok',
      });
      if (!reg.ok || reg.outcome !== 'created') assert.fail();
      const cli = await h.env.DB.prepare('SELECT id FROM clients WHERE client_code = ?').bind(reg.client.clientCode).first<{ id: string }>();

      // Verify all 9 required sections exist and NO Payments section exists
      const sheets1 = await getAllNineSheetSections(h.env);
      assert.equal(Object.keys(sheets1.sections).length, 9);
      assert.equal('Payments' in sheets1.sections, false);
      assert.equal(sheets1.sections.Clients.length, 1);

      // Simulate Sheets API outage -> authoritative D1 update survives, outbox marks failed
      await setSheetsFailureSimulation(h.env.DB, true);
      await syncClientToSheets(h.env, cli!.id);
      const failedCount = await h.env.DB.prepare(`SELECT COUNT(*) as cnt FROM sync_outbox WHERE status = 'failed'`).first<{ cnt: number }>();
      assert.ok((failedCount?.cnt ?? 0) >= 1);

      // Disable outage & retry outbox -> syncs cleanly without duplicating projected client rows!
      await setSheetsFailureSimulation(h.env.DB, false);
      const retryRes = await processSyncOutbox(h.env, 50);
      assert.ok(retryRes.synced >= 1);
      assert.equal(retryRes.failed, 0);

      const sheetsAfterRetry = await getAllNineSheetSections(h.env);
      assert.equal(sheetsAfterRetry.sections.Clients.length, 1);

      // Generate AES-256-GCM encrypted backup snapshot & verify SHA-256 integrity
      const bkp = await createEncryptedBackupSnapshot(h.env, 'owner-1');
      assert.equal(bkp.ok, true);
      if (!bkp.ok) assert.fail();

      const verify = await verifyBackupIntegrity(h.env, bkp.manifest.id);
      assert.equal(verify.ok, true);
      if (verify.ok) assert.equal(verify.verified, true);

      // Simulate accidental deletion of projected Clients tab in Sheets
      await h.env.DB.prepare(`DELETE FROM sheets_projection WHERE section = 'Clients'`).run();
      const wiped = await getAllNineSheetSections(h.env);
      assert.equal(wiped.sections.Clients.length, 0);

      // Access control during restoration: customer token MUST be rejected (401)!
      const unauthRestore = await h.request(`/api/owner/backups/${bkp.manifest.id}/restore`, {
        method: 'POST',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        body: '{}',
      });
      assert.equal(unauthRestore.status, 401);

      // Owner restores projected Sheets rows cleanly from verified snapshot
      const restored = await restoreSheetsProjectionFromBackup(h.env, bkp.manifest.id, 'owner-1');
      assert.equal(restored.ok, true);
      const sheetsRestored = await getAllNineSheetSections(h.env);
      assert.equal(sheetsRestored.sections.Clients.length, 1);
    } finally {
      h.close();
    }
  });

  it('tracks truthful attribution: click is not conversion, unknown is not invented, and one order is counted once', async () => {
    const h = await createTestHarness();
    try {
      const reg = await registerCustomer(h.env, {
        fullName: 'Adaeze Obi',
        whatsappPhone: '08075550111',
        contactPermission: true,
        privacyAccepted: true,
        acquisitionSource: 'instagram',
      });
      if (!reg.ok || reg.outcome !== 'created') assert.fail();
      const cli = await h.env.DB.prepare('SELECT id FROM clients WHERE client_code = ?').bind(reg.client.clientCode).first<{ id: string }>();

      // Click WhatsApp ONLY -> must NOT count as an order conversion
      await recordAttributionEvent(h.env.DB, {
        eventType: 'whatsapp_action_clicked',
        clientId: cli!.id,
        acquisitionSource: 'instagram',
      });
      const ov1 = await getConversionOverview(h.env.DB);
      const ig1 = ov1.sourceBreakdown.find((s) => s.source === 'instagram');
      assert.equal(ig1?.whatsappClicks, 1);
      assert.equal(ig1?.totalOrders, 0);

      // Create one order and try recording order_created twice -> counted strictly ONCE
      const ord = await createDirectAtelierOrder(h.env, {
        clientId: cli!.id,
        ownerId: 'owner-1',
        garmentCategory: 'Evening Gown',
      });
      if (!ord.ok) assert.fail();

      await recordAttributionEvent(h.env.DB, {
        eventType: 'order_created',
        clientId: cli!.id,
        orderId: ord.order.id,
        acquisitionSource: 'instagram',
      });

      const orderEvents = await h.env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM attribution_events WHERE order_id = ? AND event_type = 'order_created'`)
        .bind(ord.order.id)
        .first<{ cnt: number }>();
      assert.equal(orderEvents?.cnt, 1);

      // Unknown source stays unknown (never invented)
      await recordAttributionEvent(h.env.DB, { eventType: 'website_visit', acquisitionSource: null });
      const ov2 = await getConversionOverview(h.env.DB);
      assert.ok(ov2.sourceBreakdown.some((s) => s.source === 'unknown'));
    } finally {
      h.close();
    }
  });
});
