import type { ClientRow, ConversationState, Env, OrderRow } from '../types.js';
import { sha256Hex, verifyMetaSignature } from '../utils/crypto.js';
import {
  generateAppointmentCode,
  generateCommunicationCode,
  generateFittingCode,
  generateInteractionRef,
  generateLeadCode,
  generateOrderCode,
  newUuid,
  nowIso,
  recordAuditLog,
} from '../utils/ids.js';
import { normalizeNigerianPhone } from '../utils/phone.js';
import { resolveWebhookSecret } from '../utils/security.js';
import { normalizeAcquisitionSource, recordAttributionEvent } from './attribution.js';
import {
  syncAppointmentToSheets,
  syncCommunicationToSheets,
  syncFittingToSheets,
  syncLeadToSheets,
  syncOrderToSheets,
} from './sheets.js';

export const MAX_WHATSAPP_WEBHOOK_BYTES = 256 * 1024; // 256 KB bounded request size

export interface WhatsAppDraftOrder {
  garmentCategory?: string;
  garmentDescription?: string;
  fabric?: string;
  color?: string;
  occasion?: string;
  expectedDate?: string;
  measurementsRequired?: boolean;
}

export interface WhatsAppConversationRow {
  id: string;
  interaction_ref: string;
  client_id: string | null;
  lead_id: string | null;
  wa_phone_e164: string | null;
  workflow_type: 'enquiry_consultation' | 'appointment_fitting';
  state: ConversationState;
  draft_order_json: string | null;
  acquisition_source: string;
  campaign_id: string | null;
  order_id: string | null;
  created_at: string;
  updated_at: string;
}

export function verifyWhatsAppWebhookGet(url: URL, env: Env): Response {
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  const expectedToken = resolveWebhookSecret(env, 'whatsapp_verify');

  if (!expectedToken) {
    return new Response(JSON.stringify({ error: 'WHATSAPP_VERIFY_TOKEN is not configured' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  if (mode === 'subscribe' && token && token === expectedToken && challenge) {
    return new Response(challenge, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }

  return new Response(JSON.stringify({ error: 'Invalid Meta webhook verification token' }), {
    status: 403,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/**
 * Records a WhatsApp action click WITHOUT treating the click as a completed consultation.
 */
export async function initiateWhatsAppAction(
  env: Env,
  input: {
    clientId?: string | null;
    workflowType: 'enquiry_consultation' | 'appointment_fitting';
    acquisitionSource?: string | null;
    campaignId?: string | null;
    prefillTopic?: string | null;
  }
) {
  const ts = nowIso();
  let client: ClientRow | null = null;
  if (input.clientId) {
    client = await env.DB
      .prepare(`SELECT * FROM clients WHERE id = ?`)
      .bind(input.clientId)
      .first<ClientRow>();
  }

  const acqSource = normalizeAcquisitionSource(
    input.acquisitionSource ?? client?.last_acquisition_source ?? client?.first_acquisition_source
  );
  const campaignId = input.campaignId ?? client?.campaign_id ?? null;
  const interactionRef = await generateInteractionRef(env.DB);
  const conversationId = newUuid();

  await env.DB
    .prepare(
      `INSERT INTO whatsapp_conversations (
         id, interaction_ref, client_id, wa_phone_e164, workflow_type,
         state, acquisition_source, campaign_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'initiated', ?, ?, ?, ?)`
    )
    .bind(
      conversationId,
      interactionRef,
      client?.id ?? null,
      client?.whatsapp_phone_e164 ?? null,
      input.workflowType,
      acqSource,
      campaignId,
      ts,
      ts
    )
    .run();

  // Critical: record whatsapp_action_clicked ONLY (never consultation_completed on click!)
  await recordAttributionEvent(env.DB, {
    eventType: 'whatsapp_action_clicked',
    clientId: client?.id ?? null,
    conversationId,
    acquisitionSource: acqSource,
    campaignId,
    metadata: { interactionRef, workflowType: input.workflowType },
  });

  const waBusinessDigits = (env.WHATSAPP_BUSINESS_NUMBER ?? '+2348090000100').replace(/\D/g, '');
  const clientTag = client ? ` (Client ID: ${client.client_code})` : '';
  const defaultMsg =
    input.workflowType === 'appointment_fitting'
      ? `Hello VEGAFLAIR${clientTag}, I would like to request an appointment or fitting. Ref: ${interactionRef}`
      : `Hello VEGAFLAIR${clientTag}, I would like to make an enquiry / book a consultation${input.prefillTopic ? ` about ${input.prefillTopic}` : ''}. Ref: ${interactionRef}`;

  return {
    conversationId,
    interactionRef,
    state: 'initiated' as const,
    workflowType: input.workflowType,
    whatsappUrl: `https://wa.me/${waBusinessDigits}?text=${encodeURIComponent(defaultMsg)}`,
    prefilledMessage: defaultMsg,
    simulationNotice: 'Click recorded as initiated only. Consultation begins when an incoming WhatsApp message is received.',
  };
}

function extractDraftFieldsFromText(text: string, existing: WhatsAppDraftOrder): WhatsAppDraftOrder {
  const next: WhatsAppDraftOrder = { ...existing };
  const lower = text.toLowerCase();

  if (!next.garmentCategory) {
    if (lower.includes('bridal') || lower.includes('wedding')) next.garmentCategory = 'Bridal Couture';
    else if (lower.includes('evening') || lower.includes('gown') || lower.includes('dress')) next.garmentCategory = 'Evening Gown';
    else if (lower.includes('suit') || lower.includes('tailor') || lower.includes('blazer')) next.garmentCategory = 'Editorial Tailoring';
    else if (lower.includes('asoebi') || lower.includes('traditional') || lower.includes('kaftan')) next.garmentCategory = 'Bespoke Occasion Wear';
    else if (lower.includes('corset') || lower.includes('two-piece') || lower.includes('set')) next.garmentCategory = 'Sculptural Two-Piece';
  }

  const fabricMatch = text.match(/(silk|satin|velvet|lace|organza|crepe|brocade|linen|chiffon|mikado|ankara)/i);
  if (fabricMatch) next.fabric = fabricMatch[1]!.toLowerCase();

  const colorMatch = text.match(/(ivory|champagne|emerald|bronze|black|obsidian|gold|burgundy|navy|blush|crimson|white|copper)/i);
  if (colorMatch) next.color = colorMatch[1]!.toLowerCase();

  const occasionMatch = text.match(/(wedding|gala|birthday|dinner|bridal|reception|red carpet|corporate|graduation|photoshoot)/i);
  if (occasionMatch) next.occasion = occasionMatch[1]!.toLowerCase();

  const dateMatch = text.match(/\b(202\d-\d{2}-\d{2})\b/);
  if (dateMatch) next.expectedDate = dateMatch[1]!;

  if (text.length >= 15 && !next.garmentDescription) {
    next.garmentDescription = text.slice(0, 220);
  }
  if (next.measurementsRequired === undefined) {
    next.measurementsRequired = true;
  }
  return next;
}

function parseAppointmentTypeFromText(text: string): 'consultation' | 'fitting' | 'pickup' {
  const lower = text.toLowerCase();
  if (lower.includes('fitting') || lower.includes('alteration')) return 'fitting';
  if (lower.includes('pickup') || lower.includes('pick up') || lower.includes('collect')) return 'pickup';
  return 'consultation';
}

/**
 * Durable Meta WhatsApp Webhook POST handler:
 * 1. Bounded size check
 * 2. Raw-body HMAC-SHA256 signature verification
 * 3. JSON validation
 * 4. Durable inbox write with SHA-256 payload dedup AND wa_message_id dedup across envelopes
 * 5. Isolated business-event processing with explicit retryable failure tracking
 */
export async function receiveWhatsAppWebhookPost(
  env: Env,
  rawBody: string,
  signatureHeader: string | null,
  options?: { simulateInboxFailure?: boolean; simulateProcessorFailure?: boolean }
): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const appSecret = resolveWebhookSecret(env, 'whatsapp_app');
  if (!appSecret) {
    return {
      status: 503,
      body: { error: 'WHATSAPP_APP_SECRET is not configured for non-simulated mode', code: 'WEBHOOK_SECRET_MISSING' },
    };
  }

  // 1. Bounded size
  const byteLen = new TextEncoder().encode(rawBody).byteLength;
  if (byteLen > MAX_WHATSAPP_WEBHOOK_BYTES) {
    return {
      status: 413,
      body: { error: 'WhatsApp webhook payload exceeds bounded size limit', code: 'PAYLOAD_TOO_LARGE' },
    };
  }

  // 2. Signature verification
  const validSig = await verifyMetaSignature(rawBody, signatureHeader, appSecret);
  if (!validSig) {
    return {
      status: 401,
      body: { error: 'Invalid or missing X-Hub-Signature-256 signature', code: 'INVALID_SIGNATURE' },
    };
  }

  // 3. Payload JSON validation
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entry)) {
      return {
        status: 400,
        body: { error: 'Malformed WhatsApp webhook payload: missing entry array', code: 'MALFORMED_PAYLOAD' },
      };
    }
  } catch {
    return {
      status: 400,
      body: { error: 'Malformed JSON in WhatsApp webhook payload', code: 'MALFORMED_JSON' },
    };
  }

  // Extract first message metadata if present
  const firstEntry = (parsed.entry as Array<Record<string, unknown>>)[0];
  const changes = Array.isArray(firstEntry?.changes) ? (firstEntry.changes as Array<Record<string, unknown>>) : [];
  const value = (changes[0]?.value ?? {}) as Record<string, unknown>;
  const metadata = (value.metadata ?? {}) as Record<string, unknown>;
  const messages = Array.isArray(value.messages) ? (value.messages as Array<Record<string, unknown>>) : [];
  const firstMsg = messages[0];

  const waMessageId = typeof firstMsg?.id === 'string' ? firstMsg.id : null;
  const senderRaw = typeof firstMsg?.from === 'string' ? firstMsg.from : null;
  const senderNorm = senderRaw ? normalizeNigerianPhone(senderRaw) : { valid: false, e164: null };
  const receivingWaId =
    typeof metadata.display_phone_number === 'string'
      ? metadata.display_phone_number.replace(/\D/g, '')
      : typeof metadata.phone_number_id === 'string'
        ? metadata.phone_number_id
        : env.WHATSAPP_RECEIVING_WA_ID ?? '2348090000100';

  const payloadSha = await sha256Hex(rawBody);

  // 4. Deduplication check: identical payload OR duplicate message_id across differing envelopes
  const dupByPayload = await env.DB
    .prepare(`SELECT id, processing_state FROM whatsapp_webhook_inbox WHERE payload_sha256 = ?`)
    .bind(payloadSha)
    .first<{ id: string; processing_state: string }>();

  if (dupByPayload) {
    return {
      status: 200,
      body: {
        accepted: true,
        duplicate: true,
        duplicateReason: 'payload_sha256',
        inboxId: dupByPayload.id,
        processingState: dupByPayload.processing_state,
      },
    };
  }

  if (waMessageId) {
    const dupByMsg = await env.DB
      .prepare(`SELECT id, processing_state FROM whatsapp_webhook_inbox WHERE wa_message_id = ?`)
      .bind(waMessageId)
      .first<{ id: string; processing_state: string }>();

    if (dupByMsg) {
      return {
        status: 200,
        body: {
          accepted: true,
          duplicate: true,
          duplicateReason: 'wa_message_id',
          inboxId: dupByMsg.id,
          processingState: dupByMsg.processing_state,
        },
      };
    }
  }

  // Durable inbox persistence BEFORE acknowledging HTTP 200
  if (options?.simulateInboxFailure) {
    return {
      status: 500,
      body: { error: 'Durable webhook inbox persistence failed; event not acknowledged', code: 'INBOX_WRITE_FAILED' },
    };
  }

  const inboxId = newUuid();
  const ts = nowIso();
  try {
    await env.DB
      .prepare(
        `INSERT INTO whatsapp_webhook_inbox (
           id, payload_sha256, wa_message_id, sender_phone_e164, receiving_wa_id,
           signature_verified, raw_payload, processing_state, retry_count, received_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, 'received', 0, ?)`
      )
      .bind(inboxId, payloadSha, waMessageId, senderNorm.e164, receivingWaId, rawBody, ts)
      .run();
  } catch (err) {
    return {
      status: 500,
      body: {
        error: 'Failed to durably persist webhook event',
        details: err instanceof Error ? err.message : String(err),
      },
    };
  }

  // 5. Process business event separately from receipt
  const processResult = await processWhatsAppInboxEvent(env, inboxId, {
    simulateProcessorFailure: options?.simulateProcessorFailure,
  });

  return {
    status: 200,
    body: {
      accepted: true,
      duplicate: false,
      inboxId,
      processingState: processResult.processingState,
      conversation: processResult.conversation,
      botReply: processResult.botReply,
      error: processResult.error,
    },
  };
}

export async function processWhatsAppInboxEvent(
  env: Env,
  inboxId: string,
  options?: { simulateProcessorFailure?: boolean }
): Promise<{
  processingState: string;
  conversation?: Record<string, unknown>;
  botReply?: string;
  error?: string;
}> {
  const row = await env.DB
    .prepare(`SELECT * FROM whatsapp_webhook_inbox WHERE id = ?`)
    .bind(inboxId)
    .first<{
      id: string;
      wa_message_id: string | null;
      sender_phone_e164: string | null;
      receiving_wa_id: string | null;
      raw_payload: string;
      processing_state: string;
      retry_count: number;
    }>();

  if (!row) {
    return { processingState: 'missing', error: 'Inbox record not found' };
  }
  if (row.processing_state === 'processed') {
    return { processingState: 'processed' };
  }

  await env.DB
    .prepare(`UPDATE whatsapp_webhook_inbox SET processing_state = 'processing' WHERE id = ?`)
    .bind(inboxId)
    .run();

  try {
    if (options?.simulateProcessorFailure) {
      throw new Error('Simulated downstream business-processor failure (queued for retry)');
    }

    const parsed = JSON.parse(row.raw_payload) as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            messages?: Array<{
              id?: string;
              from?: string;
              type?: string;
              text?: { body?: string };
            }>;
          };
        }>;
      }>;
    };

    const msg = parsed.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg || !msg.text?.body) {
      await env.DB
        .prepare(`UPDATE whatsapp_webhook_inbox SET processing_state = 'processed', processed_at = ? WHERE id = ?`)
        .bind(nowIso(), inboxId)
        .run();
      return { processingState: 'processed' };
    }

    const result = await processInboundWhatsAppMessage(env, {
      waMessageId: msg.id ?? row.wa_message_id ?? newUuid(),
      senderPhoneRaw: msg.from ?? row.sender_phone_e164 ?? '',
      body: msg.text.body,
      receivingWaId: row.receiving_wa_id ?? env.WHATSAPP_RECEIVING_WA_ID ?? '2348090000100',
    });

    await env.DB
      .prepare(`UPDATE whatsapp_webhook_inbox SET processing_state = 'processed', processed_at = ?, last_error = NULL WHERE id = ?`)
      .bind(nowIso(), inboxId)
      .run();

    return {
      processingState: 'processed',
      conversation: result.conversation,
      botReply: result.botReply,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await env.DB
      .prepare(
        `UPDATE whatsapp_webhook_inbox
         SET processing_state = 'failed', retry_count = retry_count + 1, last_error = ?
         WHERE id = ?`
      )
      .bind(errMsg, inboxId)
      .run();
    return { processingState: 'failed', error: errMsg };
  }
}

export async function retryFailedWhatsAppEvents(env: Env): Promise<{ retried: number; processed: number; failed: number }> {
  const failed = await env.DB
    .prepare(`SELECT id FROM whatsapp_webhook_inbox WHERE processing_state IN ('failed', 'retrying') ORDER BY received_at ASC LIMIT 25`)
    .all<{ id: string }>();

  let processed = 0;
  let stillFailed = 0;
  for (const row of failed.results) {
    await env.DB
      .prepare(`UPDATE whatsapp_webhook_inbox SET processing_state = 'retrying' WHERE id = ?`)
      .bind(row.id)
      .run();
    const res = await processWhatsAppInboxEvent(env, row.id);
    if (res.processingState === 'processed') processed++;
    else stillFailed++;
  }
  return { retried: failed.results.length, processed, failed: stillFailed };
}

/**
 * Deterministic WhatsApp conversation state machine.
 * Handles enquiry -> consultation -> draft order -> customer confirmation -> business acceptance pending,
 * plus appointment/fitting requests, closed-without-order, follow-up, and owner escalation.
 */
export async function processInboundWhatsAppMessage(
  env: Env,
  input: {
    waMessageId: string;
    senderPhoneRaw: string;
    body: string;
    receivingWaId?: string;
    conversationId?: string;
  }
) {
  const ts = nowIso();
  const phoneNorm = normalizeNigerianPhone(input.senderPhoneRaw);
  const senderE164 = phoneNorm.e164 ?? input.senderPhoneRaw.trim();
  const text = input.body.trim();
  const lower = text.toLowerCase();

  // Message-level idempotency check inside conversation messages
  const alreadyHandled = await env.DB
    .prepare(`SELECT conversation_id, state_after FROM whatsapp_messages WHERE wa_message_id = ?`)
    .bind(input.waMessageId)
    .first<{ conversation_id: string; state_after: string }>();

  if (alreadyHandled) {
    const existingConv = await env.DB
      .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
      .bind(alreadyHandled.conversation_id)
      .first<WhatsAppConversationRow>();
    return {
      duplicate: true,
      conversation: existingConv as unknown as Record<string, unknown>,
      botReply: 'Duplicate message already processed idempotently.',
    };
  }

  // 1. Resolve Client (by explicit VGF-C-... code in text, or phone match)
  let client: ClientRow | null = null;
  const codeMatch = text.match(/VGF-C-\d{5}/i);
  if (codeMatch) {
    client = await env.DB
      .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
      .bind(codeMatch[0].toUpperCase())
      .first<ClientRow>();
  }
  if (!client && senderE164) {
    const matches = await env.DB
      .prepare(
        `SELECT DISTINCT c.*
         FROM clients c
         LEFT JOIN client_contacts cc ON cc.client_id = c.id
         WHERE c.whatsapp_phone_e164 = ? OR cc.contact_value = ?
         ORDER BY c.updated_at DESC`
      )
      .bind(senderE164, senderE164)
      .all<ClientRow>();
    // Only auto-associate if unambiguous (single client on this phone)
    if (matches.results.length === 1) {
      client = matches.results[0]!;
    }
  }

  // 2. Locate Conversation (by explicit conversationId, interaction_ref in text, or latest open conversation for client/phone)
  let conv: WhatsAppConversationRow | null = null;
  if (input.conversationId) {
    conv = await env.DB
      .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
      .bind(input.conversationId)
      .first<WhatsAppConversationRow>();
  }
  const refMatch = text.match(/VGF-WA-\d{4}-\d{4}/i);
  if (!conv && refMatch) {
    conv = await env.DB
      .prepare(`SELECT * FROM whatsapp_conversations WHERE UPPER(interaction_ref) = ?`)
      .bind(refMatch[0].toUpperCase())
      .first<WhatsAppConversationRow>();
  }
  if (!conv && (client?.id || senderE164)) {
    conv = await env.DB
      .prepare(
        `SELECT * FROM whatsapp_conversations
         WHERE (client_id = ? OR wa_phone_e164 = ?)
           AND state NOT IN ('order_created', 'closed_without_order')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .bind(client?.id ?? '__none__', senderE164)
      .first<WhatsAppConversationRow>();
  }

  const isAppointmentIntent =
    /\b(appointment|fitting|pickup|pick up|book a slot|schedule fitting|schedule consultation)\b/i.test(lower);

  if (!conv) {
    const convId = newUuid();
    const interactionRef = await generateInteractionRef(env.DB);
    const acq = client?.last_acquisition_source ?? client?.first_acquisition_source ?? 'whatsapp_referral';
    await env.DB
      .prepare(
        `INSERT INTO whatsapp_conversations (
           id, interaction_ref, client_id, wa_phone_e164, workflow_type,
           state, acquisition_source, campaign_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'initiated', ?, ?, ?, ?)`
      )
      .bind(
        convId,
        interactionRef,
        client?.id ?? null,
        senderE164,
        isAppointmentIntent ? 'appointment_fitting' : 'enquiry_consultation',
        acq,
        client?.campaign_id ?? null,
        ts,
        ts
      )
      .run();
    conv = await env.DB
      .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
      .bind(convId)
      .first<WhatsAppConversationRow>();
  } else if (!conv.client_id && client?.id) {
    await env.DB
      .prepare(`UPDATE whatsapp_conversations SET client_id = ?, wa_phone_e164 = COALESCE(wa_phone_e164, ?), updated_at = ? WHERE id = ?`)
      .bind(client.id, senderE164, ts, conv.id)
      .run();
    conv.client_id = client.id;
  }

  const stateBefore = conv!.state;
  let stateAfter: ConversationState = stateBefore;
  let intent = 'general_message';
  let botReply = '';
  let draft: WhatsAppDraftOrder = conv!.draft_order_json
    ? (JSON.parse(conv!.draft_order_json) as WhatsAppDraftOrder)
    : {};

  // Ensure a Lead record exists once an actual verified inbound enquiry arrives
  let leadId = conv!.lead_id;
  if (!leadId && conv!.workflow_type === 'enquiry_consultation') {
    leadId = newUuid();
    const leadCode = await generateLeadCode(env.DB);
    await env.DB
      .prepare(
        `INSERT INTO leads (
           id, lead_code, client_id, enquiry_date, clothing_interest, occasion,
           acquisition_source, campaign_id, contact_permission, lead_status,
           consultation_status, follow_up_status, conversion_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'contacted', 'requested', 'none', 'open', ?, ?)`
      )
      .bind(
        leadId,
        leadCode,
        conv!.client_id ?? client?.id ?? null,
        ts,
        draft.garmentCategory ?? 'Bespoke Enquiry',
        draft.occasion ?? null,
        conv!.acquisition_source,
        conv!.campaign_id,
        ts,
        ts
      )
      .run();
    await env.DB
      .prepare(`UPDATE whatsapp_conversations SET lead_id = ? WHERE id = ?`)
      .bind(leadId, conv!.id)
      .run();
    conv!.lead_id = leadId;
    await syncLeadToSheets(env, leadId);
  }

  // Record verified incoming_enquiry_received on first inbound message
  if (stateBefore === 'initiated') {
    await recordAttributionEvent(env.DB, {
      eventType: 'incoming_enquiry_received',
      clientId: conv!.client_id ?? client?.id ?? null,
      leadId,
      conversationId: conv!.id,
      acquisitionSource: conv!.acquisition_source,
      campaignId: conv!.campaign_id,
    });
  }

  // Handle Appointment & Fitting workflow
  if (conv!.workflow_type === 'appointment_fitting' || isAppointmentIntent) {
    intent = 'appointment_request';
    const apptType = parseAppointmentTypeFromText(text);
    const dateMatch = text.match(/\b(202\d-\d{2}-\d{2})\b/);
    const requestedDate = dateMatch?.[1] ?? new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
    const orderCodeMatch = text.match(/VGF-O-\d{4}-\d{4}/i);

    let relatedOrderId: string | null = null;
    if (orderCodeMatch) {
      const ord = await env.DB
        .prepare(`SELECT id FROM orders WHERE UPPER(order_code) = ?`)
        .bind(orderCodeMatch[0].toUpperCase())
        .first<{ id: string }>();
      relatedOrderId = ord?.id ?? null;
    }

    if (conv!.client_id) {
      const apptId = newUuid();
      const apptCode = await generateAppointmentCode(env.DB);
      await env.DB
        .prepare(
          `INSERT INTO appointments (
             id, appointment_code, client_id, related_order_id, appointment_type,
             requested_date, appointment_status, source_channel, reminder_status, owner_notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'requested', 'whatsapp', 'pending', ?, ?, ?)`
        )
        .bind(
          apptId,
          apptCode,
          conv!.client_id,
          relatedOrderId,
          apptType,
          requestedDate,
          `Requested via WhatsApp (${conv!.interaction_ref}): ${text.slice(0, 180)}`,
          ts,
          ts
        )
        .run();

      await recordAttributionEvent(env.DB, {
        eventType: 'appointment_requested',
        clientId: conv!.client_id,
        orderId: relatedOrderId,
        conversationId: conv!.id,
        acquisitionSource: conv!.acquisition_source,
        campaignId: conv!.campaign_id,
        metadata: { appointmentCode: apptCode, appointmentType: apptType },
      });

      await syncAppointmentToSheets(env, apptId);

      stateAfter = 'consultation_in_progress';
      botReply = `Thank you${client ? `, ${client.full_name}` : ''}. Your ${apptType} request (${apptCode}) for ${requestedDate} has been recorded as pending atelier confirmation${orderCodeMatch ? ` (linked to ${orderCodeMatch[0].toUpperCase()})` : ''}. VEGAFLAIR will confirm availability shortly.`;
    } else {
      stateAfter = 'enquiry_open';
      botReply = `Thank you for reaching out to VEGAFLAIR regarding a ${apptType}. Please share your Client ID (e.g. VGF-C-00001) or full name so we can log your request for atelier confirmation.`;
    }
  } else if (/\b(owner|human|designer|speak to someone|escalate)\b/i.test(lower)) {
    intent = 'human_handoff';
    stateAfter = 'escalated_to_owner';
    botReply = `I have alerted the VEGAFLAIR Creative Director to join this conversation (${conv!.interaction_ref}).`;
  } else if (/\b(no order|not ordering|cancel enquiry|maybe later|just browsing|closed)\b/i.test(lower)) {
    intent = 'close_without_order';
    stateAfter = 'closed_without_order';
    if (leadId) {
      await env.DB
        .prepare(
          `UPDATE leads
           SET lead_status = 'closed_unconverted', consultation_status = 'completed',
               conversion_status = 'not_converted', updated_at = ?
           WHERE id = ?`
        )
        .bind(ts, leadId)
        .run();
      await syncLeadToSheets(env, leadId);
    }
    botReply = `Thank you for speaking with VEGAFLAIR. We have noted your enquiry without creating an order and remain here whenever you are ready.`;
  } else if (/\b(follow up|think about it|next week|get back to you)\b/i.test(lower)) {
    intent = 'follow_up_required';
    stateAfter = 'follow_up_required';
    const due = new Date(Date.now() + 3 * 86400_000).toISOString();
    if (leadId) {
      await env.DB
        .prepare(
          `UPDATE leads
           SET lead_status = 'follow_up_required', follow_up_status = 'pending',
               follow_up_due_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(due, ts, leadId)
        .run();
      await syncLeadToSheets(env, leadId);
    }
    botReply = `Of course — we have scheduled a gentle VEGAFLAIR follow-up in a few days. Take all the time you need.`;
  } else if (/\b(confirm order|yes confirm|approve summary|proceed with order)\b/i.test(lower)) {
    intent = 'customer_order_confirmation';
    draft = extractDraftFieldsFromText(text, draft);
    if (!draft.garmentCategory) {
      draft.garmentCategory = 'Bespoke Couture Garment';
    }
    stateAfter = 'business_acceptance_pending';
    await recordAttributionEvent(env.DB, {
      eventType: 'consultation_completed',
      clientId: conv!.client_id ?? null,
      leadId,
      conversationId: conv!.id,
      acquisitionSource: conv!.acquisition_source,
      campaignId: conv!.campaign_id,
    });
    await recordAttributionEvent(env.DB, {
      eventType: 'order_initiated',
      clientId: conv!.client_id ?? null,
      leadId,
      conversationId: conv!.id,
      acquisitionSource: conv!.acquisition_source,
      campaignId: conv!.campaign_id,
      orderChannel: 'whatsapp',
    });
    if (leadId) {
      await env.DB
        .prepare(
          `UPDATE leads
           SET lead_status = 'consultation_completed', consultation_status = 'completed',
               clothing_interest = COALESCE(?, clothing_interest),
               occasion = COALESCE(?, occasion),
               updated_at = ?
           WHERE id = ?`
        )
        .bind(draft.garmentCategory ?? null, draft.occasion ?? null, ts, leadId)
        .run();
      await syncLeadToSheets(env, leadId);
    }
    botReply = `Wonderful — your confirmation for ${draft.garmentCategory} (${draft.fabric ?? 'fabric TBC'}, ${draft.color ?? 'color TBC'}) has been recorded. Your order is now awaiting final VEGAFLAIR atelier acceptance before your Order ID is issued.`;
  } else {
    // Progressive consultation & order details gathering
    draft = extractDraftFieldsFromText(text, draft);
    if (stateBefore === 'initiated' || stateBefore === 'message_received') {
      intent = 'enquiry_opened';
      stateAfter = 'consultation_in_progress';
      await recordAttributionEvent(env.DB, {
        eventType: 'consultation_confirmed',
        clientId: conv!.client_id ?? null,
        leadId,
        conversationId: conv!.id,
        acquisitionSource: conv!.acquisition_source,
        campaignId: conv!.campaign_id,
      });
      if (leadId) {
        await env.DB
          .prepare(
            `UPDATE leads
             SET lead_status = 'contacted', consultation_status = 'in_progress',
                 clothing_interest = COALESCE(?, clothing_interest),
                 occasion = COALESCE(?, occasion),
                 updated_at = ?
             WHERE id = ?`
          )
          .bind(draft.garmentCategory ?? null, draft.occasion ?? null, ts, leadId)
          .run();
        await syncLeadToSheets(env, leadId);
      }
      botReply = `Welcome to VEGAFLAIR${client ? `, ${client.full_name} (${client.client_code})` : ''}. We have received your enquiry (${conv!.interaction_ref}). Please share your preferred garment style, fabric, color, occasion, and target date so we can prepare your bespoke consultation summary.`;
    } else {
      intent = 'order_requirements_gathered';
      const hasCoreDetails = Boolean(draft.garmentCategory && (draft.fabric || draft.color || draft.occasion));
      stateAfter = hasCoreDetails ? 'order_details_pending' : 'consultation_in_progress';
      if (hasCoreDetails) {
        botReply = `Here is your VEGAFLAIR Order Summary for review:\n• Garment: ${draft.garmentCategory}\n• Fabric: ${draft.fabric ?? 'To confirm at atelier'}\n• Color: ${draft.color ?? 'To confirm'}\n• Occasion: ${draft.occasion ?? 'Bespoke'}\n• Target Date: ${draft.expectedDate ?? 'To confirm'}\nReply "CONFIRM ORDER" when you are ready for VEGAFLAIR atelier acceptance.`;
      } else {
        botReply = `Noted with thanks. Could you share the garment type (e.g. evening gown, bridal, tailored suit) and preferred fabric or color?`;
      }
    }
  }

  // Persist state transition + inbound & outbound message logs
  await env.DB
    .prepare(
      `UPDATE whatsapp_conversations
       SET state = ?, draft_order_json = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(stateAfter, JSON.stringify(draft), ts, conv!.id)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO whatsapp_messages (id, conversation_id, wa_message_id, direction, body, intent, state_before, state_after, delivery_status, created_at)
       VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, 'received', ?)`
    )
    .bind(newUuid(), conv!.id, input.waMessageId, text, intent, stateBefore, stateAfter, ts)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO whatsapp_messages (id, conversation_id, wa_message_id, direction, body, intent, state_before, state_after, delivery_status, created_at)
       VALUES (?, ?, NULL, 'outbound', ?, ?, ?, ?, 'simulated_sent', ?)`
    )
    .bind(newUuid(), conv!.id, botReply, `reply_${intent}`, stateBefore, stateAfter, ts)
    .run();

  // Log communication section entry
  const commId = newUuid();
  const commCode = await generateCommunicationCode(env.DB);
  await env.DB
    .prepare(
      `INSERT INTO communications (
         id, communication_code, client_id, channel, interaction_ref, conversation_type,
         event_timestamp, direction, delivery_status, consultation_outcome,
         follow_up_required, next_action, summary, created_at
       ) VALUES (?, ?, ?, 'whatsapp', ?, ?, ?, 'inbound', 'received', ?, ?, ?, ?, ?)`
    )
    .bind(
      commId,
      commCode,
      conv!.client_id ?? null,
      conv!.interaction_ref,
      conv!.workflow_type,
      ts,
      stateAfter,
      stateAfter === 'follow_up_required' || stateAfter === 'escalated_to_owner' ? 1 : 0,
      stateAfter === 'business_acceptance_pending'
        ? 'Owner acceptance to generate Order ID'
        : stateAfter === 'follow_up_required'
          ? 'Follow up in 3 days'
          : 'Continue consultation',
      text.slice(0, 180),
      ts
    )
    .run();
  await syncCommunicationToSheets(env, commId);

  const updatedConv = await env.DB
    .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
    .bind(conv!.id)
    .first<WhatsAppConversationRow>();

  return {
    duplicate: false,
    conversation: updatedConv as unknown as Record<string, unknown>,
    botReply,
  };
}

/**
 * VEGAFLAIR business acceptance for a customer-confirmed WhatsApp consultation.
 * Generates exactly ONE distinct Order ID (VGF-O-YYYY-XXXX), idempotent on repeat calls!
 */
export async function confirmWhatsAppOrderBusinessAcceptance(
  env: Env,
  input: {
    conversationId: string;
    ownerId: string;
    overrides?: WhatsAppDraftOrder & { clientId?: string; internalNotes?: string };
  }
) {
  const conv = await env.DB
    .prepare(`SELECT * FROM whatsapp_conversations WHERE id = ?`)
    .bind(input.conversationId)
    .first<WhatsAppConversationRow>();

  if (!conv) {
    return { ok: false as const, status: 404, error: 'WhatsApp conversation not found.' };
  }

  // IDEMPOTENCY: If order was already created for this consultation, return the exact same Order ID!
  if (conv.order_id) {
    const existingOrder = await env.DB
      .prepare(`SELECT * FROM orders WHERE id = ?`)
      .bind(conv.order_id)
      .first<OrderRow>();
    if (existingOrder) {
      return {
        ok: true as const,
        alreadyCreated: true,
        order: existingOrder,
        message: `Order ${existingOrder.order_code} already exists for this consultation (duplicate prevented).`,
      };
    }
  }

  if (conv.state === 'closed_without_order') {
    return { ok: false as const, status: 400, error: 'Cannot create an order from a consultation closed without order.' };
  }

  if (
    conv.state !== 'business_acceptance_pending' &&
    conv.state !== 'customer_confirmed' &&
    conv.state !== 'order_details_pending'
  ) {
    return {
      ok: false as const,
      status: 400,
      error: `Consultation must be confirmed by the customer before business acceptance (current state: ${conv.state}).`,
    };
  }

  const clientId = input.overrides?.clientId ?? conv.client_id;
  if (!clientId) {
    return { ok: false as const, status: 400, error: 'A verified client must be associated before issuing an Order ID.' };
  }

  const client = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(clientId)
    .first<ClientRow>();
  if (!client) {
    return { ok: false as const, status: 404, error: 'Associated client not found.' };
  }

  const draft: WhatsAppDraftOrder = {
    ...(conv.draft_order_json ? (JSON.parse(conv.draft_order_json) as WhatsAppDraftOrder) : {}),
    ...(input.overrides ?? {}),
  };

  // Check if client has approved measurements already
  const existingMeasurement = await env.DB
    .prepare(`SELECT id FROM measurements WHERE client_id = ? AND verification_status = 'approved' LIMIT 1`)
    .bind(client.id)
    .first<{ id: string }>();

  const priorOrderCountRow = await env.DB
    .prepare(`SELECT COUNT(*) as cnt FROM orders WHERE client_id = ? AND production_status != 'cancelled'`)
    .bind(client.id)
    .first<{ cnt: number }>();
  const isReturning = (priorOrderCountRow?.cnt ?? 0) >= 1;

  const ts = nowIso();
  const orderId = newUuid();
  const orderCode = await generateOrderCode(env.DB);
  const initialStage =
    draft.measurementsRequired !== false && !existingMeasurement ? 'measurements_required' : 'confirmed';

  // Atomic check on conversation state to guard concurrent double-acceptance
  const convLock = await env.DB
    .prepare(
      `UPDATE whatsapp_conversations
       SET state = 'order_created', order_id = ?, client_id = ?, updated_at = ?
       WHERE id = ? AND order_id IS NULL`
    )
    .bind(orderId, client.id, ts, conv.id)
    .run();

  if ((convLock.meta.changes ?? 0) !== 1) {
    const raced = await env.DB
      .prepare(`SELECT o.* FROM orders o JOIN whatsapp_conversations c ON c.order_id = o.id WHERE c.id = ?`)
      .bind(conv.id)
      .first<OrderRow>();
    return {
      ok: true as const,
      alreadyCreated: true,
      order: raced!,
      message: 'Concurrent acceptance prevented; returning existing Order ID.',
    };
  }

  await env.DB
    .prepare(
      `INSERT INTO orders (
         id, order_code, client_id, order_channel, consultation_id,
         garment_category, garment_description, fabric, color, occasion,
         order_date, expected_date, production_status, unresolved_client_flag,
         first_acquisition_source, last_acquisition_source, campaign_id,
         internal_notes, created_at, updated_at
       ) VALUES (?, ?, ?, 'whatsapp', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      orderCode,
      client.id,
      conv.id,
      draft.garmentCategory ?? 'Bespoke Couture',
      draft.garmentDescription ?? 'Confirmed via VEGAFLAIR WhatsApp Consultation',
      draft.fabric ?? null,
      draft.color ?? null,
      draft.occasion ?? null,
      ts,
      draft.expectedDate ?? null,
      initialStage,
      client.first_acquisition_source || conv.acquisition_source || 'unknown',
      conv.acquisition_source || client.last_acquisition_source || 'unknown',
      conv.campaign_id ?? client.campaign_id ?? null,
      input.overrides?.internalNotes ?? null,
      ts,
      ts
    )
    .run();

  // Update Lead conversion status
  if (conv.lead_id) {
    await env.DB
      .prepare(
        `UPDATE leads
         SET lead_status = 'converted', consultation_status = 'completed',
             conversion_status = 'converted', related_order_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(orderId, ts, conv.lead_id)
      .run();
    await syncLeadToSheets(env, conv.lead_id);
  }

  // Upgrade client relationship status
  await env.DB
    .prepare(
      `UPDATE clients
       SET relationship_status = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(isReturning ? 'returning_client' : 'active_client', ts, client.id)
    .run();

  // Outbound confirmation message in thread
  const confirmMsg = `Your VEGAFLAIR order is officially accepted! Order ID: ${orderCode} (${draft.garmentCategory ?? 'Bespoke Couture'}). Status: ${initialStage.replace(/_/g, ' ')}.`;
  await env.DB
    .prepare(
      `INSERT INTO whatsapp_messages (id, conversation_id, wa_message_id, direction, body, intent, state_before, state_after, delivery_status, created_at)
       VALUES (?, ?, NULL, 'outbound', ?, 'order_confirmed', ?, 'order_created', 'simulated_sent', ?)`
    )
    .bind(newUuid(), conv.id, confirmMsg, conv.state, ts)
    .run();

  // Attribution events (counted strictly once per order)
  await recordAttributionEvent(env.DB, {
    eventType: 'order_created',
    clientId: client.id,
    orderId,
    leadId: conv.lead_id,
    conversationId: conv.id,
    acquisitionSource: client.first_acquisition_source || conv.acquisition_source,
    campaignId: conv.campaign_id ?? client.campaign_id,
    orderChannel: 'whatsapp',
  });

  if (isReturning) {
    await recordAttributionEvent(env.DB, {
      eventType: 'returning_customer_order',
      clientId: client.id,
      orderId,
      acquisitionSource: client.first_acquisition_source || conv.acquisition_source,
      orderChannel: 'whatsapp',
    });
  }

  // Communication record
  const commId = newUuid();
  await env.DB
    .prepare(
      `INSERT INTO communications (
         id, communication_code, client_id, channel, interaction_ref, conversation_type,
         event_timestamp, direction, delivery_status, consultation_outcome,
         follow_up_required, next_action, related_order_id, summary, created_at
       ) VALUES (?, ?, ?, 'whatsapp', ?, 'enquiry_consultation', ?, 'outbound', 'simulated_sent', 'order_created', 0, 'Begin atelier production', ?, ?, ?)`
    )
    .bind(commId, await generateCommunicationCode(env.DB), client.id, conv.interaction_ref, ts, orderId, confirmMsg, ts)
    .run();

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: input.ownerId,
    action: 'whatsapp_order_accepted',
    entityType: 'order',
    entityId: orderId,
    details: { orderCode, clientCode: client.client_code, conversationId: conv.id },
  });

  await syncOrderToSheets(env, orderId);
  await syncCommunicationToSheets(env, commId);

  const order = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(orderId).first<OrderRow>();
  return {
    ok: true as const,
    alreadyCreated: false,
    order: order!,
  };
}

/**
 * Owner confirms an appointment (consultation / fitting / pickup).
 * Reuses existing Order ID for fitting/pickup; never invents an Order ID for an appointment!
 * Automatically creates or updates a Fitting record when appointment_type === 'fitting'.
 */
export async function confirmAppointment(
  env: Env,
  input: {
    appointmentId: string;
    ownerId: string;
    confirmedDate?: string;
    relatedOrderId?: string | null;
    ownerNotes?: string;
  }
) {
  const appt = await env.DB
    .prepare(`SELECT * FROM appointments WHERE id = ?`)
    .bind(input.appointmentId)
    .first<{
      id: string;
      appointment_code: string;
      client_id: string;
      related_order_id: string | null;
      appointment_type: 'consultation' | 'fitting' | 'pickup';
      requested_date: string;
      appointment_status: string;
      source_channel: string;
    }>();

  if (!appt) {
    return { ok: false as const, status: 404, error: 'Appointment not found.' };
  }

  const ts = nowIso();
  const confirmedDate = input.confirmedDate ?? appt.requested_date;
  const orderId = input.relatedOrderId !== undefined ? input.relatedOrderId : appt.related_order_id;

  if (orderId) {
    const ord = await env.DB
      .prepare(`SELECT id, client_id FROM orders WHERE id = ?`)
      .bind(orderId)
      .first<{ id: string; client_id: string | null }>();
    if (!ord || ord.client_id !== appt.client_id) {
      return { ok: false as const, status: 400, error: 'Linked order does not belong to this client.' };
    }
  }

  await env.DB
    .prepare(
      `UPDATE appointments
       SET confirmed_date = ?, related_order_id = ?, appointment_status = 'confirmed',
           reminder_status = 'sent_simulated', owner_notes = COALESCE(?, owner_notes), updated_at = ?
       WHERE id = ?`
    )
    .bind(confirmedDate, orderId ?? null, input.ownerNotes ?? null, ts, appt.id)
    .run();

  let fittingId: string | null = null;
  if (appt.appointment_type === 'fitting' && orderId) {
    const existingFitting = await env.DB
      .prepare(`SELECT id FROM fittings WHERE appointment_id = ?`)
      .bind(appt.id)
      .first<{ id: string }>();

    if (existingFitting) {
      fittingId = existingFitting.id;
      await env.DB
        .prepare(`UPDATE fittings SET fitting_date = ?, fitting_status = 'scheduled', updated_at = ? WHERE id = ?`)
        .bind(confirmedDate, ts, fittingId)
        .run();
    } else {
      fittingId = newUuid();
      await env.DB
        .prepare(
          `INSERT INTO fittings (
             id, fitting_code, client_id, related_order_id, appointment_id,
             fitting_date, fitting_status, approval_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'scheduled', 'pending', ?, ?)`
        )
        .bind(fittingId, await generateFittingCode(env.DB), appt.client_id, orderId, appt.id, confirmedDate, ts, ts)
        .run();
    }
    await syncFittingToSheets(env, fittingId);
  }

  await recordAttributionEvent(env.DB, {
    eventType: 'appointment_confirmed',
    clientId: appt.client_id,
    orderId: orderId ?? null,
    acquisitionSource: appt.source_channel,
    metadata: { appointmentCode: appt.appointment_code, appointmentType: appt.appointment_type },
  });

  await syncAppointmentToSheets(env, appt.id);

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: input.ownerId,
    action: 'appointment_confirmed',
    entityType: 'appointment',
    entityId: appt.id,
    details: { confirmedDate, relatedOrderId: orderId, fittingId },
  });

  const updated = await env.DB.prepare(`SELECT * FROM appointments WHERE id = ?`).bind(appt.id).first();
  return { ok: true as const, appointment: updated, fittingId };
}
