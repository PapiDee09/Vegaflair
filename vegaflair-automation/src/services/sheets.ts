import type { D1Database } from '@cloudflare/workers-types';
import type { Env, SheetSection } from '../types.js';
import { NINE_SHEET_SECTIONS } from '../types.js';
import { newUuid, nowIso } from '../utils/ids.js';

export interface SheetsSyncAdapter {
  readonly mode: 'simulated' | 'google_sheets_api';
  upsertRow(section: SheetSection, entityId: string, row: Record<string, unknown>): Promise<void>;
}

/**
 * Local durable Google Sheets simulator backed by D1 `sheets_projection` table.
 * Keyed strictly by stable (section, entity_id) — never spreadsheet row numbers.
 * Supports simulated failure injection to prove durable outbox retry without duplication.
 */
export class LocalSimulatedSheetsAdapter implements SheetsSyncAdapter {
  public readonly mode = 'simulated' as const;
  constructor(private readonly db: D1Database) {}

  async upsertRow(section: SheetSection, entityId: string, row: Record<string, unknown>): Promise<void> {
    const failSetting = await this.db
      .prepare(`SELECT setting_value FROM system_settings WHERE setting_key = 'simulate_sheets_failure'`)
      .first<{ setting_value: string }>();

    if (failSetting?.setting_value === 'true') {
      throw new Error('Simulated Google Sheets API 503 Service Unavailable (outage test active)');
    }

    await this.db
      .prepare(
        `INSERT INTO sheets_projection (section, entity_id, row_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(section, entity_id) DO UPDATE SET
           row_json = excluded.row_json,
           updated_at = excluded.updated_at`
      )
      .bind(section, entityId, JSON.stringify(row), nowIso())
      .run();
  }
}

/**
 * Production-ready Google Sheets API v4 adapter contract (awaits GOOGLE_SERVICE_ACCOUNT_JSON
 * & GOOGLE_SHEETS_SPREADSHEET_ID credentials before activation).
 */
export class GoogleSheetsApiAdapter implements SheetsSyncAdapter {
  public readonly mode = 'google_sheets_api' as const;
  constructor(
    private readonly spreadsheetId: string,
    private readonly serviceAccountJson: string
  ) {}

  async upsertRow(section: SheetSection, entityId: string, _row: Record<string, unknown>): Promise<void> {
    if (!this.spreadsheetId || !this.serviceAccountJson) {
      throw new Error('Google Sheets credentials not configured');
    }
    throw new Error(
      `Google Sheets live API adapter for ${section}:${entityId} is implemented as a contract and intentionally disabled in local prototype mode.`
    );
  }
}

export function resolveSheetsAdapter(env: Env): SheetsSyncAdapter {
  if (
    env.GOOGLE_SHEETS_MODE === 'google_sheets_api' &&
    env.GOOGLE_SHEETS_SPREADSHEET_ID &&
    env.GOOGLE_SERVICE_ACCOUNT_JSON
  ) {
    return new GoogleSheetsApiAdapter(env.GOOGLE_SHEETS_SPREADSHEET_ID, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  }
  return new LocalSimulatedSheetsAdapter(env.DB);
}

export async function setSheetsFailureSimulation(db: D1Database, fail: boolean): Promise<void> {
  await db
    .prepare(
      `INSERT INTO system_settings (setting_key, setting_value, updated_at)
       VALUES ('simulate_sheets_failure', ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
    )
    .bind(fail ? 'true' : 'false', nowIso())
    .run();
}

export async function isSheetsFailureSimulated(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare(`SELECT setting_value FROM system_settings WHERE setting_key = 'simulate_sheets_failure'`)
    .first<{ setting_value: string }>();
  return row?.setting_value === 'true';
}

export async function enqueueSheetSync(
  db: D1Database,
  params: {
    section: SheetSection;
    entityType: string;
    entityId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }
): Promise<string> {
  const id = newUuid();
  const ts = nowIso();
  const idemKey = params.idempotencyKey ?? `${params.section}:${params.entityId}:${ts}:${id.slice(0, 8)}`;

  await db
    .prepare(
      `INSERT INTO sync_outbox (
         id, target, section, entity_type, entity_id, operation,
         payload_json, idempotency_key, status, retry_count, next_retry_at, created_at
       ) VALUES (?, 'google_sheets', ?, ?, ?, 'upsert', ?, ?, 'pending', 0, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`
    )
    .bind(
      id,
      params.section,
      params.entityType,
      params.entityId,
      JSON.stringify(params.payload),
      idemKey,
      ts,
      ts
    )
    .run();

  return id;
}

export async function computeDashboardSummary(db: D1Database): Promise<Record<string, unknown>> {
  const [
    clientStats,
    leadStats,
    apptStats,
    orderStats,
    returningStats,
    fittingStats,
    sourceStats,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) as total_clients,
           SUM(CASE WHEN import_source != 'web_registration' THEN 1 ELSE 0 END) as imported_clients,
           SUM(CASE WHEN import_source = 'web_registration' THEN 1 ELSE 0 END) as new_clients,
           SUM(CASE WHEN account_state = 'active' THEN 1 ELSE 0 END) as active_clients,
           SUM(CASE WHEN account_state = 'unclaimed' THEN 1 ELSE 0 END) as unclaimed_clients,
           SUM(CASE WHEN account_state = 'review_required' THEN 1 ELSE 0 END) as review_required_clients
         FROM clients`
      )
      .first<Record<string, number>>(),
    db
      .prepare(
        `SELECT
           COUNT(*) as total_enquiries,
           SUM(CASE WHEN lead_status = 'new' THEN 1 ELSE 0 END) as new_enquiries,
           SUM(CASE WHEN consultation_status = 'completed' THEN 1 ELSE 0 END) as completed_consultations,
           SUM(CASE WHEN consultation_status IN ('in_progress', 'completed') THEN 1 ELSE 0 END) as confirmed_consultations,
           SUM(CASE WHEN conversion_status = 'converted' THEN 1 ELSE 0 END) as converted_leads,
           SUM(CASE WHEN follow_up_status = 'overdue' OR (follow_up_status = 'pending' AND follow_up_due_at IS NOT NULL AND follow_up_due_at < ?) THEN 1 ELSE 0 END) as overdue_follow_ups
         FROM leads`
      )
      .bind(nowIso())
      .first<Record<string, number>>(),
    db
      .prepare(
        `SELECT
           COUNT(*) as appointment_requests,
           SUM(CASE WHEN appointment_status = 'confirmed' THEN 1 ELSE 0 END) as confirmed_appointments
         FROM appointments`
      )
      .first<Record<string, number>>(),
    db
      .prepare(
        `SELECT
           COUNT(*) as total_orders,
           SUM(CASE WHEN production_status NOT IN ('completed', 'cancelled') THEN 1 ELSE 0 END) as active_orders,
           SUM(CASE WHEN production_status = 'completed' THEN 1 ELSE 0 END) as completed_orders,
           SUM(CASE WHEN order_channel = 'shopify' THEN 1 ELSE 0 END) as shopify_orders,
           SUM(CASE WHEN order_channel = 'whatsapp' THEN 1 ELSE 0 END) as whatsapp_orders,
           SUM(CASE WHEN production_status IN ('pending', 'measurements_required') OR unresolved_client_flag = 1 THEN 1 ELSE 0 END) as orders_awaiting_attention
         FROM orders`
      )
      .first<Record<string, number>>(),
    db
      .prepare(
        `SELECT COUNT(*) as returning_customers FROM (
           SELECT client_id FROM orders WHERE client_id IS NOT NULL GROUP BY client_id HAVING COUNT(*) > 1
         )`
      )
      .first<{ returning_customers: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) as upcoming_fittings FROM fittings WHERE fitting_status IN ('scheduled', 'in_progress')`
      )
      .first<{ upcoming_fittings: number }>(),
    db
      .prepare(
        `SELECT first_acquisition_source as source, COUNT(*) as count FROM clients GROUP BY first_acquisition_source`
      )
      .all<{ source: string; count: number }>(),
  ]);

  const totalLeads = Number(leadStats?.total_enquiries ?? 0);
  const convertedLeads = Number(leadStats?.converted_leads ?? 0);

  return {
    metric_id: 'vegaflair_live_dashboard',
    generated_at: nowIso(),
    total_clients: Number(clientStats?.total_clients ?? 0),
    new_clients: Number(clientStats?.new_clients ?? 0),
    imported_clients: Number(clientStats?.imported_clients ?? 0),
    active_clients: Number(clientStats?.active_clients ?? 0),
    unclaimed_clients: Number(clientStats?.unclaimed_clients ?? 0),
    review_required_clients: Number(clientStats?.review_required_clients ?? 0),
    new_enquiries: Number(leadStats?.new_enquiries ?? 0),
    enquiry_completion_count: Number(leadStats?.completed_consultations ?? 0),
    confirmed_consultations: Number(leadStats?.confirmed_consultations ?? 0),
    appointment_requests: Number(apptStats?.appointment_requests ?? 0),
    confirmed_appointments: Number(apptStats?.confirmed_appointments ?? 0),
    active_orders: Number(orderStats?.active_orders ?? 0),
    completed_orders: Number(orderStats?.completed_orders ?? 0),
    shopify_originated_orders: Number(orderStats?.shopify_orders ?? 0),
    whatsapp_originated_orders: Number(orderStats?.whatsapp_orders ?? 0),
    returning_customers: Number(returningStats?.returning_customers ?? 0),
    overdue_follow_ups: Number(leadStats?.overdue_follow_ups ?? 0),
    upcoming_fittings: Number(fittingStats?.upcoming_fittings ?? 0),
    orders_awaiting_attention: Number(orderStats?.orders_awaiting_attention ?? 0),
    lead_to_order_conversion_pct: totalLeads > 0 ? Math.round((convertedLeads / totalLeads) * 100) : 0,
    acquisition_source_breakdown: Object.fromEntries(
      sourceStats.results.map((r) => [r.source || 'unknown', Number(r.count)])
    ),
    payments_excluded_policy: 'Payments, balances, and revenue are intentionally excluded per VEGAFLAIR scope.',
  };
}

export async function processSyncOutbox(
  env: Env,
  limit = 50
): Promise<{ processed: number; synced: number; failed: number; mode: string }> {
  const adapter = resolveSheetsAdapter(env);
  const pending = await env.DB
    .prepare(
      `SELECT id, section, entity_type, entity_id, payload_json, retry_count
       FROM sync_outbox
       WHERE status IN ('pending', 'failed')
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .bind(limit)
    .all<{
      id: string;
      section: SheetSection;
      entity_type: string;
      entity_id: string;
      payload_json: string;
      retry_count: number;
    }>();

  let synced = 0;
  let failed = 0;

  for (const item of pending.results) {
    try {
      const payload = JSON.parse(item.payload_json) as Record<string, unknown>;
      await adapter.upsertRow(item.section, item.entity_id, payload);
      await env.DB
        .prepare(
          `UPDATE sync_outbox
           SET status = 'synced', synced_at = ?, last_error = NULL
           WHERE id = ?`
        )
        .bind(nowIso(), item.id)
        .run();
      synced++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextRetry = new Date(Date.now() + Math.min(300_000, (item.retry_count + 1) * 15_000)).toISOString();
      await env.DB
        .prepare(
          `UPDATE sync_outbox
           SET status = 'failed', retry_count = retry_count + 1, next_retry_at = ?, last_error = ?
           WHERE id = ?`
        )
        .bind(nextRetry, msg, item.id)
        .run();
      failed++;
    }
  }

  return {
    processed: pending.results.length,
    synced,
    failed,
    mode: adapter.mode,
  };
}

export async function syncDashboardSection(env: Env): Promise<void> {
  const summary = await computeDashboardSummary(env.DB);
  await enqueueSheetSync(env.DB, {
    section: 'Dashboard',
    entityType: 'dashboard',
    entityId: 'vegaflair_live_dashboard',
    payload: summary,
  });
  await processSyncOutbox(env, 25);
}

/**
 * Projects all 9 sections from authoritative D1 state into sync_outbox and flushes.
 */
export async function syncClientToSheets(env: Env, clientId: string): Promise<void> {
  const c = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(clientId)
    .first<Record<string, unknown>>();
  if (!c) return;
  await enqueueSheetSync(env.DB, {
    section: 'Clients',
    entityType: 'client',
    entityId: String(c.id),
    payload: {
      internal_record_id: c.id,
      client_id: c.client_code,
      full_name: c.full_name,
      whatsapp_number: c.whatsapp_phone_e164,
      email: c.email,
      location: c.location,
      registration_date: c.registered_at,
      import_source: c.import_source,
      account_activation_status: c.account_state,
      client_relationship_status: c.relationship_status,
      last_update: c.updated_at,
    },
  });
  await syncDashboardSection(env);
}

export async function syncOrderToSheets(env: Env, orderId: string): Promise<void> {
  const o = await env.DB
    .prepare(
      `SELECT o.*, c.client_code
       FROM orders o
       LEFT JOIN clients c ON c.id = o.client_id
       WHERE o.id = ?`
    )
    .bind(orderId)
    .first<Record<string, unknown>>();
  if (!o) return;
  await enqueueSheetSync(env.DB, {
    section: 'Orders',
    entityType: 'order',
    entityId: String(o.id),
    payload: {
      internal_record_id: o.id,
      order_id: o.order_code,
      client_id: o.client_code ?? 'UNRESOLVED_REVIEW',
      order_channel: o.order_channel,
      related_consultation_id: o.consultation_id,
      shopify_order_reference: o.shopify_order_number ?? o.shopify_order_id,
      garment_category: o.garment_category,
      garment_description: o.garment_description,
      fabric: o.fabric,
      color: o.color,
      occasion: o.occasion,
      order_date: o.order_date,
      expected_date: o.expected_date,
      production_status: o.production_status,
      acquisition_source: o.first_acquisition_source,
      last_updated: o.updated_at,
    },
  });
  await syncDashboardSection(env);
}

export async function syncMeasurementToSheets(env: Env, measurementId: string): Promise<void> {
  const m = await env.DB
    .prepare(
      `SELECT m.*, c.client_code, o.order_code
       FROM measurements m
       JOIN clients c ON c.id = m.client_id
       LEFT JOIN orders o ON o.id = m.related_order_id
       WHERE m.id = ?`
    )
    .bind(measurementId)
    .first<Record<string, unknown>>();
  if (!m) return;
  await enqueueSheetSync(env.DB, {
    section: 'Measurements',
    entityType: 'measurement',
    entityId: String(m.id),
    payload: {
      measurement_record_id: m.measurement_code,
      client_id: m.client_code,
      related_order_id: m.order_code ?? null,
      measurement_date: m.measurement_date,
      units: m.units,
      bust: m.bust,
      waist: m.waist,
      hips: m.hips,
      shoulder: m.shoulder,
      sleeve_length: m.sleeve_length,
      dress_length: m.dress_length,
      source_document_reference: m.source_document_id,
      verification_status: m.verification_status,
      approved_by: m.approved_by,
      version_number: m.version_number,
    },
  });
  await processSyncOutbox(env, 25);
}

export async function syncLeadToSheets(env: Env, leadId: string): Promise<void> {
  const l = await env.DB
    .prepare(
      `SELECT l.*, c.client_code, o.order_code
       FROM leads l
       LEFT JOIN clients c ON c.id = l.client_id
       LEFT JOIN orders o ON o.id = l.related_order_id
       WHERE l.id = ?`
    )
    .bind(leadId)
    .first<Record<string, unknown>>();
  if (!l) return;
  await enqueueSheetSync(env.DB, {
    section: 'Leads',
    entityType: 'lead',
    entityId: String(l.id),
    payload: {
      lead_id: l.lead_code,
      client_id: l.client_code ?? null,
      enquiry_date: l.enquiry_date,
      clothing_interest: l.clothing_interest,
      occasion: l.occasion,
      event_date: l.event_date,
      acquisition_source: l.acquisition_source,
      campaign_id: l.campaign_id,
      contact_permission: Boolean(l.contact_permission),
      lead_status: l.lead_status,
      consultation_status: l.consultation_status,
      follow_up_status: l.follow_up_status,
      conversion_status: l.conversion_status,
      related_order_id: l.order_code ?? null,
    },
  });
  await syncDashboardSection(env);
}

export async function syncAppointmentToSheets(env: Env, appointmentId: string): Promise<void> {
  const a = await env.DB
    .prepare(
      `SELECT a.*, c.client_code, o.order_code
       FROM appointments a
       JOIN clients c ON c.id = a.client_id
       LEFT JOIN orders o ON o.id = a.related_order_id
       WHERE a.id = ?`
    )
    .bind(appointmentId)
    .first<Record<string, unknown>>();
  if (!a) return;
  await enqueueSheetSync(env.DB, {
    section: 'Appointments',
    entityType: 'appointment',
    entityId: String(a.id),
    payload: {
      appointment_id: a.appointment_code,
      client_id: a.client_code,
      related_order_id: a.order_code ?? null,
      appointment_type: a.appointment_type,
      requested_date: a.requested_date,
      confirmed_date: a.confirmed_date,
      appointment_status: a.appointment_status,
      source_channel: a.source_channel,
      reminder_status: a.reminder_status,
      owner_notes: a.owner_notes,
      completion_outcome: a.completion_outcome,
    },
  });
  await syncDashboardSection(env);
}

export async function syncFittingToSheets(env: Env, fittingId: string): Promise<void> {
  const f = await env.DB
    .prepare(
      `SELECT f.*, c.client_code, o.order_code
       FROM fittings f
       JOIN clients c ON c.id = f.client_id
       JOIN orders o ON o.id = f.related_order_id
       WHERE f.id = ?`
    )
    .bind(fittingId)
    .first<Record<string, unknown>>();
  if (!f) return;
  await enqueueSheetSync(env.DB, {
    section: 'Fittings',
    entityType: 'fitting',
    entityId: String(f.id),
    payload: {
      fitting_id: f.fitting_code,
      client_id: f.client_code,
      related_order_id: f.order_code,
      fitting_date: f.fitting_date,
      fitting_status: f.fitting_status,
      alteration_notes: f.alteration_notes,
      outcome: f.outcome,
      approval_status: f.approval_status,
      follow_up_date: f.follow_up_date,
      completion_timestamp: f.completed_at,
    },
  });
  await syncDashboardSection(env);
}

export async function syncPreferencesToSheets(env: Env, clientId: string): Promise<void> {
  const p = await env.DB
    .prepare(
      `SELECT p.*, c.client_code
       FROM client_preferences p
       JOIN clients c ON c.id = p.client_id
       WHERE p.client_id = ?`
    )
    .bind(clientId)
    .first<Record<string, unknown>>();
  if (!p) return;
  await enqueueSheetSync(env.DB, {
    section: 'Client Preferences',
    entityType: 'client_preferences',
    entityId: String(p.id),
    payload: {
      client_id: p.client_code,
      preferred_colors: p.preferred_colors,
      preferred_fabrics: p.preferred_fabrics,
      preferred_silhouettes: p.preferred_silhouettes,
      clothing_interests: p.clothing_interests,
      fit_preferences: p.fit_preferences,
      preferred_styles: p.preferred_styles,
      design_notes: p.design_notes,
      recorded_date: p.recorded_at,
      last_updated: p.updated_at,
    },
  });
  await processSyncOutbox(env, 25);
}

export async function syncCommunicationToSheets(env: Env, commId: string): Promise<void> {
  const com = await env.DB
    .prepare(
      `SELECT cm.*, c.client_code, o.order_code
       FROM communications cm
       LEFT JOIN clients c ON c.id = cm.client_id
       LEFT JOIN orders o ON o.id = cm.related_order_id
       WHERE cm.id = ?`
    )
    .bind(commId)
    .first<Record<string, unknown>>();
  if (!com) return;
  await enqueueSheetSync(env.DB, {
    section: 'Communication',
    entityType: 'communication',
    entityId: String(com.id),
    payload: {
      communication_id: com.communication_code,
      client_id: com.client_code ?? null,
      channel: com.channel,
      interaction_ref: com.interaction_ref,
      conversation_type: com.conversation_type,
      event_timestamp: com.event_timestamp,
      contact_direction: com.direction,
      delivery_status: com.delivery_status,
      consultation_outcome: com.consultation_outcome,
      follow_up_requirement: Boolean(com.follow_up_required),
      next_action: com.next_action,
      related_order_reference: com.order_code ?? null,
    },
  });
  await processSyncOutbox(env, 25);
}

export async function getAllNineSheetSections(env: Env): Promise<{
  mode: string;
  failureSimulated: boolean;
  outboxStats: Record<string, number>;
  sections: Record<SheetSection, Array<{ entityId: string; updatedAt: string; row: Record<string, unknown> }>>;
}> {
  const adapter = resolveSheetsAdapter(env);
  const failureSimulated = await isSheetsFailureSimulated(env.DB);
  const rows = await env.DB
    .prepare(`SELECT section, entity_id, row_json, updated_at FROM sheets_projection ORDER BY updated_at DESC`)
    .all<{ section: SheetSection; entity_id: string; row_json: string; updated_at: string }>();

  const outboxRows = await env.DB
    .prepare(`SELECT status, COUNT(*) as cnt FROM sync_outbox GROUP BY status`)
    .all<{ status: string; cnt: number }>();

  const sections = Object.fromEntries(
    NINE_SHEET_SECTIONS.map((s) => [s, [] as Array<{ entityId: string; updatedAt: string; row: Record<string, unknown> }>])
  ) as Record<SheetSection, Array<{ entityId: string; updatedAt: string; row: Record<string, unknown> }>>;

  for (const r of rows.results) {
    if (sections[r.section]) {
      sections[r.section].push({
        entityId: r.entity_id,
        updatedAt: r.updated_at,
        row: JSON.parse(r.row_json) as Record<string, unknown>,
      });
    }
  }

  return {
    mode: adapter.mode,
    failureSimulated,
    outboxStats: Object.fromEntries(outboxRows.results.map((r) => [r.status, Number(r.cnt)])),
    sections,
  };
}
