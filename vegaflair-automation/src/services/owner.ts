import type { ClientRow, Env, OrderRow, OrderStage } from '../types.js';
import { ORDER_STAGES } from '../types.js';
import {
  generateAppointmentCode,
  generateCommunicationCode,
  generateFittingCode,
  generateLeadCode,
  generateOrderCode,
  newUuid,
  nowIso,
  recordAuditLog,
} from '../utils/ids.js';
import { normalizeName, normalizeNigerianPhone } from '../utils/phone.js';
import { normalizeAcquisitionSource, recordAttributionEvent } from './attribution.js';
import {
  syncAppointmentToSheets,
  syncClientToSheets,
  syncCommunicationToSheets,
  syncFittingToSheets,
  syncLeadToSheets,
  syncOrderToSheets,
  syncPreferencesToSheets,
} from './sheets.js';

/**
 * OWNER ACTION 01: Find Client (fast, intelligent search by name, Client ID, or WhatsApp phone)
 */
export async function searchClientsForOwner(env: Env, query: string) {
  const q = query.trim();
  if (!q) {
    const recent = await env.DB
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM orders o WHERE o.client_id = c.id AND o.production_status != 'cancelled') as order_count,
                (SELECT COUNT(*) FROM measurements m WHERE m.client_id = c.id AND m.verification_status = 'approved') as measurement_count
         FROM clients c
         ORDER BY c.updated_at DESC
         LIMIT 25`
      )
      .all<Record<string, unknown>>();
    return recent.results;
  }

  const normQ = normalizeName(q);
  const phoneTry = normalizeNigerianPhone(q);
  const digitsOnly = q.replace(/\D/g, '');
  const likeTerm = `%${q.toLowerCase()}%`;
  const likeNorm = `%${normQ}%`;
  const likeDigits = digitsOnly.length >= 4 ? `%${digitsOnly}%` : '__no_digit_match__';

  const res = await env.DB
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM orders o WHERE o.client_id = c.id AND o.production_status != 'cancelled') as order_count,
              (SELECT COUNT(*) FROM measurements m WHERE m.client_id = c.id AND m.verification_status = 'approved') as measurement_count
       FROM clients c
       WHERE LOWER(c.client_code) LIKE ?
          OR LOWER(c.full_name) LIKE ?
          OR c.normalized_name LIKE ?
          OR COALESCE(c.whatsapp_phone_e164, '') = ?
          OR COALESCE(c.whatsapp_phone_e164, '') LIKE ?
          OR COALESCE(LOWER(c.email), '') LIKE ?
       ORDER BY
         CASE
           WHEN UPPER(c.client_code) = UPPER(?) THEN 0
           WHEN COALESCE(c.whatsapp_phone_e164, '') = ? THEN 1
           ELSE 2
         END,
         c.updated_at DESC
       LIMIT 30`
    )
    .bind(
      likeTerm,
      likeTerm,
      likeNorm,
      phoneTry.e164 ?? '__none__',
      likeDigits,
      likeTerm,
      q,
      phoneTry.e164 ?? '__none__'
    )
    .all<Record<string, unknown>>();

  return res.results;
}

/**
 * Full contextual client dossier for the Owner (NEVER exposed to customers!)
 */
export async function getOwnerClientProfile(env: Env, clientIdOrCode: string) {
  const client = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ? OR UPPER(client_code) = UPPER(?)`)
    .bind(clientIdOrCode, clientIdOrCode)
    .first<ClientRow>();

  if (!client) return null;

  const [orders, measurements, preferences, appointments, fittings, leads, communications, conversations, documents, claims] =
    await Promise.all([
      env.DB.prepare(`SELECT * FROM orders WHERE client_id = ? ORDER BY created_at DESC`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM measurements WHERE client_id = ? ORDER BY version_number DESC`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM client_preferences WHERE client_id = ?`).bind(client.id).first(),
      env.DB.prepare(`SELECT * FROM appointments WHERE client_id = ? ORDER BY requested_date DESC`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM fittings WHERE client_id = ? ORDER BY fitting_date DESC`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM leads WHERE client_id = ? ORDER BY enquiry_date DESC`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM communications WHERE client_id = ? ORDER BY event_timestamp DESC LIMIT 30`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM whatsapp_conversations WHERE client_id = ? ORDER BY updated_at DESC LIMIT 15`).bind(client.id).all(),
      env.DB.prepare(`SELECT * FROM documents WHERE client_id = ? OR proposed_client_id = ? ORDER BY created_at DESC LIMIT 15`).bind(client.id, client.id).all(),
      env.DB.prepare(`SELECT id, state, claimant_phone_e164, receiving_wa_id, expires_at, created_at FROM client_claims WHERE client_id = ? ORDER BY created_at DESC LIMIT 10`).bind(client.id).all(),
    ]);

  return {
    client,
    orderCount: orders.results.filter((o) => (o as unknown as OrderRow).production_status !== 'cancelled').length,
    orders: orders.results,
    measurements: measurements.results,
    preferences: preferences ?? null,
    appointments: appointments.results,
    fittings: fittings.results,
    leads: leads.results,
    communications: communications.results,
    conversations: conversations.results,
    documents: documents.results,
    claims: claims.results,
  };
}

/**
 * OWNER ACTION 02: Update Order (supports WhatsApp, Shopify, and Atelier Direct orders cleanly)
 */
export async function updateOrderForOwner(
  env: Env,
  input: {
    orderId: string;
    ownerId: string;
    productionStatus?: OrderStage;
    expectedDate?: string | null;
    internalNotes?: string | null;
    resolveClientId?: string | null;
  }
) {
  const order = await env.DB
    .prepare(`SELECT * FROM orders WHERE id = ? OR UPPER(order_code) = UPPER(?)`)
    .bind(input.orderId, input.orderId)
    .first<OrderRow>();

  if (!order) {
    return { ok: false as const, status: 404, error: 'Order not found.' };
  }

  if (input.productionStatus && !(ORDER_STAGES as readonly string[]).includes(input.productionStatus)) {
    return { ok: false as const, status: 400, error: `Invalid production stage: ${input.productionStatus}` };
  }

  const ts = nowIso();
  const nextStatus = input.productionStatus ?? order.production_status;
  let nextClientId = order.client_id;
  let nextUnresolvedFlag = order.unresolved_client_flag;

  if (input.resolveClientId) {
    const c = await env.DB.prepare(`SELECT id FROM clients WHERE id = ?`).bind(input.resolveClientId).first<{ id: string }>();
    if (!c) {
      return { ok: false as const, status: 404, error: 'Selected client for order resolution was not found.' };
    }
    nextClientId = c.id;
    nextUnresolvedFlag = 0;
  }

  await env.DB
    .prepare(
      `UPDATE orders
       SET production_status = ?,
           expected_date = COALESCE(?, expected_date),
           internal_notes = COALESCE(?, internal_notes),
           client_id = ?,
           unresolved_client_flag = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .bind(
      nextStatus,
      input.expectedDate !== undefined ? input.expectedDate : null,
      input.internalNotes !== undefined ? input.internalNotes : null,
      nextClientId,
      nextUnresolvedFlag,
      ts,
      order.id
    )
    .run();

  if (nextStatus === 'completed' && order.production_status !== 'completed') {
    await recordAttributionEvent(env.DB, {
      eventType: 'order_completed',
      clientId: nextClientId,
      orderId: order.id,
      acquisitionSource: order.first_acquisition_source,
      orderChannel: order.order_channel,
    });
  }

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: input.ownerId,
    action: 'order_updated',
    entityType: 'order',
    entityId: order.id,
    details: {
      orderCode: order.order_code,
      previousStatus: order.production_status,
      newStatus: nextStatus,
      resolvedClientId: input.resolveClientId ?? null,
    },
  });

  await syncOrderToSheets(env, order.id);

  const updated = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(order.id).first<OrderRow>();
  return { ok: true as const, order: updated! };
}

/**
 * Contextual Owner Actions from a Client Profile
 */
export async function createDirectAtelierOrder(
  env: Env,
  input: {
    clientId: string;
    ownerId: string;
    garmentCategory: string;
    garmentDescription?: string;
    fabric?: string;
    color?: string;
    occasion?: string;
    expectedDate?: string;
    internalNotes?: string;
  }
) {
  const client = await env.DB.prepare(`SELECT * FROM clients WHERE id = ?`).bind(input.clientId).first<ClientRow>();
  if (!client) return { ok: false as const, status: 404, error: 'Client not found.' };

  const ts = nowIso();
  const orderId = newUuid();
  const orderCode = await generateOrderCode(env.DB);
  const priorOrders = await env.DB
    .prepare(`SELECT COUNT(*) as cnt FROM orders WHERE client_id = ? AND production_status != 'cancelled'`)
    .bind(client.id)
    .first<{ cnt: number }>();

  await env.DB
    .prepare(
      `INSERT INTO orders (
         id, order_code, client_id, order_channel, garment_category, garment_description,
         fabric, color, occasion, order_date, expected_date, production_status,
         unresolved_client_flag, first_acquisition_source, last_acquisition_source,
         campaign_id, internal_notes, created_at, updated_at
       ) VALUES (?, ?, ?, 'atelier_direct', ?, ?, ?, ?, ?, ?, ?, 'confirmed', 0, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      orderCode,
      client.id,
      input.garmentCategory.trim(),
      input.garmentDescription?.trim() || null,
      input.fabric?.trim() || null,
      input.color?.trim() || null,
      input.occasion?.trim() || null,
      ts,
      input.expectedDate?.trim() || null,
      client.first_acquisition_source,
      client.last_acquisition_source,
      client.campaign_id,
      input.internalNotes?.trim() || null,
      ts,
      ts
    )
    .run();

  await recordAttributionEvent(env.DB, {
    eventType: 'order_created',
    clientId: client.id,
    orderId,
    acquisitionSource: client.first_acquisition_source,
    orderChannel: 'atelier_direct',
  });
  if ((priorOrders?.cnt ?? 0) >= 1) {
    await recordAttributionEvent(env.DB, {
      eventType: 'returning_customer_order',
      clientId: client.id,
      orderId,
      acquisitionSource: client.first_acquisition_source,
      orderChannel: 'atelier_direct',
    });
  }

  await syncOrderToSheets(env, orderId);
  const order = await env.DB.prepare(`SELECT * FROM orders WHERE id = ?`).bind(orderId).first<OrderRow>();
  return { ok: true as const, order: order! };
}

export async function upsertClientPreferences(
  env: Env,
  input: {
    clientId: string;
    ownerId: string;
    preferredColors?: string;
    preferredFabrics?: string;
    preferredSilhouettes?: string;
    clothingInterests?: string;
    fitPreferences?: string;
    preferredStyles?: string;
    designNotes?: string;
  }
) {
  const ts = nowIso();
  const id = newUuid();
  await env.DB
    .prepare(
      `INSERT INTO client_preferences (
         id, client_id, preferred_colors, preferred_fabrics, preferred_silhouettes,
         clothing_interests, fit_preferences, preferred_styles, design_notes, recorded_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         preferred_colors = excluded.preferred_colors,
         preferred_fabrics = excluded.preferred_fabrics,
         preferred_silhouettes = excluded.preferred_silhouettes,
         clothing_interests = excluded.clothing_interests,
         fit_preferences = excluded.fit_preferences,
         preferred_styles = excluded.preferred_styles,
         design_notes = excluded.design_notes,
         updated_at = excluded.updated_at`
    )
    .bind(
      id,
      input.clientId,
      input.preferredColors ?? null,
      input.preferredFabrics ?? null,
      input.preferredSilhouettes ?? null,
      input.clothingInterests ?? null,
      input.fitPreferences ?? null,
      input.preferredStyles ?? null,
      input.designNotes ?? null,
      ts,
      ts
    )
    .run();

  await syncPreferencesToSheets(env, input.clientId);
  const prefs = await env.DB.prepare(`SELECT * FROM client_preferences WHERE client_id = ?`).bind(input.clientId).first();
  return { ok: true as const, preferences: prefs };
}

export async function recordOwnerFitting(
  env: Env,
  input: {
    clientId: string;
    relatedOrderId: string;
    ownerId: string;
    fittingDate: string;
    fittingStatus: 'scheduled' | 'in_progress' | 'alterations_needed' | 'approved' | 'completed' | 'cancelled';
    alterationNotes?: string;
    outcome?: string;
    approvalStatus?: 'pending' | 'approved' | 'needs_alteration';
    followUpDate?: string;
  }
) {
  const ord = await env.DB
    .prepare(`SELECT id, client_id FROM orders WHERE id = ?`)
    .bind(input.relatedOrderId)
    .first<{ id: string; client_id: string | null }>();
  if (!ord || ord.client_id !== input.clientId) {
    return { ok: false as const, status: 400, error: 'Fitting must reference an existing order belonging to this client.' };
  }

  const ts = nowIso();
  const fittingId = newUuid();
  const fittingCode = await generateFittingCode(env.DB);
  const completedAt = input.fittingStatus === 'completed' || input.fittingStatus === 'approved' ? ts : null;

  await env.DB
    .prepare(
      `INSERT INTO fittings (
         id, fitting_code, client_id, related_order_id, fitting_date,
         fitting_status, alteration_notes, outcome, approval_status, follow_up_date,
         completed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      fittingId,
      fittingCode,
      input.clientId,
      input.relatedOrderId,
      input.fittingDate,
      input.fittingStatus,
      input.alterationNotes ?? null,
      input.outcome ?? null,
      input.approvalStatus ?? (input.fittingStatus === 'approved' ? 'approved' : 'pending'),
      input.followUpDate ?? null,
      completedAt,
      ts,
      ts
    )
    .run();

  await syncFittingToSheets(env, fittingId);
  const fitting = await env.DB.prepare(`SELECT * FROM fittings WHERE id = ?`).bind(fittingId).first();
  return { ok: true as const, fitting };
}

export async function createOrUpdateLeadForOwner(
  env: Env,
  input: {
    clientId: string;
    ownerId: string;
    clothingInterest?: string;
    occasion?: string;
    eventDate?: string;
    acquisitionSource?: string;
    leadStatus?: string;
    consultationStatus?: string;
    followUpStatus?: string;
    followUpDueAt?: string;
    notes?: string;
  }
) {
  const ts = nowIso();
  const leadId = newUuid();
  const leadCode = await generateLeadCode(env.DB);
  const acq = normalizeAcquisitionSource(input.acquisitionSource);

  await env.DB
    .prepare(
      `INSERT INTO leads (
         id, lead_code, client_id, enquiry_date, clothing_interest, occasion, event_date,
         acquisition_source, contact_permission, lead_status, consultation_status,
         follow_up_status, follow_up_due_at, conversion_status, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'open', ?, ?, ?)`
    )
    .bind(
      leadId,
      leadCode,
      input.clientId,
      ts,
      input.clothingInterest ?? null,
      input.occasion ?? null,
      input.eventDate ?? null,
      acq,
      input.leadStatus ?? 'contacted',
      input.consultationStatus ?? 'in_progress',
      input.followUpStatus ?? 'pending',
      input.followUpDueAt ?? null,
      input.notes ?? null,
      ts,
      ts
    )
    .run();

  const commId = newUuid();
  await env.DB
    .prepare(
      `INSERT INTO communications (
         id, communication_code, client_id, channel, conversation_type, event_timestamp,
         direction, delivery_status, consultation_outcome, follow_up_required, next_action, summary, created_at
       ) VALUES (?, ?, ?, 'atelier_note', 'consultation_update', ?, 'internal', 'recorded', ?, ?, ?, ?, ?)`
    )
    .bind(
      commId,
      await generateCommunicationCode(env.DB),
      input.clientId,
      ts,
      input.consultationStatus ?? 'in_progress',
      input.followUpStatus === 'pending' ? 1 : 0,
      input.notes ?? 'Owner updated consultation/lead',
      input.notes ?? `Lead ${leadCode} logged`,
      ts
    )
    .run();

  await syncLeadToSheets(env, leadId);
  await syncCommunicationToSheets(env, commId);

  const lead = await env.DB.prepare(`SELECT * FROM leads WHERE id = ?`).bind(leadId).first();
  return { ok: true as const, lead };
}

export async function createOwnerAppointment(
  env: Env,
  input: {
    clientId: string;
    ownerId: string;
    appointmentType: 'consultation' | 'fitting' | 'pickup';
    requestedDate: string;
    confirmedDate?: string;
    relatedOrderId?: string | null;
    ownerNotes?: string;
  }
) {
  const ts = nowIso();
  const apptId = newUuid();
  const apptCode = await generateAppointmentCode(env.DB);
  const status = input.confirmedDate ? 'confirmed' : 'requested';

  await env.DB
    .prepare(
      `INSERT INTO appointments (
         id, appointment_code, client_id, related_order_id, appointment_type,
         requested_date, confirmed_date, appointment_status, source_channel,
         reminder_status, owner_notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner_atelier', ?, ?, ?, ?)`
    )
    .bind(
      apptId,
      apptCode,
      input.clientId,
      input.relatedOrderId ?? null,
      input.appointmentType,
      input.requestedDate,
      input.confirmedDate ?? null,
      status,
      status === 'confirmed' ? 'sent_simulated' : 'pending',
      input.ownerNotes ?? null,
      ts,
      ts
    )
    .run();

  await syncAppointmentToSheets(env, apptId);
  const appt = await env.DB.prepare(`SELECT * FROM appointments WHERE id = ?`).bind(apptId).first();
  return { ok: true as const, appointment: appt };
}

export async function resolveClientReviewForOwner(
  env: Env,
  input: {
    clientId: string;
    ownerId: string;
    newWhatsappPhone?: string;
    activateAccount?: boolean;
    resolutionNotes?: string;
  }
) {
  const client = await env.DB.prepare(`SELECT * FROM clients WHERE id = ?`).bind(input.clientId).first<ClientRow>();
  if (!client) return { ok: false as const, status: 404, error: 'Client not found.' };

  const ts = nowIso();
  let phoneE164 = client.whatsapp_phone_e164;
  if (input.newWhatsappPhone) {
    const norm = normalizeNigerianPhone(input.newWhatsappPhone);
    if (!norm.valid || !norm.e164) {
      return { ok: false as const, status: 400, error: norm.reason ?? 'Invalid WhatsApp number' };
    }
    phoneE164 = norm.e164;
    await env.DB
      .prepare(
        `INSERT INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
         VALUES (?, ?, 'whatsapp', ?, 1, 1, ?)
         ON CONFLICT(client_id, contact_type, contact_value) DO UPDATE SET is_primary = 1, is_verified = 1`
      )
      .bind(newUuid(), client.id, phoneE164, ts)
      .run();
  }

  const nextState = input.activateAccount ? 'active' : client.account_state === 'review_required' ? 'unclaimed' : client.account_state;
  await env.DB
    .prepare(
      `UPDATE clients
       SET whatsapp_phone_e164 = ?, account_state = ?, review_reason = NULL, updated_at = ?
       WHERE id = ?`
    )
    .bind(phoneE164, nextState, ts, client.id)
    .run();

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: input.ownerId,
    action: 'client_review_resolved',
    entityType: 'client',
    entityId: client.id,
    details: { nextState, phoneE164, notes: input.resolutionNotes },
  });

  await syncClientToSheets(env, client.id);
  const updated = await env.DB.prepare(`SELECT * FROM clients WHERE id = ?`).bind(client.id).first<ClientRow>();
  return { ok: true as const, client: updated! };
}
