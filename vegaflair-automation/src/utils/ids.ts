import type { D1Database } from '@cloudflare/workers-types';

export function newUuid(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

async function nextSequence(db: D1Database, key: string): Promise<number> {
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO id_sequences (sequence_key, current_value, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(sequence_key) DO UPDATE SET
         current_value = current_value + 1,
         updated_at = excluded.updated_at`
    )
    .bind(key, ts)
    .run();

  const row = await db
    .prepare(`SELECT current_value FROM id_sequences WHERE sequence_key = ?`)
    .bind(key)
    .first<{ current_value: number }>();

  if (!row) {
    throw new Error(`Failed to allocate sequence for ${key}`);
  }
  return row.current_value;
}

export async function generateClientCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'client');
  return `VGF-C-${String(n).padStart(5, '0')}`;
}

export async function generateOrderCode(db: D1Database, year = new Date().getUTCFullYear()): Promise<string> {
  const n = await nextSequence(db, `order_${year}`);
  return `VGF-O-${year}-${String(n).padStart(4, '0')}`;
}

export async function generateLeadCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'lead');
  return `VGF-L-${String(n).padStart(5, '0')}`;
}

export async function generateAppointmentCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'appointment');
  return `VGF-A-${String(n).padStart(5, '0')}`;
}

export async function generateFittingCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'fitting');
  return `VGF-F-${String(n).padStart(5, '0')}`;
}

export async function generateMeasurementCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'measurement');
  return `VGF-M-${String(n).padStart(5, '0')}`;
}

export async function generateCommunicationCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'communication');
  return `VGF-COM-${String(n).padStart(5, '0')}`;
}

export async function generateDocumentCode(db: D1Database): Promise<string> {
  const n = await nextSequence(db, 'document');
  return `VGF-DOC-${String(n).padStart(5, '0')}`;
}

export async function generateInteractionRef(db: D1Database, year = new Date().getUTCFullYear()): Promise<string> {
  const n = await nextSequence(db, `wa_interaction_${year}`);
  return `VGF-WA-${year}-${String(n).padStart(4, '0')}`;
}

export async function generateBackupCode(db: D1Database, year = new Date().getUTCFullYear()): Promise<string> {
  const n = await nextSequence(db, `backup_${year}`);
  return `VGF-BKP-${year}-${String(n).padStart(4, '0')}`;
}

export async function recordAuditLog(
  db: D1Database,
  params: {
    actorType: string;
    actorId: string;
    action: string;
    entityType: string;
    entityId: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      newUuid(),
      params.actorType,
      params.actorId,
      params.action,
      params.entityType,
      params.entityId,
      params.details ? JSON.stringify(params.details) : null,
      nowIso()
    )
    .run();
}
