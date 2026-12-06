import type { Env } from '../types.js';
import { resolveBackupStore } from '../adapters/storage.js';
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../utils/crypto.js';
import { generateBackupCode, newUuid, nowIso, recordAuditLog } from '../utils/ids.js';
import { resolveBackupEncryptionKey } from '../utils/security.js';

const SNAPSHOT_TABLES = [
  'clients',
  'client_contacts',
  'client_identities',
  'leads',
  'orders',
  'appointments',
  'fittings',
  'measurements',
  'client_preferences',
  'communications',
  'attribution_events',
  'sheets_projection',
] as const;

export interface BackupSnapshotPayload {
  schemaVersion: string;
  backupCode: string;
  createdAt: string;
  createdBy: string;
  adapter: string;
  tables: Record<string, Array<Record<string, unknown>>>;
}

/**
 * Generates an AES-256-GCM encrypted, versioned, checksum-verified cold backup snapshot.
 * Never overwrites prior snapshots (versioned object keys).
 * Uses private Cloudflare R2 when bound, or explicitly labeled Local Encrypted R2 Simulator.
 */
export async function createEncryptedBackupSnapshot(env: Env, actorId: string) {
  const store = resolveBackupStore(env);
  const keyRes = resolveBackupEncryptionKey(env);
  if (!keyRes.ok) {
    return { ok: false as const, status: keyRes.status, error: keyRes.error };
  }
  const encKey = keyRes.key;
  const ts = nowIso();
  const backupId = newUuid();
  const backupCode = await generateBackupCode(env.DB);
  const safeTs = ts.replace(/[:.]/g, '-');
  const objectKey = `snapshots/${safeTs}_${backupCode}.enc.bin`;

  try {
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    const recordCounts: Record<string, number> = {};

    for (const table of SNAPSHOT_TABLES) {
      const res = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
      tables[table] = res.results;
      recordCounts[table] = res.results.length;
    }

    const payload: BackupSnapshotPayload = {
      schemaVersion: '1.0',
      backupCode,
      createdAt: ts,
      createdBy: actorId,
      adapter: store.mode,
      tables,
    };

    const plaintext = JSON.stringify(payload);
    const checksum = await sha256Hex(plaintext);
    const { ciphertext, ivHex } = await encryptAesGcm(plaintext, encKey);

    await store.put(objectKey, ciphertext, {
      backupCode,
      checksumSha256: checksum,
      encryptionAlg: 'AES-256-GCM',
    });

    await env.DB
      .prepare(
        `INSERT INTO backup_manifests (
           id, backup_code, adapter, object_key, encryption_alg, iv_hex,
           checksum_sha256, record_counts_json, size_bytes, status, created_by, created_at
         ) VALUES (?, ?, ?, ?, 'AES-256-GCM', ?, ?, ?, ?, 'completed', ?, ?)`
      )
      .bind(
        backupId,
        backupCode,
        store.mode,
        objectKey,
        ivHex,
        checksum,
        JSON.stringify(recordCounts),
        ciphertext.byteLength,
        actorId,
        ts
      )
      .run();

    await recordAuditLog(env.DB, {
      actorType: 'owner',
      actorId,
      action: 'cold_backup_created',
      entityType: 'backup_manifest',
      entityId: backupId,
      details: { backupCode, adapter: store.mode, objectKey, recordCounts },
    });

    return {
      ok: true as const,
      manifest: {
        id: backupId,
        backupCode,
        adapter: store.mode,
        adapterLabel:
          store.mode === 'cloudflare_r2'
            ? 'Private Cloudflare R2 Bucket'
            : 'Simulated Local Encrypted R2 Cold Backup (not yet uploaded to live Cloudflare R2)',
        objectKey,
        encryptionAlg: 'AES-256-GCM',
        checksumSha256: checksum,
        recordCounts,
        sizeBytes: ciphertext.byteLength,
        status: 'completed',
        createdAt: ts,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await env.DB
      .prepare(
        `INSERT INTO backup_manifests (
           id, backup_code, adapter, object_key, encryption_alg, iv_hex,
           checksum_sha256, record_counts_json, size_bytes, status, error_message, created_by, created_at
         ) VALUES (?, ?, ?, ?, 'AES-256-GCM', '', '', '{}', 0, 'failed', ?, ?, ?)`
      )
      .bind(backupId, backupCode, store.mode, objectKey, msg, actorId, ts)
      .run();

    return { ok: false as const, status: 500, error: `Backup failed: ${msg}` };
  }
}

export async function verifyBackupIntegrity(env: Env, backupId: string) {
  const manifest = await env.DB
    .prepare(`SELECT * FROM backup_manifests WHERE id = ? OR backup_code = ?`)
    .bind(backupId, backupId)
    .first<{
      id: string;
      backup_code: string;
      adapter: string;
      object_key: string;
      iv_hex: string;
      checksum_sha256: string;
      record_counts_json: string;
      status: string;
    }>();

  if (!manifest) {
    return { ok: false as const, status: 404, error: 'Backup manifest not found.' };
  }

  const store = resolveBackupStore(env);
  const encryptedBytes = await store.get(manifest.object_key);
  if (!encryptedBytes) {
    return { ok: false as const, status: 404, error: 'Encrypted backup object missing from cold storage.' };
  }

  try {
    const keyRes = resolveBackupEncryptionKey(env);
    if (!keyRes.ok) {
      return { ok: false as const, status: keyRes.status, error: keyRes.error };
    }
    const encKey = keyRes.key;
    const decryptedText = await decryptAesGcm(encryptedBytes, manifest.iv_hex, encKey);
    const actualChecksum = await sha256Hex(decryptedText);

    if (actualChecksum !== manifest.checksum_sha256) {
      return {
        ok: false as const,
        status: 422,
        error: 'Backup integrity check FAILED: SHA-256 checksum mismatch!',
      };
    }

    const parsed = JSON.parse(decryptedText) as BackupSnapshotPayload;
    const verifiedAt = nowIso();
    await env.DB
      .prepare(`UPDATE backup_manifests SET status = 'verified', verified_at = ? WHERE id = ?`)
      .bind(verifiedAt, manifest.id)
      .run();

    return {
      ok: true as const,
      verified: true,
      backupCode: manifest.backup_code,
      checksumSha256: actualChecksum,
      verifiedAt,
      snapshot: parsed,
    };
  } catch (err) {
    return {
      ok: false as const,
      status: 422,
      error: `Decryption or integrity check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Restores projected Google Sheets records (and optionally missing client/order rows) from an earlier verified snapshot.
 * Owner-only action! Never deletes historical backup snapshots during restoration.
 */
export async function restoreSheetsProjectionFromBackup(
  env: Env,
  backupId: string,
  ownerId: string,
  options?: { sectionFilter?: string }
) {
  const verified = await verifyBackupIntegrity(env, backupId);
  if (!verified.ok) {
    return verified;
  }

  const rows = (verified.snapshot.tables.sheets_projection ?? []) as Array<{
    section: string;
    entity_id: string;
    row_json: string;
    updated_at: string;
  }>;

  let restoredCount = 0;
  for (const r of rows) {
    if (options?.sectionFilter && r.section !== options.sectionFilter) continue;
    await env.DB
      .prepare(
        `INSERT INTO sheets_projection (section, entity_id, row_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(section, entity_id) DO UPDATE SET
           row_json = excluded.row_json,
           updated_at = excluded.updated_at`
      )
      .bind(r.section, r.entity_id, r.row_json, r.updated_at)
      .run();
    restoredCount++;
  }

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: ownerId,
    action: 'sheets_projection_restored_from_backup',
    entityType: 'backup_manifest',
    entityId: backupId,
    details: { backupCode: verified.backupCode, restoredCount, sectionFilter: options?.sectionFilter ?? 'all' },
  });

  return {
    ok: true as const,
    backupCode: verified.backupCode,
    restoredCount,
    message: `Restored ${restoredCount} projected spreadsheet record(s) from encrypted snapshot ${verified.backupCode}.`,
  };
}

export async function listBackupManifests(env: Env) {
  const res = await env.DB
    .prepare(`SELECT * FROM backup_manifests ORDER BY created_at DESC LIMIT 30`)
    .all<Record<string, unknown>>();
  return res.results.map((r) => ({
    ...r,
    record_counts: r.record_counts_json ? JSON.parse(String(r.record_counts_json)) : {},
    adapter_label:
      r.adapter === 'cloudflare_r2'
        ? 'Private Cloudflare R2 Bucket'
        : 'Local Encrypted R2 Simulator (prototype)',
  }));
}
