import type { ClientRow, Env, OrderRow, OrderStage } from '../types.js';
import { sha256Hex, verifyShopifyHmac } from '../utils/crypto.js';
import { generateOrderCode, newUuid, nowIso, recordAuditLog } from '../utils/ids.js';
import { nameSimilarity, normalizeNigerianPhone } from '../utils/phone.js';
import { resolveWebhookSecret } from '../utils/security.js';
import { normalizeAcquisitionSource, recordAttributionEvent } from './attribution.js';
import { syncOrderToSheets } from './sheets.js';

export const MAX_SHOPIFY_WEBHOOK_BYTES = 256 * 1024;

export interface ShopifyOrderWebhookPayload {
  id: number | string;
  name?: string; // e.g. "#VF-1042"
  order_number?: number | string;
  created_at?: string;
  updated_at?: string;
  cancelled_at?: string | null;
  fulfillment_status?: string | null;
  note?: string | null;
  referring_site?: string | null;
  landing_site?: string | null;
  source_name?: string | null;
  note_attributes?: Array<{ name: string; value: string }>;
  customer?: {
    id?: number | string;
    first_name?: string;
    last_name?: string;
    email?: string;
    phone?: string;
  };
  line_items?: Array<{
    title?: string;
    variant_title?: string;
    product_type?: string;
    properties?: Array<{ name: string; value: string }>;
    quantity?: number;
  }>;
  // NOTE: Any payment/price/financial fields sent by Shopify are intentionally NOT read or stored.
}

function mapShopifyStatusToStage(payload: ShopifyOrderWebhookPayload, existingStage?: OrderStage): OrderStage {
  if (payload.cancelled_at) return 'cancelled';
  if (payload.fulfillment_status === 'fulfilled') return 'completed';
  if (payload.fulfillment_status === 'partial') return 'ready_for_pickup';
  if (existingStage && existingStage !== 'pending') return existingStage;
  return 'confirmed';
}

function extractShopifyAttribution(payload: ShopifyOrderWebhookPayload): {
  source: string;
  campaignId: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  explicitClientCode: string | null;
} {
  const attrs = new Map<string, string>();
  for (const attr of payload.note_attributes ?? []) {
    if (attr.name && attr.value) {
      attrs.set(attr.name.trim().toLowerCase(), attr.value.trim());
    }
  }

  let utmSource = attrs.get('utm_source') ?? attrs.get('vgf_source') ?? null;
  let utmMedium = attrs.get('utm_medium') ?? null;
  let utmCampaign = attrs.get('utm_campaign') ?? attrs.get('campaign_id') ?? null;
  const explicitClientCode = attrs.get('vgf_client_code') ?? attrs.get('client_id') ?? null;

  if (payload.landing_site) {
    try {
      const fakeUrl = new URL(payload.landing_site, 'https://shop.vegaflair.com');
      utmSource = utmSource ?? fakeUrl.searchParams.get('utm_source') ?? fakeUrl.searchParams.get('vgf_source');
      utmMedium = utmMedium ?? fakeUrl.searchParams.get('utm_medium');
      utmCampaign = utmCampaign ?? fakeUrl.searchParams.get('utm_campaign');
    } catch {
      // Ignore malformed landing_site URLs
    }
  }

  let rawSource: string | null = utmSource;
  if (!rawSource && payload.referring_site) {
    const ref = payload.referring_site.toLowerCase();
    if (ref.includes('instagram.com')) rawSource = 'instagram';
    else if (ref.includes('tiktok.com')) rawSource = 'tiktok';
    else if (ref.includes('facebook.com')) rawSource = 'facebook';
    else if (ref.includes('google.')) rawSource = 'google_search';
    else if (ref.includes('vegaflair.com')) rawSource = 'direct_website';
  }

  // Truthful attribution: unknown stays unknown (never invent Instagram!)
  const source = rawSource ? normalizeAcquisitionSource(rawSource) : 'unknown';
  return {
    source,
    campaignId: utmCampaign,
    utmSource,
    utmMedium,
    utmCampaign,
    explicitClientCode,
  };
}

/**
 * Cautious customer matching for Shopify orders:
 * - Matches by explicit VGF-C code, verified Shopify external identity, exact unique email,
 *   or exact phone WITH compatible name (similarity >= 0.70).
 * - Never merges or attaches solely on similar name.
 * - Flags uncertain/ambiguous/new cases as unresolved_client_flag = 1 for owner review.
 */
async function matchShopifyCustomerCautiously(
  env: Env,
  payload: ShopifyOrderWebhookPayload,
  explicitClientCode: string | null
): Promise<{
  client: ClientRow | null;
  ambiguous: boolean;
  reason: string;
}> {
  if (explicitClientCode) {
    const byCode = await env.DB
      .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
      .bind(explicitClientCode.toUpperCase())
      .first<ClientRow>();
    if (byCode) return { client: byCode, ambiguous: false, reason: 'Matched by explicit VEGAFLAIR Client ID' };
  }

  const cust = payload.customer;
  if (!cust) {
    return { client: null, ambiguous: true, reason: 'Shopify order contained no customer block' };
  }

  const shopifyCustId = cust.id ? String(cust.id) : null;
  if (shopifyCustId) {
    const ident = await env.DB
      .prepare(`SELECT client_id FROM client_identities WHERE provider = 'shopify' AND external_id = ?`)
      .bind(shopifyCustId)
      .first<{ client_id: string }>();
    if (ident) {
      const c = await env.DB.prepare(`SELECT * FROM clients WHERE id = ?`).bind(ident.client_id).first<ClientRow>();
      if (c) return { client: c, ambiguous: false, reason: 'Matched by verified Shopify customer identity' };
    }
  }

  const fullName = [cust.first_name ?? '', cust.last_name ?? ''].join(' ').trim();
  const email = cust.email?.trim().toLowerCase() ?? null;
  const phoneNorm = cust.phone ? normalizeNigerianPhone(cust.phone) : { valid: false, e164: null };

  // Check exact unique email match
  if (email) {
    const emailMatches = await env.DB
      .prepare(
        `SELECT DISTINCT c.*
         FROM clients c
         LEFT JOIN client_contacts cc ON cc.client_id = c.id AND cc.contact_type = 'email'
         WHERE LOWER(c.email) = ? OR LOWER(cc.contact_value) = ?`
      )
      .bind(email, email)
      .all<ClientRow>();

    if (emailMatches.results.length === 1) {
      const candidate = emailMatches.results[0]!;
      // If both names are present and drastically different, flag as ambiguous rather than attaching blindly!
      if (fullName && nameSimilarity(fullName, candidate.full_name) < 0.45) {
        return {
          client: null,
          ambiguous: true,
          reason: `Email matched ${candidate.client_code}, but Shopify customer name "${fullName}" differs significantly from "${candidate.full_name}"`,
        };
      }
      return { client: candidate, ambiguous: false, reason: 'Matched by unique email address' };
    }
    if (emailMatches.results.length > 1) {
      return { client: null, ambiguous: true, reason: 'Multiple VEGAFLAIR clients share this email address' };
    }
  }

  // Check exact normalized phone match + compatible name
  if (phoneNorm.valid && phoneNorm.e164) {
    const phoneMatches = await env.DB
      .prepare(
        `SELECT DISTINCT c.*
         FROM clients c
         LEFT JOIN client_contacts cc ON cc.client_id = c.id AND cc.contact_type IN ('whatsapp', 'phone')
         WHERE c.whatsapp_phone_e164 = ? OR cc.contact_value = ?`
      )
      .bind(phoneNorm.e164, phoneNorm.e164)
      .all<ClientRow>();

    if (phoneMatches.results.length === 1) {
      const candidate = phoneMatches.results[0]!;
      if (!fullName || nameSimilarity(fullName, candidate.full_name) >= 0.7) {
        return { client: candidate, ambiguous: false, reason: 'Matched by normalized phone and compatible name' };
      }
      return {
        client: null,
        ambiguous: true,
        reason: `Phone ${phoneNorm.e164} matched ${candidate.client_code}, but name "${fullName}" does not reliably match "${candidate.full_name}"`,
      };
    }
    if (phoneMatches.results.length > 1) {
      // Shared phone number — only attach if one candidate has strong name match (>= 0.85) and no others do
      const strong = phoneMatches.results.filter((c) => fullName && nameSimilarity(fullName, c.full_name) >= 0.85);
      if (strong.length === 1) {
        return { client: strong[0]!, ambiguous: false, reason: 'Matched among shared-phone profiles by exact name' };
      }
      return {
        client: null,
        ambiguous: true,
        reason: `Shared phone ${phoneNorm.e164} matches multiple clients; owner review required`,
      };
    }
  }

  return {
    client: null,
    ambiguous: true,
    reason: `No reliable VEGAFLAIR match for Shopify customer "${fullName || email || 'unknown'}"; queued for owner review`,
  };
}

/**
 * WORKFLOW B: Independent Shopify Order Webhook Pipeline.
 * Validates X-Shopify-Hmac-Sha256, deduplicates deliveries, creates or updates VEGAFLAIR Order ID
 * while preserving native Shopify order ID/number and excluding all payment fields.
 */
export async function receiveShopifyWebhook(
  env: Env,
  params: {
    topic: 'orders/create' | 'orders/updated';
    rawBody: string;
    hmacHeader: string | null;
    webhookIdHeader: string | null;
  }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = resolveWebhookSecret(env, 'shopify');
  if (!secret) {
    return {
      status: 503,
      body: { error: 'SHOPIFY_WEBHOOK_SECRET is not configured for non-simulated mode', code: 'WEBHOOK_SECRET_MISSING' },
    };
  }

  // 1. Bounded size
  const byteLen = new TextEncoder().encode(params.rawBody).byteLength;
  if (byteLen > MAX_SHOPIFY_WEBHOOK_BYTES) {
    return { status: 413, body: { error: 'Shopify webhook payload exceeds bounded limit', code: 'PAYLOAD_TOO_LARGE' } };
  }

  // 2. Authentic HMAC validation
  const validHmac = await verifyShopifyHmac(params.rawBody, params.hmacHeader, secret);
  if (!validHmac) {
    return { status: 401, body: { error: 'Invalid or missing X-Shopify-Hmac-Sha256 header', code: 'INVALID_HMAC' } };
  }

  // 3. Parse payload
  let payload: ShopifyOrderWebhookPayload;
  try {
    payload = JSON.parse(params.rawBody) as ShopifyOrderWebhookPayload;
    if (!payload || typeof payload !== 'object' || payload.id === undefined || payload.id === null) {
      return { status: 400, body: { error: 'Malformed Shopify order payload: missing order id', code: 'MALFORMED_PAYLOAD' } };
    }
  } catch {
    return { status: 400, body: { error: 'Malformed JSON in Shopify webhook payload', code: 'MALFORMED_JSON' } };
  }

  const shopifyOrderId = String(payload.id);
  const shopifyOrderNumber = payload.name ?? (payload.order_number ? `#${payload.order_number}` : `#${shopifyOrderId}`);
  const payloadSha = await sha256Hex(params.rawBody);
  const deliveryKey = params.webhookIdHeader
    ? `wh:${params.webhookIdHeader.trim()}`
    : `${params.topic}:${payloadSha}`;

  // 4. Delivery deduplication
  const existingDelivery = await env.DB
    .prepare(`SELECT id, processing_state FROM shopify_webhook_inbox WHERE delivery_key = ?`)
    .bind(deliveryKey)
    .first<{ id: string; processing_state: string }>();

  if (existingDelivery) {
    const existingOrder = await env.DB
      .prepare(`SELECT * FROM orders WHERE shopify_order_id = ?`)
      .bind(shopifyOrderId)
      .first<OrderRow>();
    return {
      status: 200,
      body: {
        accepted: true,
        duplicateDelivery: true,
        order: existingOrder,
      },
    };
  }

  const ts = nowIso();
  const inboxId = newUuid();
  await env.DB
    .prepare(
      `INSERT INTO shopify_webhook_inbox (
         id, delivery_key, payload_sha256, topic, shopify_order_id,
         hmac_verified, raw_payload, processing_state, retry_count, received_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, 'received', 0, ?)`
    )
    .bind(inboxId, deliveryKey, payloadSha, params.topic, shopifyOrderId, params.rawBody, ts)
    .run();

  // Extract permitted non-payment garment fields
  const items = payload.line_items ?? [];
  const primaryItem = items[0];
  const garmentCategory = primaryItem?.product_type || primaryItem?.title || 'Storefront Ready-to-Wear';
  const garmentDescription =
    items
      .map((i) => `${i.quantity ?? 1}x ${i.title ?? 'Garment'}${i.variant_title ? ` (${i.variant_title})` : ''}`)
      .join('; ') || 'Shopify Storefront Order';

  const variantParts = (primaryItem?.variant_title ?? '').split('/').map((s) => s.trim());
  const color = variantParts[0] || null;
  const attr = extractShopifyAttribution(payload);

  // 5. Check if order already exists for this shopify_order_id (prevents duplicate Order ID on replay OR supports orders/updated!)
  const existingOrder = await env.DB
    .prepare(`SELECT * FROM orders WHERE shopify_order_id = ?`)
    .bind(shopifyOrderId)
    .first<OrderRow>();

  if (existingOrder) {
    const nextStage = mapShopifyStatusToStage(payload, existingOrder.production_status);
    await env.DB
      .prepare(
        `UPDATE orders
         SET shopify_order_number = ?, garment_category = ?, garment_description = ?,
             color = COALESCE(?, color), production_status = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(shopifyOrderNumber, garmentCategory, garmentDescription, color, nextStage, ts, existingOrder.id)
      .run();

    await env.DB
      .prepare(`UPDATE shopify_webhook_inbox SET processing_state = 'processed', processed_at = ? WHERE id = ?`)
      .bind(ts, inboxId)
      .run();

    await syncOrderToSheets(env, existingOrder.id);

    const updatedOrder = await env.DB
      .prepare(`SELECT * FROM orders WHERE id = ?`)
      .bind(existingOrder.id)
      .first<OrderRow>();

    return {
      status: 200,
      body: {
        accepted: true,
        action: params.topic === 'orders/updated' ? 'updated' : 'reused_existing',
        order: updatedOrder,
      },
    };
  }

  // 6. Cautious customer matching
  const match = await matchShopifyCustomerCautiously(env, payload, attr.explicitClientCode);
  const orderId = newUuid();
  const orderCode = await generateOrderCode(env.DB);
  const stage = mapShopifyStatusToStage(payload);

  const unresolvedPayload = match.client
    ? null
    : JSON.stringify({
        reason: match.reason,
        shopifyCustomerId: payload.customer?.id ? String(payload.customer.id) : null,
        customerName: [payload.customer?.first_name ?? '', payload.customer?.last_name ?? ''].join(' ').trim() || null,
        email: payload.customer?.email ?? null,
        phone: payload.customer?.phone ?? null,
      });

  const firstSource = match.client?.first_acquisition_source && match.client.first_acquisition_source !== 'unknown'
    ? match.client.first_acquisition_source
    : attr.source;

  await env.DB
    .prepare(
      `INSERT INTO orders (
         id, order_code, client_id, order_channel, consultation_id,
         shopify_order_id, shopify_order_number,
         garment_category, garment_description, color,
         order_date, production_status,
         unresolved_client_flag, unresolved_client_payload_json,
         first_acquisition_source, last_acquisition_source, campaign_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'shopify', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      orderCode,
      match.client?.id ?? null,
      shopifyOrderId,
      shopifyOrderNumber,
      garmentCategory,
      garmentDescription,
      color,
      payload.created_at ?? ts,
      stage,
      match.client ? 0 : 1,
      unresolvedPayload,
      firstSource,
      attr.source,
      attr.campaignId,
      ts,
      ts
    )
    .run();

  // Persist verified Shopify external identity link when matched cleanly
  if (match.client && payload.customer?.id) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO client_identities (id, client_id, provider, external_id, created_at)
         VALUES (?, ?, 'shopify', ?, ?)`
      )
      .bind(newUuid(), match.client.id, String(payload.customer.id), ts)
      .run();

    const orderCnt = await env.DB
      .prepare(`SELECT COUNT(*) as cnt FROM orders WHERE client_id = ? AND production_status != 'cancelled'`)
      .bind(match.client.id)
      .first<{ cnt: number }>();

    if ((orderCnt?.cnt ?? 0) > 1) {
      await env.DB
        .prepare(`UPDATE clients SET relationship_status = 'returning_client', updated_at = ? WHERE id = ?`)
        .bind(ts, match.client.id)
        .run();
      await recordAttributionEvent(env.DB, {
        eventType: 'returning_customer_order',
        clientId: match.client.id,
        orderId,
        acquisitionSource: firstSource,
        orderChannel: 'shopify',
      });
    }
  }

  await recordAttributionEvent(env.DB, {
    eventType: 'shopify_order_received',
    clientId: match.client?.id ?? null,
    orderId,
    acquisitionSource: firstSource,
    campaignId: attr.campaignId,
    utmSource: attr.utmSource,
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    orderChannel: 'shopify',
    metadata: { shopifyOrderId, shopifyOrderNumber, unresolvedClient: !match.client },
  });

  await recordAuditLog(env.DB, {
    actorType: 'shopify_webhook',
    actorId: shopifyOrderId,
    action: 'shopify_order_ingested',
    entityType: 'order',
    entityId: orderId,
    details: { orderCode, shopifyOrderNumber, matchReason: match.reason, unresolved: !match.client },
  });

  await env.DB
    .prepare(`UPDATE shopify_webhook_inbox SET processing_state = 'processed', processed_at = ? WHERE id = ?`)
    .bind(ts, inboxId)
    .run();

  await syncOrderToSheets(env, orderId);

  const createdOrder = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(orderId).first<OrderRow>();
  return {
    status: 200,
    body: {
      accepted: true,
      action: 'created',
      matchReason: match.reason,
      unresolvedClient: !match.client,
      order: createdOrder,
    },
  };
}
