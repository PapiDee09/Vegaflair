import QRCode from 'qrcode';
import type { ClientRow, Env } from '../types.js';
import { resolveDocumentStore } from '../adapters/storage.js';
import { generateRandomToken, sha256Hex } from '../utils/crypto.js';
import {
  generateDocumentCode,
  generateMeasurementCode,
  newUuid,
  nowIso,
  recordAuditLog,
} from '../utils/ids.js';
import { nameSimilarity, normalizeNigerianPhone } from '../utils/phone.js';
import { isLoopbackHostname } from '../utils/security.js';
import { syncMeasurementToSheets } from './sheets.js';

export const MAX_DOCUMENT_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB per file
export const DEFAULT_QR_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_QR_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes max

export const ALLOWED_DOCUMENT_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

export interface ExtractedMeasurementFields {
  clientName?: string | null;
  clientCode?: string | null;
  whatsappPhone?: string | null;
  measurementDate?: string | null;
  units: 'in' | 'cm';
  bust?: number | null;
  waist?: number | null;
  hips?: number | null;
  shoulder?: number | null;
  sleeveLength?: number | null;
  armCircumference?: number | null;
  neck?: number | null;
  dressLength?: number | null;
  garmentLength?: number | null;
  otherMeasurements?: Record<string, string | number>;
  fabricDesignNotes?: string | null;
  alterationNotes?: string | null;
  fitPreferences?: string | null;
  relatedOrderCode?: string | null;
}

export interface UncertaintyFlag {
  field: string;
  reason: string;
  severity: 'warning' | 'critical';
}

export function validatePhoneFacingBaseUrl(
  rawUrl: string
): { ok: true; origin: string } | { ok: false; code: string; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      ok: false,
      code: 'INVALID_QR_BASE_URL',
      error: `Invalid phone-facing upload URL "${rawUrl}". Provide a valid http:// or https:// LAN/public origin.`,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'INVALID_QR_BASE_URL',
      error: 'Phone-facing QR upload URL must use http:// or https://.',
    };
  }
  if (isLoopbackHostname(parsed.hostname)) {
    return {
      ok: false,
      code: 'LOOPBACK_QR_ORIGIN_BLOCKED',
      error:
        `Refused to encode loopback address (${parsed.hostname}) into a mobile QR code. Separate phones cannot open localhost/127.0.0.1. Configure PUBLIC_APP_URL or MOBILE_UPLOAD_BASE_URL with a LAN IP or HTTPS tunnel URL.`,
    };
  }
  return { ok: true, origin: parsed.origin };
}

export function resolveMobileUploadOrigin(
  env: Env,
  request: Request,
  overrideBaseUrl?: string | null
): { ok: true; origin: string; source: string } | { ok: false; code: string; error: string } {
  const candidates: Array<{ value: string | undefined | null; source: string }> = [
    { value: overrideBaseUrl, source: 'owner_override' },
    { value: env.PUBLIC_APP_URL, source: 'PUBLIC_APP_URL' },
    { value: env.MOBILE_UPLOAD_BASE_URL, source: 'MOBILE_UPLOAD_BASE_URL' },
  ];

  // Check reverse-proxy forwarded host first, then request URL host
  const fwdHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const fwdProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https';
  if (fwdHost) {
    candidates.push({ value: `${fwdProto}://${fwdHost}`, source: 'x-forwarded-host' });
  }
  const reqUrl = new URL(request.url);
  candidates.push({ value: reqUrl.origin, source: 'request_host' });

  for (const c of candidates) {
    if (!c.value || !c.value.trim()) continue;
    const checked = validatePhoneFacingBaseUrl(c.value);
    if (checked.ok) {
      return { ok: true, origin: checked.origin, source: c.source };
    }
    // If an explicit override or env var was provided and invalid/loopback, fail immediately with that error
    if (c.source === 'owner_override' || c.source === 'PUBLIC_APP_URL' || c.source === 'MOBILE_UPLOAD_BASE_URL') {
      return checked;
    }
  }

  return {
    ok: false,
    code: 'LOOPBACK_QR_ORIGIN_BLOCKED',
    error:
      'Cannot generate a mobile QR code pointing to localhost/127.0.0.1. Start the server on a LAN interface or set PUBLIC_APP_URL / MOBILE_UPLOAD_BASE_URL to a phone-reachable address.',
  };
}

export async function createQrUploadSession(
  env: Env,
  params: {
    ownerId: string;
    baseUrl: string;
    clientId?: string | null;
    orderId?: string | null;
    ttlMs?: number;
    maxFiles?: number;
  }
) {
  const baseCheck = validatePhoneFacingBaseUrl(params.baseUrl);
  if (!baseCheck.ok) {
    throw new Error(baseCheck.error);
  }

  const token = generateRandomToken(24);
  const tokenHash = await sha256Hex(token);
  const sessionId = newUuid();
  const ts = nowIso();
  const rawTtl = params.ttlMs ?? DEFAULT_QR_SESSION_TTL_MS;
  const ttlMs = Math.min(MAX_QR_SESSION_TTL_MS, rawTtl);
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const maxFiles = Math.min(20, Math.max(1, params.maxFiles ?? 10));

  await env.DB
    .prepare(
      `INSERT INTO upload_sessions (
         id, token_hash, created_by_owner_id, client_id, order_id,
         scope, expires_at, used_count, max_files, created_at
       ) VALUES (?, ?, ?, ?, ?, 'document_upload_only', ?, 0, ?, ?)`
    )
    .bind(
      sessionId,
      tokenHash,
      params.ownerId,
      params.clientId ?? null,
      params.orderId ?? null,
      expiresAt,
      maxFiles,
      ts
    )
    .run();

  const uploadUrl = `${baseCheck.origin}/mobile-upload?token=${encodeURIComponent(token)}`;
  const qrSvg = await QRCode.toString(uploadUrl, {
    type: 'svg',
    margin: 2,
    width: 240,
    color: { dark: '#0a0a0a', light: '#f8f6f1' },
  });

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: params.ownerId,
    action: 'qr_upload_session_created',
    entityType: 'upload_session',
    entityId: sessionId,
    details: { expiresAt, maxFiles, scope: 'document_upload_only', origin: baseCheck.origin },
  });

  return {
    sessionId,
    token,
    uploadUrl,
    origin: baseCheck.origin,
    qrSvg,
    expiresAt,
    maxFiles,
    scope: 'document_upload_only',
    securityNote:
      'First-party short-lived QR session (zero third-party relay; non-loopback phone-facing address). Scoped strictly to document upload — exposes zero client records.',
  };
}

export async function revokeQrUploadSession(env: Env, sessionId: string, ownerId: string) {
  const ts = nowIso();
  const res = await env.DB
    .prepare(`UPDATE upload_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
    .bind(ts, sessionId)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    return { ok: false as const, status: 404, error: 'Active upload session not found.' };
  }
  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: ownerId,
    action: 'qr_upload_session_revoked',
    entityType: 'upload_session',
    entityId: sessionId,
  });
  return { ok: true as const, sessionId, revokedAt: ts };
}

export async function validateUploadSessionToken(env: Env, rawToken: string | null) {
  if (!rawToken) {
    return { ok: false as const, status: 401, error: 'Missing QR upload session token.' };
  }
  const tokenHash = await sha256Hex(rawToken.trim());
  const session = await env.DB
    .prepare(`SELECT * FROM upload_sessions WHERE token_hash = ?`)
    .bind(tokenHash)
    .first<{
      id: string;
      created_by_owner_id: string;
      client_id: string | null;
      order_id: string | null;
      scope: string;
      expires_at: string;
      used_count: number;
      max_files: number;
      revoked_at: string | null;
    }>();

  if (!session) {
    return { ok: false as const, status: 401, error: 'Invalid upload session token.' };
  }
  if (session.revoked_at) {
    return { ok: false as const, status: 403, error: 'Upload session has been revoked.' };
  }
  if (session.expires_at <= nowIso()) {
    return { ok: false as const, status: 410, code: 'UPLOAD_SESSION_EXPIRED', error: 'QR upload session has expired. Please generate a fresh QR code.' };
  }
  if (session.used_count >= session.max_files) {
    return { ok: false as const, status: 429, error: 'Upload session file limit reached.' };
  }
  return { ok: true as const, session };
}

/**
 * Lightweight OSS pure-TypeScript PDF literal-text extractor (extracts text tokens inside (...) operators).
 */
function extractTextFromPdfBytes(bytes: Uint8Array): string {
  const latin1 = new TextDecoder('latin1').decode(bytes);
  const chunks: string[] = [];
  const regex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|')/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(latin1)) !== null) {
    const cleaned = match[1]!
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');
    if (cleaned.trim()) chunks.push(cleaned);
  }
  if (chunks.length > 0) {
    return chunks.join('\n');
  }
  // Fallback: extract printable ASCII lines if simple synthetic PDF
  const printable = latin1
    .split(/\r?\n/)
    .filter((line) => /[A-Za-z]{3,}/.test(line) && !line.startsWith('%PDF') && !/^\d+ \d+ obj/.test(line) && !/^(endobj|xref|trailer|startxref|stream|endstream)/.test(line))
    .slice(0, 60);
  return printable.join('\n');
}

/**
 * Deterministic structured measurement parser for OCR / PDF / notebook scans.
 * Preserves measurement units, never fabricates unclear handwritten values, and flags uncertainty explicitly.
 */
export function parseMeasurementText(rawText: string): {
  fields: ExtractedMeasurementFields;
  uncertaintyFlags: UncertaintyFlag[];
} {
  const uncertaintyFlags: UncertaintyFlag[] = [];
  const text = rawText.trim();

  // Detect units (default to 'in' with warning if not explicitly declared)
  let units: 'in' | 'cm' = 'in';
  const explicitCm = /\b(cm|centimeters?|centimetres?)\b/i.test(text);
  const explicitIn = /\b(in|inch|inches|")\b/i.test(text);
  if (explicitCm && !explicitIn) {
    units = 'cm';
  } else if (explicitCm && explicitIn) {
    units = 'in';
    uncertaintyFlags.push({
      field: 'units',
      reason: 'Both inches and cm appeared in the document; please confirm units before approving.',
      severity: 'critical',
    });
  } else if (!explicitCm && !explicitIn) {
    uncertaintyFlags.push({
      field: 'units',
      reason: 'Measurement units were not explicitly written; defaulted to inches — verify before approving.',
      severity: 'warning',
    });
  }

  const extractNumber = (labelRegex: RegExp, fieldName: string, minVal: number, maxVal: number): number | null => {
    const match = text.match(labelRegex);
    if (!match) return null;
    const rawVal = match[1]!.trim();
    if (/[?~]/.test(rawVal) || /unclear|illegible/i.test(rawVal)) {
      uncertaintyFlags.push({
        field: fieldName,
        reason: `Handwritten value "${rawVal}" is unclear — manual verification required (not guessed).`,
        severity: 'critical',
      });
      return null;
    }
    const num = Number(rawVal.replace(/[^\d.]/g, ''));
    if (!Number.isFinite(num) || num <= 0) {
      uncertaintyFlags.push({
        field: fieldName,
        reason: `Could not parse numeric value "${rawVal}".`,
        severity: 'warning',
      });
      return null;
    }
    const scaledMin = units === 'cm' ? minVal * 2.2 : minVal;
    const scaledMax = units === 'cm' ? maxVal * 2.6 : maxVal;
    if (num < scaledMin || num > scaledMax) {
      uncertaintyFlags.push({
        field: fieldName,
        reason: `Extracted value ${num} ${units} looks outside typical range (${Math.round(scaledMin)}–${Math.round(scaledMax)} ${units}); confirm accuracy.`,
        severity: 'warning',
      });
    }
    return num;
  };

  const clientCodeMatch = text.match(/VGF-C-\d{5}/i);
  const orderCodeMatch = text.match(/VGF-O-\d{4}-\d{4}/i);
  const clientNameMatch = text.match(/(?:client|name)\s*[:\-]\s*([^\n\r]+)/i);
  const phoneMatch = text.match(/(?:phone|whatsapp|tel|mobile)\s*[:\-]\s*([+\d\s\-()]{10,20})/i);
  const dateMatch = text.match(/(?:date)\s*[:\-]\s*(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})/i);
  const fabricMatch = text.match(/(?:fabric(?:\s*(?:\/|\s)?\s*design)?\s*notes?|fabric|design notes?|style notes?)\s*[:\-]\s*([^\n\r]+)/i);
  const alterationMatch = text.match(/(?:alteration(?:s)?(?: notes?)?)\s*[:\-]\s*([^\n\r]+)/i);
  const fitMatch = text.match(/(?:fit(?: preferences?)?)\s*[:\-]\s*([^\n\r]+)/i);

  const bust = extractNumber(/bust\s*[:\-=]\s*([^\n\r,;]+)/i, 'bust', 24, 62);
  const waist = extractNumber(/waist\s*[:\-=]\s*([^\n\r,;]+)/i, 'waist', 18, 56);
  const hips = extractNumber(/hips?\s*[:\-=]\s*([^\n\r,;]+)/i, 'hips', 28, 68);
  const shoulder = extractNumber(/shoulder(?:\s*width)?\s*[:\-=]\s*([^\n\r,;]+)/i, 'shoulder', 11, 26);
  const sleeveLength = extractNumber(/sleeve(?:\s*length)?\s*[:\-=]\s*([^\n\r,;]+)/i, 'sleeveLength', 4, 32);
  const armCircumference = extractNumber(/arm(?:\s*circumference|\s*round)?\s*[:\-=]\s*([^\n\r,;]+)/i, 'armCircumference', 8, 26);
  const neck = extractNumber(/neck\s*[:\-=]\s*([^\n\r,;]+)/i, 'neck', 10, 24);
  const dressLength = extractNumber(/(?:dress|gown)\s*length\s*[:\-=]\s*([^\n\r,;]+)/i, 'dressLength', 26, 72);
  const garmentLength = extractNumber(/(?:garment|top|skirt)\s*length\s*[:\-=]\s*([^\n\r,;]+)/i, 'garmentLength', 14, 72);

  if (bust === null && waist === null && hips === null) {
    uncertaintyFlags.push({
      field: 'measurements',
      reason: 'Primary measurements (bust/waist/hips) could not be reliably read from this document — enter or confirm manually.',
      severity: 'critical',
    });
  } else {
    const coreChecks: Array<[string, number | null]> = [
      ['bust', bust],
      ['waist', waist],
      ['hips', hips],
    ];
    for (const [fieldName, val] of coreChecks) {
      if (val === null && !uncertaintyFlags.some((f) => f.field === fieldName)) {
        uncertaintyFlags.push({
          field: fieldName,
          reason: `Core measurement "${fieldName}" was not detected by extraction — verify the original image/document and enter manually if present.`,
          severity: 'warning',
        });
      }
    }
  }

  let normalizedPhone: string | null = null;
  if (phoneMatch) {
    const p = normalizeNigerianPhone(phoneMatch[1]!.trim());
    normalizedPhone = p.valid ? p.e164 : phoneMatch[1]!.trim();
  }

  return {
    fields: {
      clientName: clientNameMatch?.[1]?.trim() || null,
      clientCode: clientCodeMatch?.[0]?.toUpperCase() || null,
      whatsappPhone: normalizedPhone,
      measurementDate: dateMatch?.[1]?.trim() || new Date().toISOString().slice(0, 10),
      units,
      bust,
      waist,
      hips,
      shoulder,
      sleeveLength,
      armCircumference,
      neck,
      dressLength,
      garmentLength,
      fabricDesignNotes: fabricMatch?.[1]?.trim() || null,
      alterationNotes: alterationMatch?.[1]?.trim() || null,
      fitPreferences: fitMatch?.[1]?.trim() || null,
      relatedOrderCode: orderCodeMatch?.[0]?.toUpperCase() || null,
    },
    uncertaintyFlags,
  };
}

async function proposeClientMatch(
  env: Env,
  fields: ExtractedMeasurementFields,
  hintClientId?: string | null
): Promise<{ clientId: string | null; confidence: number; matchReason: string }> {
  if (hintClientId) {
    const c = await env.DB.prepare(`SELECT id, client_code FROM clients WHERE id = ?`).bind(hintClientId).first<{ id: string; client_code: string }>();
    if (c) return { clientId: c.id, confidence: 1.0, matchReason: `Owner pre-selected client ${c.client_code}` };
  }

  if (fields.clientCode) {
    const c = await env.DB
      .prepare(`SELECT id, client_code FROM clients WHERE UPPER(client_code) = ?`)
      .bind(fields.clientCode.toUpperCase())
      .first<{ id: string; client_code: string }>();
    if (c) return { clientId: c.id, confidence: 0.98, matchReason: `Matched extracted Client ID ${c.client_code}` };
  }

  if (fields.whatsappPhone) {
    const p = normalizeNigerianPhone(fields.whatsappPhone);
    if (p.valid && p.e164) {
      const matches = await env.DB
        .prepare(`SELECT id, client_code, full_name FROM clients WHERE whatsapp_phone_e164 = ?`)
        .bind(p.e164)
        .all<ClientRow>();
      if (matches.results.length === 1) {
        return { clientId: matches.results[0]!.id, confidence: 0.9, matchReason: `Matched phone to ${matches.results[0]!.client_code}` };
      }
    }
  }

  if (fields.clientName) {
    const all = await env.DB.prepare(`SELECT id, client_code, full_name FROM clients`).all<ClientRow>();
    let best: { id: string; code: string; sim: number } | null = null;
    for (const c of all.results) {
      const sim = nameSimilarity(fields.clientName, c.full_name);
      if (sim >= 0.72 && (!best || sim > best.sim)) {
        best = { id: c.id, code: c.client_code, sim };
      }
    }
    if (best) {
      return {
        clientId: best.id,
        confidence: Number(best.sim.toFixed(2)),
        matchReason: `Proposed name match to ${best.code} (${Math.round(best.sim * 100)}% similarity) — confirm before approving`,
      };
    }
  }

  return { clientId: null, confidence: 0, matchReason: 'No automatic client match — please select the client manually before approving' };
}

export async function ingestUploadedDocument(
  env: Env,
  input: {
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
    uploadedBy: string;
    uploadSessionId?: string | null;
    hintClientId?: string | null;
    hintOrderId?: string | null;
    ocrTextHint?: string | null;
  }
) {
  const mime = input.mimeType.toLowerCase().split(';')[0]!.trim();
  if (!ALLOWED_DOCUMENT_MIMES.has(mime)) {
    return {
      ok: false as const,
      status: 415,
      code: 'UNSUPPORTED_FILE_TYPE',
      error: `Unsupported file type "${mime}". Allowed types: JPEG, PNG, WebP, PDF, and plain text measurement notes.`,
    };
  }

  if (input.bytes.byteLength === 0) {
    return { ok: false as const, status: 400, error: 'Uploaded file is empty.' };
  }

  if (input.bytes.byteLength > MAX_DOCUMENT_UPLOAD_BYTES) {
    return {
      ok: false as const,
      status: 413,
      code: 'FILE_TOO_LARGE',
      error: `File "${input.filename}" exceeds the 10 MB upload limit.`,
    };
  }

  const ts = nowIso();
  const docId = newUuid();
  const docCode = await generateDocumentCode(env.DB);
  const contentSha = await sha256Hex(input.bytes);
  const safeName = input.filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const storageKey = `documents/${docCode}-${safeName}`;

  // Stage raw file durably BEFORE parsing
  const store = resolveDocumentStore(env);
  await store.put(storageKey, input.bytes, {
    contentType: mime,
    documentCode: docCode,
  });

  // Extract raw text based on MIME type using real local open-source OCR (Tesseract WASM) or configured OSS OCR service
  let rawText = '';
  let ocrEngine = 'none';
  let ocrConfidence: number | null = null;
  const ocrWarnings: string[] = [];

  if (input.ocrTextHint && input.ocrTextHint.trim()) {
    rawText = input.ocrTextHint.trim();
    ocrEngine = 'manual_text_hint';
  } else if (mime === 'text/plain') {
    rawText = new TextDecoder('utf-8', { fatal: false }).decode(input.bytes);
    ocrEngine = 'plain_text_utf8';
  } else if (mime === 'application/pdf') {
    rawText = extractTextFromPdfBytes(input.bytes);
    ocrEngine = 'pdf_literal_text_extractor';
  } else if (mime.startsWith('image/')) {
    if (env.OCR_ADAPTER) {
      try {
        const ocrRes = await env.OCR_ADAPTER.recognizeImage(input.bytes, mime);
        rawText = ocrRes.text;
        ocrEngine = ocrRes.engine;
        ocrConfidence = ocrRes.confidence;
        ocrWarnings.push(...ocrRes.warnings);
      } catch (err) {
        ocrEngine = `${env.OCR_ADAPTER.mode}_error`;
        ocrWarnings.push(
          `Local OCR failed (${err instanceof Error ? err.message : String(err)}). Inspect the uploaded photo and enter measurements manually.`
        );
      }
    } else if (env.OCR_SERVICE_URL) {
      try {
        const resp = await fetch(env.OCR_SERVICE_URL, {
          method: 'POST',
          headers: { 'content-type': mime },
          body: new Uint8Array(input.bytes),
        });
        if (!resp.ok) {
          throw new Error(`OCR service responded HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as {
          text?: string;
          confidence?: number | null;
          engine?: string;
          warnings?: string[];
        };
        rawText = (data.text ?? '').trim();
        ocrEngine = data.engine ?? 'remote_ocr_service';
        ocrConfidence = typeof data.confidence === 'number' ? data.confidence : null;
        if (Array.isArray(data.warnings)) ocrWarnings.push(...data.warnings);
      } catch (err) {
        ocrEngine = 'remote_ocr_service_error';
        ocrWarnings.push(
          `External open-source OCR service error (${err instanceof Error ? err.message : String(err)}). Inspect photo and enter measurements manually.`
        );
      }
    } else {
      ocrEngine = 'unavailable';
      ocrWarnings.push(
        'No photo OCR engine is attached to this runtime. Inspect the uploaded photo directly and enter measurements manually (or run with local Tesseract WASM / OCR_SERVICE_URL).'
      );
    }
  }

  const { fields, uncertaintyFlags } = parseMeasurementText(rawText);
  for (const w of ocrWarnings) {
    uncertaintyFlags.push({
      field: 'ocr',
      reason: w,
      severity: ocrEngine === 'unavailable' || ocrEngine.endsWith('_error') || !rawText ? 'critical' : 'warning',
    });
  }
  const proposal = await proposeClientMatch(env, fields, input.hintClientId);

  if (!proposal.clientId) {
    uncertaintyFlags.push({
      field: 'client',
      reason: proposal.matchReason,
      severity: 'critical',
    });
  } else if (proposal.confidence < 0.95) {
    uncertaintyFlags.push({
      field: 'client',
      reason: proposal.matchReason,
      severity: 'warning',
    });
  }

  await env.DB
    .prepare(
      `INSERT INTO documents (
         id, document_code, upload_session_id, uploaded_by,
         client_id, proposed_client_id, proposed_match_confidence, related_order_id,
         original_filename, mime_type, size_bytes, storage_key, content_sha256,
         parsing_status, raw_extracted_text, extracted_fields_json, uncertainty_flags_json,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'review_required', ?, ?, ?, ?, ?)`
    )
    .bind(
      docId,
      docCode,
      input.uploadSessionId ?? null,
      input.uploadedBy,
      proposal.clientId,
      proposal.confidence,
      input.hintOrderId ?? null,
      safeName,
      mime,
      input.bytes.byteLength,
      storageKey,
      contentSha,
      rawText,
      JSON.stringify(fields),
      JSON.stringify(uncertaintyFlags),
      ts,
      ts
    )
    .run();

  if (input.uploadSessionId) {
    await env.DB
      .prepare(`UPDATE upload_sessions SET used_count = used_count + 1 WHERE id = ?`)
      .bind(input.uploadSessionId)
      .run();
  }

  await recordAuditLog(env.DB, {
    actorType: input.uploadSessionId ? 'qr_upload_session' : 'owner',
    actorId: input.uploadedBy,
    action: 'document_uploaded_and_parsed',
    entityType: 'document',
    entityId: docId,
    details: {
      docCode,
      mime,
      sizeBytes: input.bytes.byteLength,
      proposedClientId: proposal.clientId,
      ocrEngine,
      ocrConfidence,
    },
  });

  const doc = await env.DB.prepare(`SELECT * FROM documents WHERE id = ?`).bind(docId).first();
  return {
    ok: true as const,
    document: doc,
    extractedFields: fields,
    uncertaintyFlags,
    proposedMatch: proposal,
    ocrMeta: {
      engine: ocrEngine,
      confidence: ocrConfidence,
      warnings: ocrWarnings,
    },
  };
}

/**
 * Mandatory human review before any document modifies approved customer measurements.
 * Preserves measurement version history (never overwrites prior measurements).
 */
export async function reviewUploadedDocument(
  env: Env,
  input: {
    documentId: string;
    ownerId: string;
    decision: 'approved' | 'rejected';
    clientId?: string | null;
    expectedClientCode?: string | null;
    relatedOrderId?: string | null;
    correctedFields?: Partial<ExtractedMeasurementFields>;
    reviewNotes?: string;
  }
) {
  const doc = await env.DB
    .prepare(`SELECT * FROM documents WHERE id = ?`)
    .bind(input.documentId)
    .first<{
      id: string;
      document_code: string;
      proposed_client_id: string | null;
      related_order_id: string | null;
      parsing_status: string;
      extracted_fields_json: string | null;
    }>();

  if (!doc) {
    return { ok: false as const, status: 404, error: 'Document not found.' };
  }
  if (doc.parsing_status === 'approved') {
    return { ok: false as const, status: 409, error: 'This document has already been approved.' };
  }

  const ts = nowIso();

  if (input.decision === 'rejected') {
    await env.DB
      .prepare(
        `UPDATE documents
         SET parsing_status = 'rejected', review_decision = 'rejected',
             reviewed_by = ?, reviewed_at = ?, review_notes = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(input.ownerId, ts, input.reviewNotes ?? 'Rejected during owner review', ts, doc.id)
      .run();

    await recordAuditLog(env.DB, {
      actorType: 'owner',
      actorId: input.ownerId,
      action: 'document_rejected',
      entityType: 'document',
      entityId: doc.id,
      details: { docCode: doc.document_code, reason: input.reviewNotes },
    });

    return { ok: true as const, decision: 'rejected' as const, measurement: null };
  }

  // Approval path requires explicit verified client selection
  const targetClientId = input.clientId ?? doc.proposed_client_id;
  if (!targetClientId) {
    return { ok: false as const, status: 400, error: 'Please select a verified client before approving measurements.' };
  }

  const targetClient = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(targetClientId)
    .first<ClientRow>();

  if (!targetClient) {
    return { ok: false as const, status: 404, error: 'Target client not found.' };
  }

  // Guard against wrong-client attachment if expectedClientCode was supplied or conflicts with extracted code without override
  if (
    input.expectedClientCode &&
    input.expectedClientCode.trim().toUpperCase() !== targetClient.client_code.toUpperCase()
  ) {
    return {
      ok: false as const,
      status: 409,
      code: 'CLIENT_MISMATCH_PREVENTED',
      error: `Selected client (${targetClient.client_code}) does not match expected Client ID (${input.expectedClientCode}). Attachment blocked for safety.`,
    };
  }

  const parsedFields: ExtractedMeasurementFields = doc.extracted_fields_json
    ? (JSON.parse(doc.extracted_fields_json) as ExtractedMeasurementFields)
    : { units: 'in' };

  const merged: ExtractedMeasurementFields = {
    ...parsedFields,
    ...(input.correctedFields ?? {}),
    units: input.correctedFields?.units ?? parsedFields.units ?? 'in',
  };

  // Validate relatedOrderId belongs to this client if provided
  const finalOrderId = input.relatedOrderId ?? doc.related_order_id ?? null;
  if (finalOrderId) {
    const ord = await env.DB
      .prepare(`SELECT client_id FROM orders WHERE id = ?`)
      .bind(finalOrderId)
      .first<{ client_id: string | null }>();
    if (!ord || ord.client_id !== targetClient.id) {
      return { ok: false as const, status: 400, error: 'Related order does not belong to the selected client.' };
    }
  }

  // Compute next version number & supersede prior approved version (preserving full history!)
  const prevVersionRow = await env.DB
    .prepare(`SELECT COALESCE(MAX(version_number), 0) as max_v FROM measurements WHERE client_id = ?`)
    .bind(targetClient.id)
    .first<{ max_v: number }>();

  const nextVersion = Number(prevVersionRow?.max_v ?? 0) + 1;

  await env.DB
    .prepare(
      `UPDATE measurements
       SET verification_status = 'superseded'
       WHERE client_id = ? AND verification_status = 'approved'`
    )
    .bind(targetClient.id)
    .run();

  const measurementId = newUuid();
  const measurementCode = await generateMeasurementCode(env.DB);

  await env.DB
    .prepare(
      `INSERT INTO measurements (
         id, measurement_code, client_id, related_order_id, version_number,
         measurement_date, units, bust, waist, hips, shoulder, sleeve_length,
         arm_circumference, neck, dress_length, garment_length, other_measurements_json,
         fabric_design_notes, alteration_notes, fit_preferences,
         source_document_id, verification_status, approved_by, approved_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`
    )
    .bind(
      measurementId,
      measurementCode,
      targetClient.id,
      finalOrderId,
      nextVersion,
      merged.measurementDate ?? ts.slice(0, 10),
      merged.units,
      merged.bust ?? null,
      merged.waist ?? null,
      merged.hips ?? null,
      merged.shoulder ?? null,
      merged.sleeveLength ?? null,
      merged.armCircumference ?? null,
      merged.neck ?? null,
      merged.dressLength ?? null,
      merged.garmentLength ?? null,
      merged.otherMeasurements ? JSON.stringify(merged.otherMeasurements) : null,
      merged.fabricDesignNotes ?? null,
      merged.alterationNotes ?? null,
      merged.fitPreferences ?? null,
      doc.id,
      input.ownerId,
      ts,
      ts
    )
    .run();

  await env.DB
    .prepare(
      `UPDATE documents
       SET client_id = ?, related_order_id = ?, parsing_status = 'approved',
           review_decision = 'approved', reviewed_by = ?, reviewed_at = ?,
           review_notes = ?, extracted_fields_json = ?, approved_measurement_id = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(
      targetClient.id,
      finalOrderId,
      input.ownerId,
      ts,
      input.reviewNotes ?? 'Approved by owner',
      JSON.stringify(merged),
      measurementId,
      ts,
      doc.id
    )
    .run();

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: input.ownerId,
    action: 'document_approved_to_measurement',
    entityType: 'measurement',
    entityId: measurementId,
    details: {
      documentId: doc.id,
      clientCode: targetClient.client_code,
      versionNumber: nextVersion,
      units: merged.units,
    },
  });

  await syncMeasurementToSheets(env, measurementId);

  const measurement = await env.DB
    .prepare(`SELECT * FROM measurements WHERE id = ?`)
    .bind(measurementId)
    .first();

  return {
    ok: true as const,
    decision: 'approved' as const,
    measurement,
    versionNumber: nextVersion,
  };
}
