import type { AuthSession, ClientRow, Env, OrderRow, OrderStage } from './types.js';
import { resolveDocumentStore } from './adapters/storage.js';
import { getConversionOverview, recordAttributionEvent } from './services/attribution.js';
import {
  createEncryptedBackupSnapshot,
  listBackupManifests,
  restoreSheetsProjectionFromBackup,
  verifyBackupIntegrity,
} from './services/backup.js';
import {
  createQrUploadSession,
  ingestUploadedDocument,
  resolveMobileUploadOrigin,
  reviewUploadedDocument,
  revokeQrUploadSession,
  validateUploadSessionToken,
} from './services/documents.js';
import {
  authenticateOwner,
  createSession,
  importExistingClient,
  initiateClientClaimOrSignIn,
  registerCustomer,
  requestNumberChangeOrRecovery,
  resolveSession,
  revokeSession,
  toCustomerSafeClient,
  verifyClaimAndCreateSession,
} from './services/identity.js';
import {
  createDirectAtelierOrder,
  createOrUpdateLeadForOwner,
  createOwnerAppointment,
  getOwnerClientProfile,
  recordOwnerFitting,
  resolveClientReviewForOwner,
  searchClientsForOwner,
  updateOrderForOwner,
  upsertClientPreferences,
} from './services/owner.js';
import {
  computeDashboardSummary,
  getAllNineSheetSections,
  processSyncOutbox,
  setSheetsFailureSimulation,
  syncDashboardSection,
} from './services/sheets.js';
import { receiveShopifyWebhook } from './services/shopify.js';
import {
  confirmAppointment,
  confirmWhatsAppOrderBusinessAcceptance,
  initiateWhatsAppAction,
  receiveWhatsAppWebhookPost,
  retryFailedWhatsAppEvents,
  verifyWhatsAppWebhookGet,
} from './services/whatsapp.js';
import { hmacSha256Base64, hmacSha256Hex } from './utils/crypto.js';
import {
  checkRateLimit,
  errorResponse,
  extractAuthToken,
  getClientIpKey,
  jsonResponse,
  readBoundedText,
  readJsonBody,
} from './utils/http.js';
import { newUuid } from './utils/ids.js';
import { isSimulatedLocalMode, PUBLISHED_DEMO_OWNER_PASSCODE, resolveWebhookSecret } from './utils/security.js';

function sessionCookieHeader(token: string, cookieName: string, clear = false): string {
  if (clear) {
    return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }
  return `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`;
}

async function requireCustomer(request: Request, env: Env): Promise<{ session: AuthSession; client: ClientRow } | Response> {
  const token = extractAuthToken(request, 'vgf_customer_session');
  const session = await resolveSession(env.DB, token);
  if (!session || session.actor_type !== 'customer' || !session.client_id) {
    return errorResponse('Customer verification required. Please sign in with your Client ID and WhatsApp number.', 401, 'UNAUTHORIZED');
  }
  const client = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(session.client_id)
    .first<ClientRow>();
  if (!client) {
    return errorResponse('Client record not found.', 404, 'NOT_FOUND');
  }
  return { session, client };
}

async function requireOwner(request: Request, env: Env): Promise<AuthSession | Response> {
  const token = extractAuthToken(request, 'vgf_owner_session');
  const session = await resolveSession(env.DB, token);
  if (!session || session.actor_type !== 'owner') {
    return errorResponse('VEGAFLAIR owner authorization required.', 401, 'OWNER_UNAUTHORIZED');
  }
  return session;
}

function toCustomerSafeOrder(o: OrderRow & { next_fitting_date?: string | null; fitting_status?: string | null }) {
  // Strictly excludes internal_notes, unresolved_client_payload_json, and any payment info
  return {
    orderCode: o.order_code,
    orderChannel: o.order_channel,
    shopifyOrderNumber: o.shopify_order_number,
    garmentCategory: o.garment_category,
    garmentDescription: o.garment_description,
    fabric: o.fabric,
    color: o.color,
    occasion: o.occasion,
    orderDate: o.order_date,
    expectedDate: o.expected_date,
    productionStatus: o.production_status,
    fittingStatus: o.fitting_status ?? null,
    nextFittingDate: o.next_fitting_date ?? null,
    updatedAt: o.updated_at,
  };
}

export async function handleWorkerRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  // Health & system status (truthfully separates running local services from simulated external adapters)
  if (method === 'GET' && pathname === '/api/health') {
    const isSim = isSimulatedLocalMode(env);
    const mobileOrigin = resolveMobileUploadOrigin(env, request);
    const ocrMode = env.OCR_ADAPTER
      ? env.OCR_ADAPTER.mode
      : env.OCR_SERVICE_URL
        ? 'remote_ocr_service'
        : 'unavailable';

    return jsonResponse({
      status: 'ok',
      brand: env.BRAND_NAME ?? 'VEGAFLAIR',
      environment: env.ENVIRONMENT ?? 'unknown',
      simulationMode: isSim,
      mobileUploadOrigin: mobileOrigin.ok ? mobileOrigin.origin : null,
      mobileUploadOriginSource: mobileOrigin.ok ? mobileOrigin.source : 'loopback_blocked',
      runningServices: {
        d1SqliteDatabase: 'running_local',
        webhookSignatureVerification: 'running_local',
        documentPhotoOcr: ocrMode === 'unavailable' ? 'unavailable_in_this_runtime' : `running_${ocrMode}`,
        qrUploadSessions: mobileOrigin.ok ? 'running_non_loopback' : 'requires_non_loopback_origin',
        encryptedColdBackupEngine: 'running_local_aes_256_gcm',
      },
      simulatedAdapters: {
        metaWhatsAppCloudApi: 'simulated_not_connected_to_live_meta',
        shopifyStorefrontWebhooks: 'simulated_not_connected_to_live_shopify',
        googleSheetsApi:
          env.GOOGLE_SHEETS_MODE === 'google_sheets_api'
            ? 'contract_only_not_connected_to_live_google_sheets'
            : 'simulated_local_d1_projection',
        cloudflareR2Bucket: env.BACKUPS_BUCKET
          ? 'bound_r2_bucket'
          : 'simulated_local_filesystem_r2_adapter',
      },
      integrations: {
        d1Database: 'local_and_functional',
        whatsappCloudApi: 'simulated_with_fixture_data',
        shopifyWebhooks: 'simulated_with_fixture_data',
        googleSheets:
          env.GOOGLE_SHEETS_MODE === 'google_sheets_api'
            ? 'implemented_awaiting_credentials'
            : 'simulated_with_fixture_data',
        cloudflareR2Backups: env.BACKUPS_BUCKET
          ? 'local_and_functional'
          : 'simulated_with_fixture_data',
        documentExtraction: ocrMode === 'unavailable' ? 'manual_review_only' : `local_ocr_${ocrMode}`,
        qrUploadSessions: mobileOrigin.ok ? 'local_and_functional' : 'requires_non_loopback_origin',
      },
    });
  }

  // =========================================================================
  // 1. OFFICIAL META WHATSAPP WEBHOOKS (GET verification + POST HMAC-SHA256)
  // =========================================================================
  if (pathname === '/webhooks/whatsapp') {
    if (method === 'GET') {
      return verifyWhatsAppWebhookGet(url, env);
    }
    if (method === 'POST') {
      const bodyRes = await readBoundedText(request, 256 * 1024);
      if (!bodyRes.ok) {
        return errorResponse(bodyRes.error, bodyRes.status, 'PAYLOAD_TOO_LARGE');
      }
      const sig = request.headers.get('x-hub-signature-256');
      const result = await receiveWhatsAppWebhookPost(env, bodyRes.text, sig);
      return jsonResponse(result.body, result.status);
    }
  }

  // =========================================================================
  // 2. OFFICIAL SHOPIFY ORDER WEBHOOKS (WORKFLOW B — INDEPENDENT PIPELINE)
  // =========================================================================
  if (method === 'POST' && (pathname === '/webhooks/shopify/orders-create' || pathname === '/webhooks/shopify/orders-update')) {
    const bodyRes = await readBoundedText(request, 256 * 1024);
    if (!bodyRes.ok) {
      return errorResponse(bodyRes.error, bodyRes.status, 'PAYLOAD_TOO_LARGE');
    }
    const topic = pathname.endsWith('orders-update') ? 'orders/updated' : 'orders/create';
    const result = await receiveShopifyWebhook(env, {
      topic,
      rawBody: bodyRes.text,
      hmacHeader: request.headers.get('x-shopify-hmac-sha256'),
      webhookIdHeader: request.headers.get('x-shopify-webhook-id'),
    });
    return jsonResponse(result.body, result.status);
  }

  // =========================================================================
  // 3. CUSTOMER REGISTRATION, CLAIMING, VERIFICATION & SESSION AUTH
  // =========================================================================
  if (method === 'POST' && pathname === '/api/attribution/visit') {
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    await recordAttributionEvent(env.DB, {
      eventType: 'website_visit',
      acquisitionSource: parsed.data.acquisitionSource ?? parsed.data.utmSource,
      campaignId: parsed.data.campaignId ?? parsed.data.utmCampaign,
      utmSource: parsed.data.utmSource,
      utmMedium: parsed.data.utmMedium,
      utmCampaign: parsed.data.utmCampaign,
    });
    return jsonResponse({ ok: true });
  }

  if (method === 'POST' && pathname === '/api/auth/register') {
    const rl = await checkRateLimit(env.DB, `reg:${getClientIpKey(request)}`, 30, 10 * 60 * 1000);
    if (!rl.allowed) return errorResponse('Too many registration attempts. Please try again shortly.', 429, 'RATE_LIMITED');

    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const res = await registerCustomer(env, {
      fullName: String(parsed.data.fullName ?? ''),
      whatsappPhone: String(parsed.data.whatsappPhone ?? ''),
      email: parsed.data.email ? String(parsed.data.email) : null,
      location: parsed.data.location ? String(parsed.data.location) : null,
      clothingInterest: parsed.data.clothingInterest ? String(parsed.data.clothingInterest) : null,
      occasion: parsed.data.occasion ? String(parsed.data.occasion) : null,
      eventDate: parsed.data.eventDate ? String(parsed.data.eventDate) : null,
      contactPermission: parsed.data.contactPermission !== false,
      privacyAccepted: parsed.data.privacyAccepted === true,
      acquisitionSource: parsed.data.acquisitionSource ? String(parsed.data.acquisitionSource) : null,
      campaignId: parsed.data.campaignId ? String(parsed.data.campaignId) : null,
      utmSource: parsed.data.utmSource ? String(parsed.data.utmSource) : null,
      utmMedium: parsed.data.utmMedium ? String(parsed.data.utmMedium) : null,
      utmCampaign: parsed.data.utmCampaign ? String(parsed.data.utmCampaign) : null,
    });

    if (!res.ok) return errorResponse(res.error, res.status);
    const headers: Record<string, string> = {};
    if (res.outcome === 'created' && res.sessionToken) {
      headers['set-cookie'] = sessionCookieHeader(res.sessionToken, 'vgf_customer_session');
    }
    return jsonResponse(res, res.outcome === 'created' ? 201 : 200, headers);
  }

  if (method === 'POST' && pathname === '/api/auth/request-verification') {
    const rl = await checkRateLimit(env.DB, `claim:${getClientIpKey(request)}`, 40, 10 * 60 * 1000);
    if (!rl.allowed) return errorResponse('Too many verification requests. Please wait a few minutes.', 429, 'RATE_LIMITED');

    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const res = await initiateClientClaimOrSignIn(env, {
      clientCode: String(parsed.data.clientCode ?? ''),
      whatsappPhone: String(parsed.data.whatsappPhone ?? ''),
      purpose: parsed.data.purpose === 'claim' ? 'claim' : 'signin',
    });
    if (!res.ok) return errorResponse(res.error, res.status, res.code);
    return jsonResponse(res, 200);
  }

  if (method === 'POST' && pathname === '/api/auth/verify') {
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const res = await verifyClaimAndCreateSession(env, {
      claimId: String(parsed.data.claimId ?? ''),
      verificationCode: String(parsed.data.verificationCode ?? ''),
    });
    if (!res.ok) return errorResponse(res.error, res.status, res.code);
    return jsonResponse(res, 200, {
      'set-cookie': sessionCookieHeader(res.sessionToken, 'vgf_customer_session'),
    });
  }

  if (method === 'POST' && pathname === '/api/auth/recovery') {
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await requestNumberChangeOrRecovery(env, {
      clientCode: String(parsed.data.clientCode ?? ''),
      newWhatsappPhone: String(parsed.data.newWhatsappPhone ?? ''),
      fullName: String(parsed.data.fullName ?? ''),
      reason: parsed.data.reason ? String(parsed.data.reason) : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, 200);
  }

  if (method === 'POST' && pathname === '/api/auth/signout') {
    const token = extractAuthToken(request, 'vgf_customer_session');
    await revokeSession(env.DB, token);
    return jsonResponse(
      { ok: true, message: 'Signed out cleanly.' },
      200,
      { 'set-cookie': sessionCookieHeader('', 'vgf_customer_session', true) }
    );
  }

  // =========================================================================
  // 4. CUSTOMER DASHBOARD, ORDER SEARCH & WHATSAPP ACTIONS (AUTHENTICATED)
  // =========================================================================
  if (method === 'GET' && pathname === '/api/customer/me') {
    const auth = await requireCustomer(request, env);
    if (auth instanceof Response) return auth;

    const ordersRes = await env.DB
      .prepare(
        `SELECT o.*,
                (SELECT f.fitting_date FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as next_fitting_date,
                (SELECT f.fitting_status FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as fitting_status
         FROM orders o
         WHERE o.client_id = ?
         ORDER BY o.created_at DESC`
      )
      .bind(auth.client.id)
      .all<OrderRow & { next_fitting_date: string | null; fitting_status: string | null }>();

    const convs = await env.DB
      .prepare(`SELECT id, interaction_ref, workflow_type, state, draft_order_json, order_id, updated_at FROM whatsapp_conversations WHERE client_id = ? ORDER BY updated_at DESC LIMIT 10`)
      .bind(auth.client.id)
      .all();

    const appts = await env.DB
      .prepare(`SELECT appointment_code, appointment_type, requested_date, confirmed_date, appointment_status FROM appointments WHERE client_id = ? ORDER BY requested_date DESC LIMIT 10`)
      .bind(auth.client.id)
      .all();

    const safeOrders = ordersRes.results.map(toCustomerSafeOrder);
    const activeOrderCount = safeOrders.filter((o) => o.productionStatus !== 'cancelled').length;

    return jsonResponse({
      client: toCustomerSafeClient(auth.client),
      orderCount: activeOrderCount,
      orders: safeOrders,
      conversations: convs.results,
      appointments: appts.results,
      shopifyStorefrontUrl: `${env.SHOPIFY_STOREFRONT_URL ?? 'https://shop.vegaflair.com'}?vgf_client=${encodeURIComponent(auth.client.client_code)}&utm_source=${encodeURIComponent(auth.client.first_acquisition_source || 'direct_website')}`,
      // Explicitly omit private measurements and owner internal notes
    });
  }

  if (method === 'GET' && pathname === '/api/customer/orders') {
    const auth = await requireCustomer(request, env);
    if (auth instanceof Response) return auth;

    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const ordersRes = await env.DB
      .prepare(
        `SELECT o.*,
                (SELECT f.fitting_date FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as next_fitting_date,
                (SELECT f.fitting_status FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as fitting_status
         FROM orders o
         WHERE o.client_id = ?
         ORDER BY o.created_at DESC`
      )
      .bind(auth.client.id)
      .all<OrderRow & { next_fitting_date: string | null; fitting_status: string | null }>();

    const filtered = ordersRes.results
      .filter((o) => {
        if (!q) return true;
        return (
          o.order_code.toLowerCase().includes(q) ||
          o.garment_category.toLowerCase().includes(q) ||
          (o.garment_description ?? '').toLowerCase().includes(q) ||
          o.production_status.toLowerCase().includes(q) ||
          (o.shopify_order_number ?? '').toLowerCase().includes(q)
        );
      })
      .map(toCustomerSafeOrder);

    return jsonResponse({
      orderCount: ordersRes.results.filter((o) => o.production_status !== 'cancelled').length,
      orders: filtered,
    });
  }

  if (method === 'GET' && pathname.startsWith('/api/customer/orders/')) {
    const auth = await requireCustomer(request, env);
    if (auth instanceof Response) return auth;
    const orderCode = decodeURIComponent(pathname.slice('/api/customer/orders/'.length)).trim();

    // Server-side strict ownership check (NEVER trust browser-supplied ID alone!)
    const order = await env.DB
      .prepare(
        `SELECT o.*,
                (SELECT f.fitting_date FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as next_fitting_date,
                (SELECT f.fitting_status FROM fittings f WHERE f.related_order_id = o.id ORDER BY f.fitting_date DESC LIMIT 1) as fitting_status
         FROM orders o
         WHERE UPPER(o.order_code) = UPPER(?) AND o.client_id = ?`
      )
      .bind(orderCode, auth.client.id)
      .first<OrderRow & { next_fitting_date: string | null; fitting_status: string | null }>();

    if (!order) {
      return errorResponse('Order not found in your account.', 404, 'ORDER_NOT_FOUND');
    }
    return jsonResponse({ order: toCustomerSafeOrder(order) });
  }

  if (method === 'POST' && pathname === '/api/whatsapp/initiate') {
    const token = extractAuthToken(request, 'vgf_customer_session');
    const session = await resolveSession(env.DB, token);
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const workflowType =
      parsed.data.workflowType === 'appointment_fitting' ? 'appointment_fitting' : 'enquiry_consultation';

    const res = await initiateWhatsAppAction(env, {
      clientId: session?.actor_type === 'customer' ? session.client_id : null,
      workflowType,
      acquisitionSource: parsed.data.acquisitionSource ? String(parsed.data.acquisitionSource) : null,
      campaignId: parsed.data.campaignId ? String(parsed.data.campaignId) : null,
      prefillTopic: parsed.data.prefillTopic ? String(parsed.data.prefillTopic) : null,
    });
    return jsonResponse(res, 201);
  }

  if (method === 'GET' && pathname.startsWith('/api/whatsapp/conversations/') && pathname.endsWith('/messages')) {
    const convId = pathname.split('/')[4]!;
    const custToken = extractAuthToken(request, 'vgf_customer_session');
    const ownerToken = extractAuthToken(request, 'vgf_owner_session');
    const custSess = await resolveSession(env.DB, custToken);
    const ownerSess = await resolveSession(env.DB, ownerToken);

    const conv = await env.DB
      .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
      .bind(convId)
      .first<{ id: string; client_id: string | null }>();
    if (!conv) return errorResponse('Conversation not found.', 404);

    const isOwner = ownerSess?.actor_type === 'owner';
    const isOwningCustomer = custSess?.actor_type === 'customer' && custSess.client_id && conv.client_id === custSess.client_id;

    if (!isOwner && !isOwningCustomer) {
      return errorResponse('Unauthorized access to conversation.', 403, 'FORBIDDEN');
    }

    const msgs = await env.DB
      .prepare(`SELECT * FROM whatsapp_messages WHERE conversation_id = ? ORDER BY created_at ASC`)
      .bind(convId)
      .all();

    return jsonResponse({ conversation: conv, messages: msgs.results });
  }

  // =========================================================================
  // 5. OWNER AUTHENTICATION & PROTECTED OPERATIONS (3 PRIMARY ACTIONS + CONTEXT)
  // =========================================================================
  if (method === 'POST' && pathname === '/api/owner/auth/signin') {
    const rl = await checkRateLimit(env.DB, `owner:${getClientIpKey(request)}`, 20, 10 * 60 * 1000);
    if (!rl.allowed) return errorResponse('Too many owner sign-in attempts.', 429, 'RATE_LIMITED');

    const parsed = await readJsonBody<{ passcode?: string }>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const res = await authenticateOwner(env, String(parsed.data.passcode ?? ''));
    if (!res.ok) return errorResponse(res.error, res.status, res.code);
    return jsonResponse(res, 200, {
      'set-cookie': sessionCookieHeader(res.sessionToken, 'vgf_owner_session'),
    });
  }

  if (method === 'POST' && pathname === '/api/owner/auth/signout') {
    const token = extractAuthToken(request, 'vgf_owner_session');
    await revokeSession(env.DB, token);
    return jsonResponse(
      { ok: true },
      200,
      { 'set-cookie': sessionCookieHeader('', 'vgf_owner_session', true) }
    );
  }

  if (method === 'GET' && pathname === '/api/owner/me') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;

    const [dashboard, pendingDocs, pendingAcceptances, unresolvedOrders, reviewClients] = await Promise.all([
      computeDashboardSummary(env.DB),
      env.DB.prepare(`SELECT COUNT(*) as cnt FROM documents WHERE parsing_status = 'review_required'`).first<{ cnt: number }>(),
      env.DB.prepare(`SELECT COUNT(*) as cnt FROM whatsapp_conversations WHERE state = 'business_acceptance_pending'`).first<{ cnt: number }>(),
      env.DB.prepare(`SELECT COUNT(*) as cnt FROM orders WHERE unresolved_client_flag = 1`).first<{ cnt: number }>(),
      env.DB.prepare(`SELECT COUNT(*) as cnt FROM clients WHERE account_state = 'review_required'`).first<{ cnt: number }>(),
    ]);

    return jsonResponse({
      owner: { id: owner.actor_id, role: owner.role },
      attentionCounters: {
        documentsAwaitingReview: Number(pendingDocs?.cnt ?? 0),
        whatsappOrdersAwaitingAcceptance: Number(pendingAcceptances?.cnt ?? 0),
        unresolvedShopifyOrders: Number(unresolvedOrders?.cnt ?? 0),
        clientsNeedingReview: Number(reviewClients?.cnt ?? 0),
      },
      dashboard,
    });
  }

  // ACTION 01 — FIND CLIENT
  if (method === 'GET' && pathname === '/api/owner/clients') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const q = url.searchParams.get('q') ?? '';
    const clients = await searchClientsForOwner(env, q);
    return jsonResponse({ clients });
  }

  if (method === 'POST' && pathname === '/api/owner/clients/import') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await importExistingClient(env, {
      clientCode: parsed.data.clientCode ? String(parsed.data.clientCode) : undefined,
      fullName: String(parsed.data.fullName ?? ''),
      whatsappPhone: parsed.data.whatsappPhone ? String(parsed.data.whatsappPhone) : null,
      email: parsed.data.email ? String(parsed.data.email) : null,
      location: parsed.data.location ? String(parsed.data.location) : null,
      importSource: parsed.data.importSource ? String(parsed.data.importSource) : 'owner_import',
      acquisitionSource: parsed.data.acquisitionSource ? String(parsed.data.acquisitionSource) : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, res.deduplicated ? 200 : 201);
  }

  if (pathname.startsWith('/api/owner/clients/') && method === 'GET') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = decodeURIComponent(pathname.slice('/api/owner/clients/'.length));
    const profile = await getOwnerClientProfile(env, clientId);
    if (!profile) return errorResponse('Client not found.', 404);
    return jsonResponse(profile);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/preferences$/) && method === 'PUT') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await upsertClientPreferences(env, { clientId, ownerId: owner.actor_id, ...parsed.data });
    return jsonResponse(res);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/orders$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await createDirectAtelierOrder(env, {
      clientId,
      ownerId: owner.actor_id,
      garmentCategory: parsed.data.garmentCategory ?? 'Bespoke Couture',
      garmentDescription: parsed.data.garmentDescription,
      fabric: parsed.data.fabric,
      color: parsed.data.color,
      occasion: parsed.data.occasion,
      expectedDate: parsed.data.expectedDate,
      internalNotes: parsed.data.internalNotes,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, 201);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/leads$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await createOrUpdateLeadForOwner(env, { clientId, ownerId: owner.actor_id, ...parsed.data });
    return jsonResponse(res, 201);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/fittings$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await recordOwnerFitting(env, {
      clientId,
      ownerId: owner.actor_id,
      relatedOrderId: parsed.data.relatedOrderId ?? '',
      fittingDate: parsed.data.fittingDate ?? new Date().toISOString().slice(0, 10),
      fittingStatus: (parsed.data.fittingStatus as 'scheduled') ?? 'scheduled',
      alterationNotes: parsed.data.alterationNotes,
      outcome: parsed.data.outcome,
      approvalStatus: parsed.data.approvalStatus as 'pending' | 'approved' | 'needs_alteration' | undefined,
      followUpDate: parsed.data.followUpDate,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, 201);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/appointments$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await createOwnerAppointment(env, {
      clientId,
      ownerId: owner.actor_id,
      appointmentType: (parsed.data.appointmentType as 'consultation' | 'fitting' | 'pickup') ?? 'consultation',
      requestedDate: parsed.data.requestedDate ?? new Date().toISOString().slice(0, 10),
      confirmedDate: parsed.data.confirmedDate,
      relatedOrderId: parsed.data.relatedOrderId || null,
      ownerNotes: parsed.data.ownerNotes,
    });
    return jsonResponse(res, 201);
  }

  if (pathname.match(/^\/api\/owner\/clients\/[^/]+\/resolve-review$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const clientId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    const res = await resolveClientReviewForOwner(env, {
      clientId,
      ownerId: owner.actor_id,
      newWhatsappPhone: parsed.data.newWhatsappPhone ? String(parsed.data.newWhatsappPhone) : undefined,
      activateAccount: parsed.data.activateAccount === true,
      resolutionNotes: parsed.data.resolutionNotes ? String(parsed.data.resolutionNotes) : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res);
  }

  // ACTION 02 — UPDATE ORDER & ACCEPT WHATSAPP CONSULTATIONS & CONFIRM APPOINTMENTS
  if (method === 'GET' && pathname === '/api/owner/orders') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const channel = url.searchParams.get('channel') ?? '';

    const ordersRes = await env.DB
      .prepare(
        `SELECT o.*, c.client_code, c.full_name as client_name
         FROM orders o
         LEFT JOIN clients c ON c.id = o.client_id
         ORDER BY o.updated_at DESC
         LIMIT 60`
      )
      .all<Record<string, unknown>>();

    const pendingWa = await env.DB
      .prepare(
        `SELECT wc.*, c.client_code, c.full_name as client_name
         FROM whatsapp_conversations wc
         LEFT JOIN clients c ON c.id = wc.client_id
         WHERE wc.state IN ('business_acceptance_pending', 'order_details_pending', 'customer_confirmed', 'escalated_to_owner')
         ORDER BY wc.updated_at DESC`
      )
      .all();

    const filtered = ordersRes.results.filter((o) => {
      if (channel && o.order_channel !== channel) return false;
      if (!q) return true;
      return (
        String(o.order_code ?? '').toLowerCase().includes(q) ||
        String(o.shopify_order_number ?? '').toLowerCase().includes(q) ||
        String(o.client_name ?? '').toLowerCase().includes(q) ||
        String(o.client_code ?? '').toLowerCase().includes(q) ||
        String(o.garment_category ?? '').toLowerCase().includes(q)
      );
    });

    return jsonResponse({ orders: filtered, pendingWhatsAppAcceptances: pendingWa.results });
  }

  if (pathname.match(/^\/api\/owner\/orders\/[^/]+$/) && method === 'PATCH') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const orderId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const res = await updateOrderForOwner(env, {
      orderId,
      ownerId: owner.actor_id,
      productionStatus: parsed.data.productionStatus ? (String(parsed.data.productionStatus) as OrderStage) : undefined,
      expectedDate: parsed.data.expectedDate !== undefined ? (parsed.data.expectedDate ? String(parsed.data.expectedDate) : null) : undefined,
      internalNotes: parsed.data.internalNotes !== undefined ? (parsed.data.internalNotes ? String(parsed.data.internalNotes) : null) : undefined,
      resolveClientId: parsed.data.resolveClientId ? String(parsed.data.resolveClientId) : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res);
  }

  if (pathname.match(/^\/api\/owner\/whatsapp\/[^/]+\/accept-order$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const convId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    const overrides = parsed.ok ? parsed.data : {};

    const res = await confirmWhatsAppOrderBusinessAcceptance(env, {
      conversationId: convId,
      ownerId: owner.actor_id,
      overrides: overrides as Record<string, never>,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, res.alreadyCreated ? 200 : 201);
  }

  if (pathname.match(/^\/api\/owner\/appointments\/[^/]+\/confirm$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const apptId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, string>>(request);
    const data = parsed.ok ? parsed.data : {};

    const res = await confirmAppointment(env, {
      appointmentId: apptId,
      ownerId: owner.actor_id,
      confirmedDate: data.confirmedDate,
      relatedOrderId: data.relatedOrderId,
      ownerNotes: data.ownerNotes,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res);
  }

  // ACTION 03 — UPLOAD DOCUMENTS, QR TRANSFER & HUMAN REVIEW
  if (method === 'POST' && pathname === '/api/owner/upload-sessions') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    const data = parsed.ok ? parsed.data : {};
    const overrideBaseUrl = data.baseUrl ? String(data.baseUrl) : null;
    const resolvedOrigin = resolveMobileUploadOrigin(env, request, overrideBaseUrl);
    if (!resolvedOrigin.ok) {
      return errorResponse(resolvedOrigin.error, 422, resolvedOrigin.code);
    }

    const session = await createQrUploadSession(env, {
      ownerId: owner.actor_id,
      baseUrl: resolvedOrigin.origin,
      clientId: data.clientId ? String(data.clientId) : null,
      orderId: data.orderId ? String(data.orderId) : null,
      ttlMs: data.ttlMs ? Number(data.ttlMs) : undefined,
      maxFiles: data.maxFiles ? Number(data.maxFiles) : 10,
    });
    return jsonResponse({ ...session, originSource: resolvedOrigin.source }, 201);
  }

  if (pathname.match(/^\/api\/owner\/upload-sessions\/[^/]+\/revoke$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const sessionId = pathname.split('/')[4]!;
    const res = await revokeQrUploadSession(env, sessionId, owner.actor_id);
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res);
  }

  // Publicly accessible ONLY with a valid scoped QR upload token (never exposes client records!)
  if (method === 'GET' && pathname === '/api/upload-sessions/validate') {
    const token = url.searchParams.get('token');
    const valid = await validateUploadSessionToken(env, token);
    if (!valid.ok) return errorResponse(valid.error, valid.status, valid.code);
    return jsonResponse({
      valid: true,
      scope: valid.session.scope,
      expiresAt: valid.session.expires_at,
      remainingFiles: valid.session.max_files - valid.session.used_count,
    });
  }

  if (method === 'POST' && (pathname === '/api/owner/documents/upload' || pathname === '/api/upload-sessions/upload')) {
    let uploadedBy = '';
    let uploadSessionId: string | null = null;
    let hintClientId: string | null = null;
    let hintOrderId: string | null = null;
    let remainingSessionQuota: number | null = null;
    const isQrScopedUpload = pathname === '/api/upload-sessions/upload';

    if (!isQrScopedUpload) {
      const owner = await requireOwner(request, env);
      if (owner instanceof Response) return owner;
      uploadedBy = owner.actor_id;
    } else {
      const token = url.searchParams.get('token') ?? request.headers.get('x-upload-session-token');
      const valid = await validateUploadSessionToken(env, token);
      if (!valid.ok) return errorResponse(valid.error, valid.status, valid.code);
      uploadedBy = `qr_session:${valid.session.id}`;
      uploadSessionId = valid.session.id;
      hintClientId = valid.session.client_id;
      hintOrderId = valid.session.order_id;
      remainingSessionQuota = valid.session.max_files - valid.session.used_count;
    }

    const ct = request.headers.get('content-type') ?? '';
    const uploadedResults: Array<Record<string, unknown>> = [];

    if (ct.includes('multipart/form-data')) {
      const form = await request.formData();
      // Only authenticated owners may supply clientId/orderId overrides; QR phone uploads stay strictly bound to session scope
      if (!isQrScopedUpload) {
        if (!hintClientId && form.get('clientId')) hintClientId = String(form.get('clientId'));
        if (!hintOrderId && form.get('orderId')) hintOrderId = String(form.get('orderId'));
      }
      const ocrHint = !isQrScopedUpload && form.get('ocrTextHint') ? String(form.get('ocrTextHint')) : null;
      const files = form.getAll('files').concat(form.getAll('file'));
      const fileList = files.filter((f): f is File => typeof f !== 'string');

      if (fileList.length === 0) {
        return errorResponse('Please select at least one image, PDF, or text file to upload.', 400);
      }
      if (remainingSessionQuota !== null && fileList.length > remainingSessionQuota) {
        return errorResponse(
          `Upload exceeds remaining QR session quota (${remainingSessionQuota} file(s) remaining).`,
          429,
          'UPLOAD_SESSION_QUOTA_EXCEEDED'
        );
      }

      for (const f of fileList) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const res = await ingestUploadedDocument(env, {
          filename: f.name || 'capture.jpg',
          mimeType: f.type || 'application/octet-stream',
          bytes,
          uploadedBy,
          uploadSessionId,
          hintClientId,
          hintOrderId,
          ocrTextHint: ocrHint,
        });
        if (!res.ok) {
          return errorResponse(res.error, res.status, res.code);
        }
        uploadedResults.push(res);
      }
    } else {
      // JSON base64 or plain text upload (also supports mobile JS clients and tests)
      const parsed = await readJsonBody<{
        files?: Array<{ filename: string; mimeType: string; contentBase64?: string; textContent?: string; ocrTextHint?: string }>;
        filename?: string;
        mimeType?: string;
        contentBase64?: string;
        textContent?: string;
        ocrTextHint?: string;
        clientId?: string;
        orderId?: string;
      }>(request, 14 * 1024 * 1024);
      if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

      if (!isQrScopedUpload) {
        if (!hintClientId && parsed.data.clientId) hintClientId = parsed.data.clientId;
        if (!hintOrderId && parsed.data.orderId) hintOrderId = parsed.data.orderId;
      }

      const items = parsed.data.files ?? [
        {
          filename: parsed.data.filename ?? 'measurement-note.txt',
          mimeType: parsed.data.mimeType ?? 'text/plain',
          contentBase64: parsed.data.contentBase64,
          textContent: parsed.data.textContent,
          ocrTextHint: parsed.data.ocrTextHint,
        },
      ];

      if (remainingSessionQuota !== null && items.length > remainingSessionQuota) {
        return errorResponse(
          `Upload exceeds remaining QR session quota (${remainingSessionQuota} file(s) remaining).`,
          429,
          'UPLOAD_SESSION_QUOTA_EXCEEDED'
        );
      }

      for (const item of items) {
        let bytes: Uint8Array;
        if (item.contentBase64) {
          const bin = atob(item.contentBase64);
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        } else {
          bytes = new TextEncoder().encode(item.textContent ?? '');
        }
        const res = await ingestUploadedDocument(env, {
          filename: item.filename,
          mimeType: item.mimeType,
          bytes,
          uploadedBy,
          uploadSessionId,
          hintClientId,
          hintOrderId,
          ocrTextHint: isQrScopedUpload ? null : item.ocrTextHint,
        });
        if (!res.ok) {
          return errorResponse(res.error, res.status, res.code);
        }
        uploadedResults.push(res);
      }
    }

    const remainingAfter =
      remainingSessionQuota !== null ? Math.max(0, remainingSessionQuota - uploadedResults.length) : undefined;

    return jsonResponse(
      {
        ok: true,
        count: uploadedResults.length,
        ...(remainingAfter !== undefined ? { remainingFiles: remainingAfter } : {}),
        uploads: isQrScopedUpload
          ? uploadedResults.map((u) => ({
              // Phone upload response exposes minimal receipt only — zero client PII or proposed client match!
              documentCode: (u.document as Record<string, unknown>)?.document_code,
              filename: (u.document as Record<string, unknown>)?.original_filename,
              parsingStatus: (u.document as Record<string, unknown>)?.parsing_status,
              ocrMeta: u.ocrMeta,
            }))
          : uploadedResults,
      },
      201
    );
  }

  if (method === 'GET' && pathname === '/api/owner/documents') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;

    const docs = await env.DB
      .prepare(
        `SELECT d.*,
                pc.client_code as proposed_client_code,
                pc.full_name as proposed_client_name,
                c.client_code as approved_client_code,
                c.full_name as approved_client_name
         FROM documents d
         LEFT JOIN clients pc ON pc.id = d.proposed_client_id
         LEFT JOIN clients c ON c.id = d.client_id
         ORDER BY
           CASE WHEN d.parsing_status = 'review_required' THEN 0 ELSE 1 END,
           d.created_at DESC
         LIMIT 50`
      )
      .all<Record<string, unknown>>();

    return jsonResponse({
      documents: docs.results.map((d) => ({
        ...d,
        extractedFields: d.extracted_fields_json ? JSON.parse(String(d.extracted_fields_json)) : {},
        uncertaintyFlags: d.uncertainty_flags_json ? JSON.parse(String(d.uncertainty_flags_json)) : [],
      })),
    });
  }

  if (pathname.match(/^\/api\/owner\/documents\/[^/]+\/file$/) && method === 'GET') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const docId = pathname.split('/')[4]!;
    const doc = await env.DB
      .prepare(`SELECT storage_key, mime_type, original_filename FROM documents WHERE id = ?`)
      .bind(docId)
      .first<{ storage_key: string; mime_type: string; original_filename: string }>();
    if (!doc) return errorResponse('Document not found.', 404);
    const bytes = await resolveDocumentStore(env).get(doc.storage_key);
    if (!bytes) return errorResponse('Document blob not found in private storage.', 404);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': doc.mime_type,
        'content-disposition': `inline; filename="${doc.original_filename}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      },
    });
  }

  if (pathname.match(/^\/api\/owner\/documents\/[^/]+\/review$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const docId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<Record<string, unknown>>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const decision = parsed.data.decision === 'rejected' ? 'rejected' : 'approved';
    const res = await reviewUploadedDocument(env, {
      documentId: docId,
      ownerId: owner.actor_id,
      decision,
      clientId: parsed.data.clientId ? String(parsed.data.clientId) : null,
      expectedClientCode: parsed.data.expectedClientCode ? String(parsed.data.expectedClientCode) : null,
      relatedOrderId: parsed.data.relatedOrderId ? String(parsed.data.relatedOrderId) : null,
      correctedFields: (parsed.data.correctedFields as Record<string, never>) ?? undefined,
      reviewNotes: parsed.data.reviewNotes ? String(parsed.data.reviewNotes) : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status, res.code);
    return jsonResponse(res);
  }

  // =========================================================================
  // 6. NINE-SECTION SHEETS SYNC, ATTRIBUTION & COLD BACKUP / RECOVERY (OWNER)
  // =========================================================================
  if (method === 'GET' && pathname === '/api/owner/sheets') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    await syncDashboardSection(env);
    return jsonResponse(await getAllNineSheetSections(env));
  }

  if (method === 'POST' && pathname === '/api/owner/sheets/simulate-failure') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const parsed = await readJsonBody<{ fail?: boolean }>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);
    await setSheetsFailureSimulation(env.DB, Boolean(parsed.data.fail));
    return jsonResponse({ ok: true, failureSimulated: Boolean(parsed.data.fail) });
  }

  if (method === 'POST' && pathname === '/api/owner/sheets/retry') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const res = await processSyncOutbox(env, 100);
    return jsonResponse({ ok: true, ...res });
  }

  if (method === 'POST' && pathname === '/api/owner/sheets/simulate-corruption') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const parsed = await readJsonBody<{ section?: string }>(request);
    const section = parsed.ok && parsed.data.section ? parsed.data.section : 'Orders';
    const del = await env.DB
      .prepare(`DELETE FROM sheets_projection WHERE section = ?`)
      .bind(section)
      .run();
    return jsonResponse({
      ok: true,
      section,
      deletedProjectedRows: del.meta.changes ?? 0,
      message: `Simulated accidental deletion of ${del.meta.changes ?? 0} projected row(s) in Google Sheets "${section}" tab. Authoritative D1 data and encrypted backups remain intact.`,
    });
  }

  if (method === 'GET' && pathname === '/api/owner/analytics') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const [overview, dashboard] = await Promise.all([
      getConversionOverview(env.DB),
      computeDashboardSummary(env.DB),
    ]);
    return jsonResponse({ overview, dashboard });
  }

  if (method === 'GET' && pathname === '/api/owner/backups') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    return jsonResponse({ manifests: await listBackupManifests(env) });
  }

  if (method === 'POST' && pathname === '/api/owner/backups/create') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const res = await createEncryptedBackupSnapshot(env, owner.actor_id);
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res, 201);
  }

  if (pathname.match(/^\/api\/owner\/backups\/[^/]+\/verify$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const backupId = pathname.split('/')[4]!;
    const res = await verifyBackupIntegrity(env, backupId);
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse({
      ok: true,
      verified: res.verified,
      backupCode: res.backupCode,
      checksumSha256: res.checksumSha256,
      verifiedAt: res.verifiedAt,
    });
  }

  if (pathname.match(/^\/api\/owner\/backups\/[^/]+\/restore$/) && method === 'POST') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    const backupId = pathname.split('/')[4]!;
    const parsed = await readJsonBody<{ sectionFilter?: string }>(request);
    const res = await restoreSheetsProjectionFromBackup(env, backupId, owner.actor_id, {
      sectionFilter: parsed.ok ? parsed.data.sectionFilter : undefined,
    });
    if (!res.ok) return errorResponse(res.error, res.status);
    return jsonResponse(res);
  }

  if (method === 'POST' && pathname === '/api/owner/whatsapp/retry-inbox') {
    const owner = await requireOwner(request, env);
    if (owner instanceof Response) return owner;
    return jsonResponse({ ok: true, ...(await retryFailedWhatsAppEvents(env)) });
  }

  // =========================================================================
  // 7. LOCAL PROTOTYPE SIMULATION & DEMO ROLE SWITCHER (STRICTLY LOCAL SIM ONLY!)
  // =========================================================================
  const isSimMode = isSimulatedLocalMode(env);

  if (pathname.startsWith('/api/dev/') && !isSimMode) {
    return errorResponse(
      'Demo and simulation endpoints are disabled outside local simulated mode.',
      403,
      'DEMO_ENDPOINTS_DISABLED'
    );
  }

  if (isSimMode && method === 'GET' && pathname === '/api/dev/personas') {
    const clients = await env.DB
      .prepare(
        `SELECT c.id, c.client_code, c.full_name, c.whatsapp_phone_e164, c.account_state,
                c.import_source, c.first_acquisition_source, c.review_reason,
                (SELECT COUNT(*) FROM orders o WHERE o.client_id = c.id AND o.production_status != 'cancelled') as order_count
         FROM clients c
         ORDER BY c.client_code ASC`
      )
      .all();
    return jsonResponse({
      simulationOnly: true,
      warning: 'Development-only prototype role switcher using synthetic fictional personas.',
      personas: clients.results,
    });
  }

  if (isSimMode && method === 'POST' && pathname === '/api/dev/assume-persona') {
    const parsed = await readJsonBody<{ role: 'owner' | 'customer'; clientCode?: string }>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    if (parsed.data.role === 'owner') {
      const auth = await authenticateOwner(env, env.OWNER_DEMO_PASSCODE ?? PUBLISHED_DEMO_OWNER_PASSCODE);
      if (!auth.ok) return errorResponse(auth.error, auth.status, auth.code);
      return jsonResponse(
        { ok: true, role: 'owner', owner: auth.owner, sessionToken: auth.sessionToken },
        200,
        { 'set-cookie': sessionCookieHeader(auth.sessionToken, 'vgf_owner_session') }
      );
    }

    const code = String(parsed.data.clientCode ?? 'VGF-C-00001').toUpperCase();
    const client = await env.DB
      .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
      .bind(code)
      .first<ClientRow>();
    if (!client) return errorResponse('Synthetic persona not found.', 404);

    // Only directly sign into active accounts; for unclaimed/pending/review return the exact state so evaluator sees realistic verification!
    if (client.account_state !== 'active') {
      return jsonResponse({
        ok: true,
        role: 'customer_unverified_demo',
        requiresVerification: true,
        client: toCustomerSafeClient(client),
        reviewReason: client.review_reason,
        demoHint:
          client.account_state === 'unclaimed'
            ? `Use Client ID ${client.client_code} + ${client.whatsapp_phone_e164} in "Claim Existing Record" to experience full ownership activation.`
            : client.account_state === 'claim_pending'
              ? `Use Client ID ${client.client_code} + ${client.whatsapp_phone_e164} to verify pending claim (seeded demo OTP: 246810 or request a new OTP).`
              : `This record (${client.client_code}) is in review_required state — inspect it in the Owner workspace.`,
      });
    }

    const session = await createSession(env.DB, {
      actorType: 'customer',
      actorId: client.id,
      clientId: client.id,
      role: 'customer',
      verificationMode: 'dev_prototype_persona_switch',
    });
    return jsonResponse(
      { ok: true, role: 'customer', client: toCustomerSafeClient(client), sessionToken: session.token },
      200,
      { 'set-cookie': sessionCookieHeader(session.token, 'vgf_customer_session') }
    );
  }

  // Signed Meta WhatsApp Inbound Message Simulator (routes through the real HMAC-SHA256 webhook receiver!)
  if (isSimMode && method === 'POST' && pathname === '/api/dev/simulate-whatsapp-inbound') {
    const parsed = await readJsonBody<{
      senderPhone: string;
      messageBody: string;
      waMessageId?: string;
    }>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const waPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'VGF_SIM_WABA_001',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: env.WHATSAPP_RECEIVING_WA_ID ?? '2348090000100',
                  phone_number_id: 'vgf_sim_phone_id_01',
                },
                messages: [
                  {
                    id: parsed.data.waMessageId || `wamid.sim.${newUuid()}`,
                    from: parsed.data.senderPhone,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: parsed.data.messageBody },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const rawBody = JSON.stringify(waPayload);
    const waSecret = resolveWebhookSecret(env, 'whatsapp_app');
    if (!waSecret) return errorResponse('WhatsApp secret missing', 503);
    const sig = `sha256=${await hmacSha256Hex(waSecret, rawBody)}`;
    const res = await receiveWhatsAppWebhookPost(env, rawBody, sig);
    return jsonResponse({ simulatedTransport: 'signed_meta_webhook_adapter', ...res.body }, res.status);
  }

  // Signed Shopify Order Event Simulator (routes through the real HMAC-SHA256 Shopify webhook receiver!)
  if (isSimMode && method === 'POST' && pathname === '/api/dev/simulate-shopify-order') {
    const parsed = await readJsonBody<{
      topic?: 'orders/create' | 'orders/updated';
      shopifyOrderId?: string;
      shopifyOrderNumber?: string;
      customerName?: string;
      customerEmail?: string;
      customerPhone?: string;
      clientCode?: string;
      garmentTitle?: string;
      garmentType?: string;
      variantTitle?: string;
      utmSource?: string;
      utmCampaign?: string;
      fulfillmentStatus?: string | null;
    }>(request);
    if (!parsed.ok) return errorResponse(parsed.error, parsed.status);

    const fullName = (parsed.data.customerName ?? 'Amara Okonkwo').trim();
    const parts = fullName.split(/\s+/);
    const orderNum = Math.floor(1100 + Math.random() * 8800);
    const shopifyOrderId = parsed.data.shopifyOrderId || String(6200000000 + orderNum);
    const shopifyOrderNumber = parsed.data.shopifyOrderNumber || `#VF-${orderNum}`;

    const noteAttributes: Array<{ name: string; value: string }> = [];
    if (parsed.data.utmSource) noteAttributes.push({ name: 'utm_source', value: parsed.data.utmSource });
    if (parsed.data.utmCampaign) noteAttributes.push({ name: 'utm_campaign', value: parsed.data.utmCampaign });
    if (parsed.data.clientCode) noteAttributes.push({ name: 'vgf_client_code', value: parsed.data.clientCode });

    const shopifyPayload = {
      id: shopifyOrderId,
      name: shopifyOrderNumber,
      order_number: orderNum,
      created_at: new Date().toISOString(),
      fulfillment_status: parsed.data.fulfillmentStatus ?? null,
      note_attributes: noteAttributes,
      // Payment fields intentionally omitted or ignored by adapter
      customer: {
        id: `sh_cust_${shopifyOrderId}`,
        first_name: parts[0] ?? '',
        last_name: parts.slice(1).join(' '),
        email: parsed.data.customerEmail || undefined,
        phone: parsed.data.customerPhone || undefined,
      },
      line_items: [
        {
          title: parsed.data.garmentTitle || 'Sculpted Silk Midi Dress',
          product_type: parsed.data.garmentType || 'Storefront Ready-to-Wear',
          variant_title: parsed.data.variantTitle || 'Champagne / Size M',
          quantity: 1,
        },
      ],
    };

    const rawBody = JSON.stringify(shopifyPayload);
    const shopifySecret = resolveWebhookSecret(env, 'shopify');
    if (!shopifySecret) return errorResponse('Shopify secret missing', 503);
    const hmac = await hmacSha256Base64(shopifySecret, rawBody);
    const topic = parsed.data.topic === 'orders/updated' ? 'orders/updated' : 'orders/create';
    const res = await receiveShopifyWebhook(env, {
      topic,
      rawBody,
      hmacHeader: hmac,
      webhookIdHeader: `sim-wh-${newUuid()}`,
    });
    return jsonResponse({ simulatedTransport: 'signed_shopify_webhook_adapter', ...res.body }, res.status);
  }

  // =========================================================================
  // 8. STATIC MOBILE-FIRST UI ROUTES (Customer, Owner, Mobile QR Upload)
  // =========================================================================
  if (method === 'GET' && env.STATIC_ASSETS) {
    const assetResponse = await env.STATIC_ASSETS(pathname);
    if (assetResponse) return assetResponse;
  }

  return errorResponse(`Route not found: ${method} ${pathname}`, 404, 'NOT_FOUND');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
};
