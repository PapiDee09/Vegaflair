import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TesseractOcrAdapter } from '../src/adapters/ocr-tesseract.js';
import { seedSyntheticPrototypeData } from '../src/db/seed.js';
import { createEncryptedBackupSnapshot } from '../src/services/backup.js';
import {
  createQrUploadSession,
  ingestUploadedDocument,
  reviewUploadedDocument,
  validateUploadSessionToken,
} from '../src/services/documents.js';
import {
  authenticateOwner,
  initiateClientClaimOrSignIn,
  registerCustomer,
} from '../src/services/identity.js';
import { receiveShopifyWebhook } from '../src/services/shopify.js';
import {
  confirmWhatsAppOrderBusinessAcceptance,
  initiateWhatsAppAction,
  receiveWhatsAppWebhookPost,
  verifyWhatsAppWebhookGet,
} from '../src/services/whatsapp.js';
import { hmacSha256Base64, hmacSha256Hex } from '../src/utils/crypto.js';
import { PUBLISHED_DEMO_OWNER_PASSCODE } from '../src/utils/security.js';
import { createTestHarness } from './test-helper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

describe('Prototype Verification & Gap Closure Regressions', () => {
  it('runs real local Tesseract WASM OCR on synthetic PNG measurement fixtures and enforces mandatory human review', async () => {
    const ocr = new TesseractOcrAdapter();
    const h = await createTestHarness({ ocrAdapter: ocr });
    try {
      // Create matching client VGF-C-00002 (Zainab Bello) and VGF-C-00001 (Amara Okonkwo)
      await h.env.DB.prepare(
        `INSERT INTO clients (
           id, tenant_id, client_code, full_name, normalized_name,
           whatsapp_phone_e164, account_state, relationship_status, import_source,
           first_acquisition_source, last_acquisition_source, contact_permission,
           registered_at, updated_at
         ) VALUES
         ('cli-amara', 'vegaflair', 'VGF-C-00001', 'Amara Okonkwo', 'amara okonkwo', '+2348035550101', 'active', 'active_client', 'seed', 'instagram', 'instagram', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
         ('cli-zainab', 'vegaflair', 'VGF-C-00002', 'Zainab Bello', 'zainab bello', '+2348095550102', 'active', 'active_client', 'seed', 'customer_referral', 'customer_referral', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      ).run();

      // 1. Clean printed measurement card PNG (ordinary raster pixels, zero embedded comments)
      const printedPng = new Uint8Array(fs.readFileSync(path.join(FIXTURES_DIR, 'printed-measurement-card.png')));
      const resPrinted = await ingestUploadedDocument(h.env, {
        filename: 'printed-measurement-card.png',
        mimeType: 'image/png',
        bytes: printedPng,
        uploadedBy: 'owner-1',
      });
      assert.equal(resPrinted.ok, true);
      if (!resPrinted.ok) assert.fail();

      assert.ok(resPrinted.ocrMeta.engine.startsWith('tesseract.js-wasm'));
      assert.ok((resPrinted.ocrMeta.confidence ?? 0) >= 80);
      const rawText = String((resPrinted.document as Record<string, unknown>).raw_extracted_text ?? '');
      assert.ok(!rawText.includes('OCR worker queued'), 'Must run real OCR rather than queued placeholder');
      assert.equal(resPrinted.extractedFields.clientCode, 'VGF-C-00002');
      assert.equal(resPrinted.extractedFields.units, 'in');
      assert.equal(resPrinted.extractedFields.bust, 38.5);
      assert.equal(resPrinted.extractedFields.waist, 30.5);
      assert.equal(resPrinted.extractedFields.hips, 43.5);
      assert.equal(resPrinted.extractedFields.shoulder, 16);
      assert.equal(resPrinted.extractedFields.sleeveLength, 24);
      assert.equal(resPrinted.extractedFields.dressLength, 61.5);
      assert.equal(resPrinted.extractedFields.fabricDesignNotes, 'Champagne silk organza');
      assert.equal(resPrinted.proposedMatch.clientId, 'cli-zainab');
      assert.equal((resPrinted.document as Record<string, unknown>).parsing_status, 'review_required');

      // Mandatory human review: zero approved measurements until owner explicitly approves
      const measBefore = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM measurements').first<{ cnt: number }>();
      assert.equal(measBefore?.cnt, 0);

      // 2. Skewed, notebook-lined handwritten-style PNG with blurred Waist line
      const notePng = new Uint8Array(
        fs.readFileSync(path.join(FIXTURES_DIR, 'handwritten-style-measurement-note.png'))
      );
      const resNote = await ingestUploadedDocument(h.env, {
        filename: 'handwritten-style-measurement-note.png',
        mimeType: 'image/png',
        bytes: notePng,
        uploadedBy: 'owner-1',
      });
      assert.equal(resNote.ok, true);
      if (!resNote.ok) assert.fail();

      assert.ok(resNote.ocrMeta.engine.startsWith('tesseract.js-wasm'));
      assert.equal(resNote.extractedFields.clientCode, 'VGF-C-00001');
      assert.equal(resNote.extractedFields.bust, 36.5);
      assert.equal(resNote.extractedFields.hips, 41);
      assert.equal(resNote.extractedFields.dressLength, 59);
      assert.equal(resNote.extractedFields.waist, null, 'Blurred waist value must NOT be fabricated');
      assert.ok(
        resNote.uncertaintyFlags.some((f) => f.field === 'waist'),
        'Missing/blurred core waist measurement must trigger an uncertainty flag for owner review'
      );

      // Owner approves printed sheet -> creates version 1 measurement
      const approve = await reviewUploadedDocument(h.env, {
        documentId: String((resPrinted.document as Record<string, unknown>).id),
        ownerId: 'owner-1',
        decision: 'approved',
        clientId: 'cli-zainab',
        expectedClientCode: 'VGF-C-00002',
      });
      assert.equal(approve.ok, true);
      const measAfter = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM measurements').first<{ cnt: number }>();
      assert.equal(measAfter?.cnt, 1);

      // 3. Truthful unavailable behavior when NO OCR adapter is attached (never fakes "OCR worker queued")
      const noOcrHarness = await createTestHarness({ ocrAdapter: undefined });
      try {
        const resNoOcr = await ingestUploadedDocument(noOcrHarness.env, {
          filename: 'photo.png',
          mimeType: 'image/png',
          bytes: printedPng,
          uploadedBy: 'owner-1',
        });
        assert.equal(resNoOcr.ok, true);
        if (!resNoOcr.ok) assert.fail();
        assert.equal(resNoOcr.ocrMeta.engine, 'unavailable');
        assert.ok(resNoOcr.uncertaintyFlags.some((f) => f.field === 'ocr' && f.severity === 'critical'));
      } finally {
        noOcrHarness.close();
      }
    } finally {
      await ocr.terminate();
      h.close();
    }
  });

  it('blocks localhost/127.0.0.1 mobile QR origins, enforces short TTL/quota/revocation, and isolates phone-only uploads', async () => {
    // Harness WITHOUT MOBILE_UPLOAD_BASE_URL to test desktop localhost refusal
    const hLoopback = await createTestHarness({
      envOverrides: { MOBILE_UPLOAD_BASE_URL: undefined, PUBLIC_APP_URL: undefined },
    });
    try {
      const blockedRes = await hLoopback.request('http://127.0.0.1:8787/api/owner/upload-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${hLoopback.ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(blockedRes.status, 422);
      assert.equal(blockedRes.json.code, 'LOOPBACK_QR_ORIGIN_BLOCKED');

      const blockedLocalhost = await hLoopback.request('http://localhost:8787/api/owner/upload-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${hLoopback.ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(blockedLocalhost.status, 422);
      assert.equal(blockedLocalhost.json.code, 'LOOPBACK_QR_ORIGIN_BLOCKED');

      await assert.rejects(
        () => createQrUploadSession(hLoopback.env, { ownerId: 'owner-1', baseUrl: 'http://127.0.0.1:8787' }),
        /loopback/i
      );
    } finally {
      hLoopback.close();
    }

    // Harness WITH non-loopback LAN origin
    const h = await createTestHarness({
      envOverrides: { MOBILE_UPLOAD_BASE_URL: 'http://10.1.0.189:8787' },
    });
    try {
      const createRes = await h.request('http://127.0.0.1:8787/api/owner/upload-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${h.ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxFiles: 2, ttlMs: 999_999_999 }),
      });
      assert.equal(createRes.status, 201);
      const uploadUrl = String(createRes.json.uploadUrl);
      const token = String(createRes.json.token);
      const sessionId = String(createRes.json.sessionId);

      assert.ok(uploadUrl.startsWith('http://10.1.0.189:8787/mobile-upload?token='));
      assert.ok(!uploadUrl.includes('127.0.0.1') && !uploadUrl.includes('localhost'));

      // TTL must be capped <= 30 minutes even if caller asks for longer
      const msUntilExpiry = new Date(String(createRes.json.expiresAt)).getTime() - Date.now();
      assert.ok(msUntilExpiry <= 30 * 60 * 1000 + 5000);

      // Phone token cannot access owner or customer routes
      const ownerProbe = await h.request('/api/owner/clients', {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(ownerProbe.status, 401);
      const custProbe = await h.request('/api/customer/me', {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(custProbe.status, 401);

      // Batch upload exceeding maxFiles (3 > 2) must be rejected atomically with 429
      const overQuota = await h.request(`/api/upload-sessions/upload?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          files: [
            { filename: 'a.txt', mimeType: 'text/plain', textContent: 'Bust: 36' },
            { filename: 'b.txt', mimeType: 'text/plain', textContent: 'Bust: 37' },
            { filename: 'c.txt', mimeType: 'text/plain', textContent: 'Bust: 38' },
          ],
        }),
      });
      assert.equal(overQuota.status, 429);
      assert.equal(overQuota.json.code, 'UPLOAD_SESSION_QUOTA_EXCEEDED');

      // Valid phone upload returns minimal receipt (zero client PII) & ignores injected clientId
      const okUpload = await h.request(`/api/upload-sessions/upload?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'injected-client-id',
          filename: 'phone-note.txt',
          mimeType: 'text/plain',
          textContent: 'Units: in\nBust: 36\nWaist: 28\nHips: 40',
        }),
      });
      assert.equal(okUpload.status, 201);
      assert.equal(okUpload.json.remainingFiles, 1);
      const firstReceipt = (okUpload.json.uploads as Array<Record<string, unknown>>)[0]!;
      assert.equal(firstReceipt.proposedMatch, undefined);
      assert.equal(firstReceipt.extractedFields, undefined);

      // Owner revokes session -> phone token immediately blocked with 403
      const revokeRes = await h.request(`/api/owner/upload-sessions/${sessionId}/revoke`, {
        method: 'POST',
        headers: { authorization: `Bearer ${h.ownerToken}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(revokeRes.status, 200);

      const postRevokeValidate = await validateUploadSessionToken(h.env, token);
      assert.equal(postRevokeValidate.ok, false);
      if (!postRevokeValidate.ok) assert.equal(postRevokeValidate.status, 403);
    } finally {
      h.close();
    }
  });

  it('strictly restricts demo passcode, demo routes, OTP disclosure, and default secrets outside simulated local mode', async () => {
    const hProd = await createTestHarness({
      skipOwnerBootstrap: true,
      envOverrides: {
        ENVIRONMENT: 'production',
        SIMULATION_MODE: 'false',
        OWNER_DEMO_PASSCODE: PUBLISHED_DEMO_OWNER_PASSCODE,
        OWNER_PASSCODE: undefined,
        WHATSAPP_VERIFY_TOKEN: undefined,
        WHATSAPP_APP_SECRET: undefined,
        SHOPIFY_WEBHOOK_SECRET: undefined,
        BACKUP_ENCRYPTION_KEY: undefined,
      },
    });
    try {
      // 1. Published demo owner passcode strictly rejected in production
      const demoOwnerLogin = await authenticateOwner(hProd.env, PUBLISHED_DEMO_OWNER_PASSCODE);
      assert.equal(demoOwnerLogin.ok, false);
      if (!demoOwnerLogin.ok) {
        assert.equal(demoOwnerLogin.status, 403);
        assert.equal(demoOwnerLogin.code, 'DEMO_PASSCODE_DISABLED');
      }

      // 2. Missing production OWNER_PASSCODE fails closed (503)
      const missingSecretLogin = await authenticateOwner(hProd.env, 'some-other-passcode');
      assert.equal(missingSecretLogin.ok, false);
      if (!missingSecretLogin.ok) {
        assert.equal(missingSecretLogin.status, 503);
        assert.equal(missingSecretLogin.code, 'OWNER_AUTH_NOT_CONFIGURED');
      }

      // 3. Explicit strong non-demo OWNER_PASSCODE works
      hProd.env.OWNER_PASSCODE = 'vgf-prod-secret-99887766';
      const validProdLogin = await authenticateOwner(hProd.env, 'vgf-prod-secret-99887766');
      assert.equal(validProdLogin.ok, true);

      // 4. All /api/dev/* demo endpoints are strictly disabled (403)
      const devPersonas = await hProd.request('/api/dev/personas');
      assert.equal(devPersonas.status, 403);
      assert.equal(devPersonas.json.code, 'DEMO_ENDPOINTS_DISABLED');

      const devAssume = await hProd.request('/api/dev/assume-persona', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'owner' }),
      });
      assert.equal(devAssume.status, 403);

      // 5. Synthetic seeding refuses to run outside simulated local mode
      const seedRes = await seedSyntheticPrototypeData(hProd.env);
      assert.equal(seedRes.seeded, false);

      // 6. Customer verification OTP is NEVER disclosed in HTTP/service response outside simulated local mode
      const reg = await registerCustomer(hProd.env, {
        fullName: 'Real Production Client',
        whatsappPhone: '08031112233',
        contactPermission: true,
        privacyAccepted: true,
      });
      assert.equal(reg.ok, true);
      if (!reg.ok || reg.outcome !== 'created') assert.fail();

      const otpReq = await initiateClientClaimOrSignIn(hProd.env, {
        clientCode: reg.client.clientCode,
        whatsappPhone: '08031112233',
      });
      assert.equal(otpReq.ok, true);
      if (!otpReq.ok) assert.fail();
      assert.equal((otpReq.claim as Record<string, unknown>).demoOtpPreview, undefined);
      assert.equal(otpReq.claim.verificationMode, 'whatsapp_otp_required');

      // 7. Webhooks & encrypted backups fail closed when production secrets are unset (no local dev fallbacks)
      const waGet = verifyWhatsAppWebhookGet(
        new URL('https://example.com/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=vegaflair-local-verify-token&hub.challenge=123'),
        hProd.env
      );
      assert.equal(waGet.status, 503);

      const waPost = await receiveWhatsAppWebhookPost(hProd.env, '{}', 'sha256=' + '0'.repeat(64));
      assert.equal(waPost.status, 503);

      const shPost = await receiveShopifyWebhook(hProd.env, {
        topic: 'orders/create',
        rawBody: '{}',
        hmacHeader: 'abc',
        webhookIdHeader: 'wh-1',
      });
      assert.equal(shPost.status, 503);

      const bkpRes = await createEncryptedBackupSnapshot(hProd.env, 'owner-prod');
      assert.equal(bkpRes.ok, false);
      if (!bkpRes.ok) assert.equal(bkpRes.status, 503);
    } finally {
      hProd.close();
    }
  });

  it('blocks unauthorized WhatsApp conversation reads, reports truthful integration status, and keeps Workflows A and B independent', async () => {
    const h = await createTestHarness();
    try {
      // Truthful /api/health separates running local services from simulated external adapters
      const healthRes = await h.request('/api/health');
      assert.equal(healthRes.status, 200);
      const sim = healthRes.json.simulatedAdapters as Record<string, string>;
      assert.ok((sim.metaWhatsAppCloudApi ?? '').includes('simulated'));
      assert.ok((sim.shopifyStorefrontWebhooks ?? '').includes('simulated'));
      assert.ok((sim.googleSheetsApi ?? '').includes('simulated'));
      assert.ok((sim.cloudflareR2Bucket ?? '').includes('simulated'));

      // Register Client A and Client B
      const regA = await registerCustomer(h.env, {
        fullName: 'Amina Musa',
        whatsappPhone: '08030001111',
        email: 'amina@example.test',
        contactPermission: true,
        privacyAccepted: true,
      });
      const regB = await registerCustomer(h.env, {
        fullName: 'Tolu Adeyemi',
        whatsappPhone: '08090002222',
        email: 'tolu@example.test',
        contactPermission: true,
        privacyAccepted: true,
      });
      if (!regA.ok || regA.outcome !== 'created' || !regB.ok || regB.outcome !== 'created') assert.fail();

      const cliA = await h.env.DB.prepare('SELECT id FROM clients WHERE client_code = ?').bind(regA.client.clientCode).first<{ id: string }>();

      // Workflow A: WhatsApp consultation -> owner acceptance -> order_channel = 'whatsapp'
      const initWa = await initiateWhatsAppAction(h.env, {
        clientId: cliA!.id,
        workflowType: 'enquiry_consultation',
      });

      // Security check: unauthenticated user & Client B MUST NOT read Client A's conversation even in simulation mode!
      const unauthConv = await h.request(`/api/whatsapp/conversations/${initWa.conversationId}/messages`);
      assert.equal(unauthConv.status, 403);
      const clientBConv = await h.request(`/api/whatsapp/conversations/${initWa.conversationId}/messages`, {
        headers: { authorization: `Bearer ${regB.sessionToken}` },
      });
      assert.equal(clientBConv.status, 403);
      const clientAConv = await h.request(`/api/whatsapp/conversations/${initWa.conversationId}/messages`, {
        headers: { authorization: `Bearer ${regA.sessionToken}` },
      });
      assert.equal(clientAConv.status, 200);

      // Drive Workflow A through signed Meta webhook + owner acceptance
      const sendWa = async (text: string, id: string) => {
        const raw = JSON.stringify({
          object: 'whatsapp_business_account',
          entry: [
            {
              changes: [
                {
                  field: 'messages',
                  value: {
                    metadata: { display_phone_number: '2348090000100' },
                    messages: [{ id, from: '2348030001111', type: 'text', text: { body: text } }],
                  },
                },
              ],
            },
          ],
        });
        const sig = `sha256=${await hmacSha256Hex('test-meta-app-secret', raw)}`;
        return receiveWhatsAppWebhookPost(h.env, raw, sig);
      };

      await sendWa(`Hello VEGAFLAIR, Ref: ${initWa.interactionRef}. I want a bronze silk evening gown for a wedding on 2026-12-28.`, 'wamid.ind.1');
      await sendWa(`CONFIRM ORDER Ref: ${initWa.interactionRef}`, 'wamid.ind.2');

      const waOrder = await confirmWhatsAppOrderBusinessAcceptance(h.env, {
        conversationId: initWa.conversationId,
        ownerId: 'owner-1',
      });
      assert.equal(waOrder.ok, true);
      if (!waOrder.ok) assert.fail();

      // Workflow B: Independent Shopify webhook for the same client
      const shopifyRaw = JSON.stringify({
        id: '777000111',
        name: '#VF-7771',
        customer: { first_name: 'Amina', last_name: 'Musa', email: 'amina@example.test', phone: '+2348030001111' },
        line_items: [{ title: 'Ivory Crepe Suit', product_type: 'Editorial Tailoring', quantity: 1 }],
      });
      const shopifyHmac = await hmacSha256Base64('test-shopify-secret', shopifyRaw);
      const shRes = await receiveShopifyWebhook(h.env, {
        topic: 'orders/create',
        rawBody: shopifyRaw,
        hmacHeader: shopifyHmac,
        webhookIdHeader: 'wh-ind-7771',
      });
      assert.equal(shRes.status, 200);

      // Verify both orders exist independently in the common orders register with distinct channels
      const orders = await h.env.DB
        .prepare(`SELECT order_code, order_channel, consultation_id, shopify_order_number FROM orders WHERE client_id = ? ORDER BY created_at ASC`)
        .bind(cliA!.id)
        .all<{ order_code: string; order_channel: string; consultation_id: string | null; shopify_order_number: string | null }>();

      assert.equal(orders.results.length, 2);
      const waRow = orders.results.find((o) => o.order_channel === 'whatsapp')!;
      const shRow = orders.results.find((o) => o.order_channel === 'shopify')!;
      assert.ok(waRow && shRow);
      assert.notEqual(waRow.order_code, shRow.order_code);
      assert.equal(waRow.shopify_order_number, null);
      assert.equal(shRow.consultation_id, null);
      assert.equal(shRow.shopify_order_number, '#VF-7771');
    } finally {
      h.close();
    }
  });
});
