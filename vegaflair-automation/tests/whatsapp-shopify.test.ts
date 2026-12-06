import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hmacSha256Base64, hmacSha256Hex } from '../src/utils/crypto.js';
import { registerCustomer } from '../src/services/identity.js';
import {
  confirmAppointment,
  confirmWhatsAppOrderBusinessAcceptance,
  initiateWhatsAppAction,
  receiveWhatsAppWebhookPost,
  retryFailedWhatsAppEvents,
} from '../src/services/whatsapp.js';
import { receiveShopifyWebhook } from '../src/services/shopify.js';
import { createTestHarness } from './test-helper.js';

function makeMetaPayload(from: string, body: string, msgId: string, extraField?: string) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    ...(extraField ? { extraField } : {}),
    entry: [
      {
        id: 'WABA_TEST',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '2348090000100', phone_number_id: 'pid_1' },
              messages: [{ id: msgId, from, timestamp: '1733450000', type: 'text', text: { body } }],
            },
          },
        ],
      },
    ],
  });
}

describe('WhatsApp Automation (Workflow A) & Shopify Integration (Workflow B)', () => {
  it('validates Meta GET verification token, POST HMAC-SHA256 signatures, malformed & oversized payloads', async () => {
    const h = await createTestHarness();
    try {
      // Valid GET verification
      const okGet = await h.request('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=chal_9988');
      assert.equal(okGet.status, 200);
      assert.equal(okGet.text, 'chal_9988');

      // Invalid GET token
      const badGet = await h.request('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=chal');
      assert.equal(badGet.status, 403);

      // Forged POST signature -> 401
      const payload = makeMetaPayload('+2348035550101', 'Hello VEGAFLAIR', 'wamid.forged.1');
      const forged = await receiveWhatsAppWebhookPost(h.env, payload, 'sha256=' + 'a'.repeat(64));
      assert.equal(forged.status, 401);

      // Malformed JSON with valid signature -> 400
      const badJson = '{broken-json';
      const badJsonSig = `sha256=${await hmacSha256Hex('test-meta-app-secret', badJson)}`;
      const badJsonRes = await receiveWhatsAppWebhookPost(h.env, badJson, badJsonSig);
      assert.equal(badJsonRes.status, 400);

      // Oversized payload -> 413
      const huge = 'x'.repeat(260 * 1024);
      const hugeSig = `sha256=${await hmacSha256Hex('test-meta-app-secret', huge)}`;
      const hugeRes = await receiveWhatsAppWebhookPost(h.env, huge, hugeSig);
      assert.equal(hugeRes.status, 413);
    } finally {
      h.close();
    }
  });

  it('prevents duplicate webhook replays, deduplicates same message ID across differing envelopes, and retries failed processing', async () => {
    const h = await createTestHarness();
    try {
      const raw1 = makeMetaPayload('+2348035550101', 'Hello VEGAFLAIR', 'wamid.dup.001');
      const sig1 = `sha256=${await hmacSha256Hex('test-meta-app-secret', raw1)}`;

      // Durable inbox failure does NOT acknowledge 200
      const failInbox = await receiveWhatsAppWebhookPost(h.env, raw1, sig1, { simulateInboxFailure: true });
      assert.equal(failInbox.status, 500);

      // Valid signed delivery accepted
      const ok1 = await receiveWhatsAppWebhookPost(h.env, raw1, sig1);
      assert.equal(ok1.status, 200);
      assert.equal(ok1.body.duplicate, false);

      // Identical payload replay accepted without duplicate storage
      const replay = await receiveWhatsAppWebhookPost(h.env, raw1, sig1);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.duplicate, true);
      assert.equal(replay.body.duplicateReason, 'payload_sha256');

      // Same wa_message_id inside a differing payload envelope -> deduplicated by wa_message_id!
      const rawDiffEnvelope = makeMetaPayload('+2348035550101', 'Hello VEGAFLAIR', 'wamid.dup.001', 'different_envelope');
      const sigDiff = `sha256=${await hmacSha256Hex('test-meta-app-secret', rawDiffEnvelope)}`;
      const diffRes = await receiveWhatsAppWebhookPost(h.env, rawDiffEnvelope, sigDiff);
      assert.equal(diffRes.status, 200);
      assert.equal(diffRes.body.duplicate, true);
      assert.equal(diffRes.body.duplicateReason, 'wa_message_id');

      const inboxCount = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM whatsapp_webhook_inbox').first<{ cnt: number }>();
      assert.equal(inboxCount?.cnt, 1);

      // Processor failure -> marked failed, then retried cleanly
      const rawRetry = makeMetaPayload('+2348035550101', 'Second message for retry', 'wamid.retry.002');
      const sigRetry = `sha256=${await hmacSha256Hex('test-meta-app-secret', rawRetry)}`;
      const failProc = await receiveWhatsAppWebhookPost(h.env, rawRetry, sigRetry, { simulateProcessorFailure: true });
      assert.equal(failProc.status, 200);
      assert.equal(failProc.body.processingState, 'failed');

      const retryRes = await retryFailedWhatsAppEvents(h.env);
      assert.equal(retryRes.retried, 1);
      assert.equal(retryRes.processed, 1);
    } finally {
      h.close();
    }
  });

  it('executes Workflow A: click != consultation, closed-without-order creates no Order ID, and accepted order is idempotent', async () => {
    const h = await createTestHarness();
    try {
      const reg = await registerCustomer(h.env, {
        fullName: 'Amara Okonkwo',
        whatsappPhone: '08035550101',
        contactPermission: true,
        privacyAccepted: true,
        acquisitionSource: 'instagram',
      });
      if (!reg.ok || reg.outcome !== 'created') assert.fail();
      const cli = await h.env.DB.prepare('SELECT id, client_code FROM clients WHERE client_code = ?').bind(reg.client.clientCode).first<{ id: string; client_code: string }>();

      // 1. Click WhatsApp action -> initiated only, 0 orders, 0 consultations completed
      const init1 = await initiateWhatsAppAction(h.env, {
        clientId: cli!.id,
        workflowType: 'enquiry_consultation',
        acquisitionSource: 'instagram',
      });
      assert.equal(init1.state, 'initiated');

      // 2. Conversation closed without order -> creates NO Order ID
      const closeRaw = makeMetaPayload('+2348035550101', `Just browsing, no order today. Ref: ${init1.interactionRef}`, 'wamid.close.1');
      const closeSig = `sha256=${await hmacSha256Hex('test-meta-app-secret', closeRaw)}`;
      const closeRes = await receiveWhatsAppWebhookPost(h.env, closeRaw, closeSig);
      assert.equal((closeRes.body.conversation as { state: string }).state, 'closed_without_order');
      const ordCnt0 = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM orders').first<{ cnt: number }>();
      assert.equal(ordCnt0?.cnt, 0);

      // 3. Full consultation -> customer confirmation -> business acceptance -> ONE unique Order ID
      const init2 = await initiateWhatsAppAction(h.env, {
        clientId: cli!.id,
        workflowType: 'enquiry_consultation',
        acquisitionSource: 'instagram',
      });

      const m1 = makeMetaPayload('+2348035550101', `Hello VEGAFLAIR (${cli!.client_code}), Ref: ${init2.interactionRef}. I want a bronze silk evening gown for a gala on 2026-12-20.`, 'wamid.wa.1');
      await receiveWhatsAppWebhookPost(h.env, m1, `sha256=${await hmacSha256Hex('test-meta-app-secret', m1)}`);

      const m2 = makeMetaPayload('+2348035550101', `CONFIRM ORDER for the bronze silk evening gown. Ref: ${init2.interactionRef}`, 'wamid.wa.2');
      const r2 = await receiveWhatsAppWebhookPost(h.env, m2, `sha256=${await hmacSha256Hex('test-meta-app-secret', m2)}`);
      assert.equal((r2.body.conversation as { state: string }).state, 'business_acceptance_pending');

      // Owner business acceptance
      const acc1 = await confirmWhatsAppOrderBusinessAcceptance(h.env, {
        conversationId: init2.conversationId,
        ownerId: 'owner-1',
      });
      assert.equal(acc1.ok, true);
      if (!acc1.ok) assert.fail();
      assert.match(acc1.order.order_code, /^VGF-O-\d{4}-\d{4}$/);
      assert.equal(acc1.order.order_channel, 'whatsapp');

      // Repeated acceptance is idempotent -> returns exact same Order ID!
      const acc2 = await confirmWhatsAppOrderBusinessAcceptance(h.env, {
        conversationId: init2.conversationId,
        ownerId: 'owner-1',
      });
      assert.equal(acc2.ok, true);
      if (!acc2.ok) assert.fail();
      assert.equal(acc2.alreadyCreated, true);
      assert.equal(acc2.order.order_code, acc1.order.order_code);

      // Appointment fitting workflow reuses existing Order ID and creates a Fitting record without inventing a second Order ID
      const apptMsg = makeMetaPayload('+2348035550101', `I want to book a fitting on 2026-12-15 for order ${acc1.order.order_code}`, 'wamid.fit.1');
      await receiveWhatsAppWebhookPost(h.env, apptMsg, `sha256=${await hmacSha256Hex('test-meta-app-secret', apptMsg)}`);
      const apptRow = await h.env.DB.prepare('SELECT id, appointment_status, related_order_id FROM appointments LIMIT 1').first<{ id: string; appointment_status: string; related_order_id: string }>();
      assert.equal(apptRow?.appointment_status, 'requested');
      assert.equal(apptRow?.related_order_id, acc1.order.id);

      const confAppt = await confirmAppointment(h.env, { appointmentId: apptRow!.id, ownerId: 'owner-1' });
      assert.equal(confAppt.ok, true);
      if (confAppt.ok) assert.ok(confAppt.fittingId);

      // Still only 1 order in DB
      const ordCnt1 = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM orders').first<{ cnt: number }>();
      assert.equal(ordCnt1?.cnt, 1);
    } finally {
      h.close();
    }
  });

  it('executes Workflow B (Shopify) independently, verifies HMAC, prevents duplicate orders, updates existing, and flags ambiguous matches', async () => {
    const h = await createTestHarness();
    try {
      const reg = await registerCustomer(h.env, {
        fullName: 'Amara Okonkwo',
        whatsappPhone: '08035550101',
        email: 'amara@example.test',
        contactPermission: true,
        privacyAccepted: true,
        acquisitionSource: 'instagram',
      });
      if (!reg.ok || reg.outcome !== 'created') assert.fail();

      const shopifyBody = JSON.stringify({
        id: 7700112233,
        name: '#VF-2001',
        created_at: '2026-12-06T03:00:00Z',
        fulfillment_status: null,
        total_price: '450000.00', // MUST be ignored (payments excluded)
        note_attributes: [{ name: 'utm_source', value: 'instagram' }],
        customer: { id: 9901, first_name: 'Amara', last_name: 'Okonkwo', email: 'amara@example.test', phone: '+2348035550101' },
        line_items: [{ title: 'Obsidian Blazer Dress', product_type: 'Editorial Tailoring', variant_title: 'Obsidian / M', quantity: 1 }],
      });

      // Invalid HMAC -> 401
      const badHmac = await receiveShopifyWebhook(h.env, {
        topic: 'orders/create',
        rawBody: shopifyBody,
        hmacHeader: 'invalid-hmac',
        webhookIdHeader: 'wh-1',
      });
      assert.equal(badHmac.status, 401);

      // Valid Shopify orders/create
      const validHmac = await hmacSha256Base64('test-shopify-secret', shopifyBody);
      const ok1 = await receiveShopifyWebhook(h.env, {
        topic: 'orders/create',
        rawBody: shopifyBody,
        hmacHeader: validHmac,
        webhookIdHeader: 'wh-1',
      });
      assert.equal(ok1.status, 200);
      const ord1 = ok1.body.order as { order_code: string; shopify_order_number: string; order_channel: string; unresolved_client_flag: number };
      assert.match(ord1.order_code, /^VGF-O-\d{4}-\d{4}$/);
      assert.equal(ord1.shopify_order_number, '#VF-2001');
      assert.equal(ord1.order_channel, 'shopify');
      assert.equal(ord1.unresolved_client_flag, 0);
      assert.equal('total_price' in ord1, false);

      // Repeated orders/create with new webhook ID -> reuses existing VEGAFLAIR Order ID (no duplicate!)
      const replay = await receiveShopifyWebhook(h.env, {
        topic: 'orders/create',
        rawBody: shopifyBody,
        hmacHeader: validHmac,
        webhookIdHeader: 'wh-2-replay',
      });
      assert.equal(replay.status, 200);
      assert.equal((replay.body.order as { order_code: string }).order_code, ord1.order_code);

      // orders/updated updates existing order without creating a second one
      const updatedBody = JSON.stringify({
        id: 7700112233,
        name: '#VF-2001',
        fulfillment_status: 'fulfilled',
        customer: { id: 9901, first_name: 'Amara', last_name: 'Okonkwo', email: 'amara@example.test' },
        line_items: [{ title: 'Obsidian Blazer Dress', product_type: 'Editorial Tailoring', variant_title: 'Obsidian / M', quantity: 1 }],
      });
      const updHmac = await hmacSha256Base64('test-shopify-secret', updatedBody);
      const updRes = await receiveShopifyWebhook(h.env, {
        topic: 'orders/updated',
        rawBody: updatedBody,
        hmacHeader: updHmac,
        webhookIdHeader: 'wh-3-upd',
      });
      assert.equal(updRes.status, 200);
      assert.equal((updRes.body.order as { order_code: string; production_status: string }).order_code, ord1.order_code);
      assert.equal((updRes.body.order as { production_status: string }).production_status, 'completed');

      // Ambiguous Shopify customer (different name on existing phone) -> preserved as unresolved_client_flag = 1
      const ambigBody = JSON.stringify({
        id: 7700119999,
        name: '#VF-2002',
        customer: { id: 9999, first_name: 'Unknown', last_name: 'Shopper', email: 'other@example.test', phone: '+2348035550101' },
        line_items: [{ title: 'Silk Kaftan', quantity: 1 }],
      });
      const ambigHmac = await hmacSha256Base64('test-shopify-secret', ambigBody);
      const ambigRes = await receiveShopifyWebhook(h.env, {
        topic: 'orders/create',
        rawBody: ambigBody,
        hmacHeader: ambigHmac,
        webhookIdHeader: 'wh-4-ambig',
      });
      assert.equal(ambigRes.status, 200);
      assert.equal(ambigRes.body.unresolvedClient, true);
      assert.equal((ambigRes.body.order as { unresolved_client_flag: number; client_id: string | null }).unresolved_client_flag, 1);
      assert.equal((ambigRes.body.order as { client_id: string | null }).client_id, null);

      const totalOrders = await h.env.DB.prepare('SELECT COUNT(*) as cnt FROM orders').first<{ cnt: number }>();
      assert.equal(totalOrders?.cnt, 2);
    } finally {
      h.close();
    }
  });
});
