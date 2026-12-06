import type { D1Database } from '@cloudflare/workers-types';
import type { AuthSession, ClientRow, Env } from '../types.js';
import {
  generateNumericOtp,
  generateRandomToken,
  sha256Hex,
  timingSafeEqual,
} from '../utils/crypto.js';
import {
  generateClientCode,
  generateLeadCode,
  newUuid,
  nowIso,
  recordAuditLog,
} from '../utils/ids.js';
import { maskPhone, nameSimilarity, normalizeName, normalizeNigerianPhone } from '../utils/phone.js';
import { isSimulatedLocalMode, PUBLISHED_DEMO_OWNER_PASSCODE, resolveExpectedOwnerPasscode } from '../utils/security.js';
import { normalizeAcquisitionSource, recordAttributionEvent } from './attribution.js';
import { syncClientToSheets, syncLeadToSheets } from './sheets.js';

const CLAIM_TTL_MS = 10 * 60 * 1000; // 10 minutes
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_CLAIM_ATTEMPTS = 5;

export function toCustomerSafeClient(c: ClientRow) {
  return {
    clientCode: c.client_code,
    fullName: c.full_name,
    whatsappPhoneMasked: maskPhone(c.whatsapp_phone_e164),
    whatsappPhoneE164: c.whatsapp_phone_e164,
    email: c.email,
    location: c.location,
    accountState: c.account_state,
    registeredAt: c.registered_at,
  };
}

export async function createSession(
  db: D1Database,
  params: {
    actorType: 'customer' | 'owner';
    actorId: string;
    clientId?: string | null;
    role: string;
    verificationMode: string;
  }
): Promise<{ token: string; sessionId: string; expiresAt: string }> {
  const token = generateRandomToken(32);
  const tokenHash = await sha256Hex(token);
  const sessionId = newUuid();
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  await db
    .prepare(
      `INSERT INTO sessions (id, token_hash, actor_type, actor_id, client_id, role, verification_mode, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      sessionId,
      tokenHash,
      params.actorType,
      params.actorId,
      params.clientId ?? null,
      params.role,
      params.verificationMode,
      expiresAt,
      createdAt
    )
    .run();

  return { token, sessionId, expiresAt };
}

export async function resolveSession(db: D1Database, rawToken: string | null): Promise<AuthSession | null> {
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT id, actor_type, actor_id, client_id, role, verification_mode, expires_at, revoked_at
       FROM sessions
       WHERE token_hash = ?`
    )
    .bind(tokenHash)
    .first<AuthSession & { revoked_at: string | null }>();

  if (!row || row.revoked_at) return null;
  if (row.expires_at <= nowIso()) return null;
  return {
    id: row.id,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    client_id: row.client_id,
    role: row.role,
    verification_mode: row.verification_mode,
    expires_at: row.expires_at,
  };
}

export async function revokeSession(db: D1Database, rawToken: string | null): Promise<boolean> {
  if (!rawToken) return false;
  const tokenHash = await sha256Hex(rawToken);
  const res = await db
    .prepare(`UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`)
    .bind(nowIso(), tokenHash)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export interface RegisterCustomerInput {
  fullName: string;
  whatsappPhone: string;
  email?: string | null;
  location?: string | null;
  clothingInterest?: string | null;
  occasion?: string | null;
  eventDate?: string | null;
  contactPermission: boolean;
  privacyAccepted: boolean;
  acquisitionSource?: string | null;
  campaignId?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
}

export async function registerCustomer(env: Env, input: RegisterCustomerInput) {
  const fullName = input.fullName.trim();
  if (fullName.length < 2) {
    return { ok: false as const, status: 400, error: 'Full name must be at least 2 characters.' };
  }
  if (!input.privacyAccepted) {
    return { ok: false as const, status: 400, error: 'Please acknowledge the VEGAFLAIR privacy notice to continue.' };
  }

  const phoneNorm = normalizeNigerianPhone(input.whatsappPhone);
  if (!phoneNorm.valid || !phoneNorm.e164) {
    return { ok: false as const, status: 400, error: phoneNorm.reason ?? 'Invalid WhatsApp phone number.' };
  }

  const normalizedName = normalizeName(fullName);
  const acqSource = normalizeAcquisitionSource(input.acquisitionSource ?? input.utmSource);
  const ts = nowIso();

  // Record registration_started truthfully
  await recordAttributionEvent(env.DB, {
    eventType: 'registration_started',
    acquisitionSource: acqSource,
    campaignId: input.campaignId,
    utmSource: input.utmSource,
    utmMedium: input.utmMedium,
    utmCampaign: input.utmCampaign,
  });

  // 1. Check existing clients sharing this phone number
  const samePhoneClients = await env.DB
    .prepare(
      `SELECT DISTINCT c.*
       FROM clients c
       LEFT JOIN client_contacts cc ON cc.client_id = c.id AND cc.contact_type IN ('whatsapp', 'phone')
       WHERE c.whatsapp_phone_e164 = ? OR cc.contact_value = ?`
    )
    .bind(phoneNorm.e164, phoneNorm.e164)
    .all<ClientRow>();

  for (const existing of samePhoneClients.results) {
    const sim = nameSimilarity(fullName, existing.full_name);

    // Same person repeating registration (active account)
    if (sim >= 0.8 && existing.account_state === 'active') {
      return {
        ok: true as const,
        outcome: 'already_registered' as const,
        message:
          'You already have an active VEGAFLAIR profile. Please sign in using your Client ID and WhatsApp number.',
        clientCode: existing.client_code,
        accountState: existing.account_state,
        requiresVerification: true,
      };
    }

    // Same person matching an imported unclaimed or claim_pending record -> start claim instead of duplicating!
    if (sim >= 0.72 && (existing.account_state === 'unclaimed' || existing.account_state === 'claim_pending')) {
      const claimRes = await initiateClientClaimOrSignIn(env, {
        clientCode: existing.client_code,
        whatsappPhone: phoneNorm.e164,
        purpose: 'claim',
      });
      return {
        ok: true as const,
        outcome: 'existing_record_recognized' as const,
        message:
          'We recognized your existing VEGAFLAIR house record. Please complete ownership verification to activate your account without losing your history.',
        clientCode: existing.client_code,
        accountState: 'claim_pending' as const,
        requiresVerification: true,
        claim: claimRes.ok ? claimRes.claim : undefined,
      };
    }

    // Ambiguous spelling similarity on same phone (e.g. "Zainab Bello" vs "Zaynab Belo"),
    // while allowing household members who share a surname + phone with clearly different first names (e.g. "Ngozi Eze" vs "Kemi Eze")
    const submittedFirst = normalizedName.split(' ')[0] ?? '';
    const existingFirst = existing.normalized_name.split(' ')[0] ?? '';
    const firstNameSim = nameSimilarity(submittedFirst, existingFirst);

    if (sim >= 0.55 && sim < 0.72 && firstNameSim >= 0.6) {
      await env.DB
        .prepare(`UPDATE clients SET account_state = 'review_required', review_reason = ?, updated_at = ? WHERE id = ?`)
        .bind(`Potential spelling/identity match during registration by "${fullName}"`, ts, existing.id)
        .run();

      await recordAuditLog(env.DB, {
        actorType: 'customer',
        actorId: phoneNorm.e164,
        action: 'ambiguous_registration_flagged',
        entityType: 'client',
        entityId: existing.id,
        details: { submittedName: fullName, existingName: existing.full_name, similarity: sim, firstNameSim },
      });

      return {
        ok: true as const,
        outcome: 'review_required' as const,
        message:
          'Your details closely resemble an existing VEGAFLAIR record. Our atelier team will verify your profile so your history stays intact.',
        requiresOwnerReview: true,
      };
    }
  }

  // 2. Check imported records WITHOUT a phone number that closely match the submitted name
  const phonelessMatches = await env.DB
    .prepare(`SELECT * FROM clients WHERE whatsapp_phone_e164 IS NULL AND account_state IN ('unclaimed', 'review_required')`)
    .all<ClientRow>();

  for (const existing of phonelessMatches.results) {
    const sim = nameSimilarity(fullName, existing.full_name);
    if (sim >= 0.85) {
      await env.DB
        .prepare(`UPDATE clients SET account_state = 'review_required', review_reason = ?, updated_at = ? WHERE id = ?`)
        .bind(`Imported record without phone matched registration name "${fullName}" (${phoneNorm.e164}); owner confirmation required`, ts, existing.id)
        .run();

      await recordAuditLog(env.DB, {
        actorType: 'customer',
        actorId: phoneNorm.e164,
        action: 'phoneless_imported_match_flagged',
        entityType: 'client',
        entityId: existing.id,
        details: { submittedName: fullName, submittedPhone: phoneNorm.e164, similarity: sim },
      });

      return {
        ok: true as const,
        outcome: 'review_required' as const,
        message:
          'We found an older VEGAFLAIR record under this name without a WhatsApp number on file. Our atelier will confirm ownership before linking your account.',
        requiresOwnerReview: true,
      };
    }
  }

  // 3. Create new customer record (even if another household member shares the same phone number with a clearly different name)
  const clientId = newUuid();
  const clientCode = await generateClientCode(env.DB);
  const sharedPhoneNote = samePhoneClients.results.length > 0
    ? 'Shared WhatsApp number with another distinct client profile'
    : null;

  await env.DB
    .prepare(
      `INSERT INTO clients (
         id, tenant_id, client_code, full_name, normalized_name,
         whatsapp_phone_e164, whatsapp_phone_raw, email, location,
         account_state, relationship_status, import_source,
         first_acquisition_source, last_acquisition_source, campaign_id,
         contact_permission, privacy_acknowledged_at, review_reason,
         registered_at, updated_at
       ) VALUES (?, 'vegaflair', ?, ?, ?, ?, ?, ?, ?, 'active', 'prospect', 'web_registration', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      clientId,
      clientCode,
      fullName,
      normalizedName,
      phoneNorm.e164,
      input.whatsappPhone.trim(),
      input.email?.trim() || null,
      input.location?.trim() || null,
      acqSource,
      acqSource,
      input.campaignId ?? input.utmCampaign ?? null,
      input.contactPermission ? 1 : 0,
      ts,
      sharedPhoneNote,
      ts,
      ts
    )
    .run();

  // Save primary WhatsApp contact
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
       VALUES (?, ?, 'whatsapp', ?, 1, 1, ?)`
    )
    .bind(newUuid(), clientId, phoneNorm.e164, ts)
    .run();

  if (input.email?.trim()) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
         VALUES (?, ?, 'email', ?, 1, 0, ?)`
      )
      .bind(newUuid(), clientId, input.email.trim().toLowerCase(), ts)
      .run();
  }

  // Create initial Lead record if clothing interest or occasion was provided
  let leadCode: string | null = null;
  if (input.clothingInterest?.trim() || input.occasion?.trim()) {
    const leadId = newUuid();
    leadCode = await generateLeadCode(env.DB);
    await env.DB
      .prepare(
        `INSERT INTO leads (
           id, lead_code, client_id, enquiry_date, clothing_interest, occasion, event_date,
           acquisition_source, campaign_id, contact_permission, lead_status, consultation_status,
           follow_up_status, conversion_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'not_started', 'none', 'open', ?, ?)`
      )
      .bind(
        leadId,
        leadCode,
        clientId,
        ts,
        input.clothingInterest?.trim() || null,
        input.occasion?.trim() || null,
        input.eventDate?.trim() || null,
        acqSource,
        input.campaignId ?? input.utmCampaign ?? null,
        input.contactPermission ? 1 : 0,
        ts,
        ts
      )
      .run();
    await syncLeadToSheets(env, leadId);
  }

  await recordAttributionEvent(env.DB, {
    eventType: 'registration_completed',
    clientId,
    acquisitionSource: acqSource,
    campaignId: input.campaignId,
    utmSource: input.utmSource,
    utmMedium: input.utmMedium,
    utmCampaign: input.utmCampaign,
  });

  await recordAuditLog(env.DB, {
    actorType: 'customer',
    actorId: clientId,
    action: 'customer_registered',
    entityType: 'client',
    entityId: clientId,
    details: { clientCode, acqSource, sharedPhone: samePhoneClients.results.length > 0 },
  });

  await syncClientToSheets(env, clientId);

  const session = await createSession(env.DB, {
    actorType: 'customer',
    actorId: clientId,
    clientId,
    role: 'customer',
    verificationMode: 'simulated_registration_session',
  });

  const clientRow = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(clientId)
    .first<ClientRow>();

  return {
    ok: true as const,
    outcome: 'created' as const,
    client: clientRow ? toCustomerSafeClient(clientRow) : { clientCode, fullName },
    leadCode,
    sessionToken: session.token,
    expiresAt: session.expiresAt,
    sharedPhoneNotice: sharedPhoneNote,
  };
}

/**
 * Initiates ownership verification for either Sign-In (active client) or Account Claim (imported unclaimed client).
 * Prevents account enumeration by returning a generic error whenever Client ID + phone do not match.
 * Handles replayed claim requests idempotently by reusing an active pending claim.
 */
export async function initiateClientClaimOrSignIn(
  env: Env,
  input: {
    clientCode: string;
    whatsappPhone: string;
    purpose?: 'signin' | 'claim';
    receivingWaId?: string;
    customTtlMs?: number;
  }
) {
  const genericError =
    'We could not verify that Client ID and WhatsApp number combination. If you changed your number or need help locating your record, request atelier review.';

  const code = input.clientCode.trim().toUpperCase();
  const phoneNorm = normalizeNigerianPhone(input.whatsappPhone);
  if (!code || !phoneNorm.valid || !phoneNorm.e164) {
    return { ok: false as const, status: 400, error: genericError };
  }

  const client = await env.DB
    .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
    .bind(code)
    .first<ClientRow>();

  if (!client) {
    return { ok: false as const, status: 401, error: genericError };
  }

  // Check if client has no phone number on file -> route to safe review flow without exposing info
  if (!client.whatsapp_phone_e164) {
    const contactCount = await env.DB
      .prepare(`SELECT COUNT(*) as cnt FROM client_contacts WHERE client_id = ? AND contact_type IN ('whatsapp', 'phone')`)
      .bind(client.id)
      .first<{ cnt: number }>();
    if ((contactCount?.cnt ?? 0) === 0) {
      await env.DB
        .prepare(`UPDATE clients SET account_state = 'review_required', review_reason = ?, updated_at = ? WHERE id = ?`)
        .bind(`Claim attempt by ${phoneNorm.e164} on imported record with no phone on file`, nowIso(), client.id)
        .run();
      return {
        ok: false as const,
        status: 202,
        code: 'REVIEW_REQUIRED',
        error:
          'This profile requires atelier verification before digital activation. A review request has been logged for VEGAFLAIR.',
      };
    }
  }

  // Verify phone matches primary phone or any stored client_contacts phone
  let phoneMatches = client.whatsapp_phone_e164 === phoneNorm.e164;
  if (!phoneMatches) {
    const altContact = await env.DB
      .prepare(
        `SELECT id FROM client_contacts
         WHERE client_id = ? AND contact_type IN ('whatsapp', 'phone') AND contact_value = ?`
      )
      .bind(client.id, phoneNorm.e164)
      .first<{ id: string }>();
    phoneMatches = Boolean(altContact);
  }

  if (!phoneMatches) {
    await recordAuditLog(env.DB, {
      actorType: 'anonymous',
      actorId: phoneNorm.e164,
      action: 'claim_or_signin_phone_mismatch',
      entityType: 'client',
      entityId: client.id,
      details: { clientCode: code },
    });
    return { ok: false as const, status: 401, error: genericError };
  }

  const ts = nowIso();
  const receivingWaId = input.receivingWaId ?? env.WHATSAPP_RECEIVING_WA_ID ?? '2348090000100';

  // Expire any stale pending claims for this client first
  await env.DB
    .prepare(`UPDATE client_claims SET state = 'expired', updated_at = ? WHERE client_id = ? AND state = 'pending' AND expires_at <= ?`)
    .bind(ts, client.id, ts)
    .run();

  // Check for an already-active pending claim for the exact same claimant phone (idempotent replay handling!)
  const existingPending = await env.DB
    .prepare(
      `SELECT id, expires_at, receiving_wa_id, claimant_phone_e164
       FROM client_claims
       WHERE client_id = ? AND claimant_phone_e164 = ? AND state = 'pending' AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(client.id, phoneNorm.e164, ts)
    .first<{ id: string; expires_at: string; receiving_wa_id: string; claimant_phone_e164: string }>();

  const isSim = isSimulatedLocalMode(env);

  if (existingPending) {
    // Re-issue fresh OTP on existing claim record without creating duplicate claim rows
    const otp = generateNumericOtp(6);
    const otpHash = await sha256Hex(otp);
    await env.DB
      .prepare(`UPDATE client_claims SET verification_code_hash = ?, updated_at = ? WHERE id = ?`)
      .bind(otpHash, ts, existingPending.id)
      .run();

    return {
      ok: true as const,
      replayed: true,
      claim: {
        claimId: existingPending.id,
        clientCode: client.client_code,
        accountState: client.account_state,
        claimantPhoneMasked: maskPhone(existingPending.claimant_phone_e164),
        receivingWaId: existingPending.receiving_wa_id,
        expiresAt: existingPending.expires_at,
        verificationMode: isSim ? ('simulated_whatsapp_otp' as const) : ('whatsapp_otp_required' as const),
        simulationLabel: isSim
          ? 'SIMULATED VERIFICATION — Local prototype only; production sends this one-time code via Official WhatsApp Business Platform'
          : 'A one-time verification code is required via Official WhatsApp Business Platform (never displayed in HTTP responses).',
        ...(isSim ? { demoOtpPreview: otp } : {}),
      },
    };
  }

  const claimId = newUuid();
  const otp = generateNumericOtp(6);
  const otpHash = await sha256Hex(otp);
  const ttl = input.customTtlMs ?? CLAIM_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl).toISOString();

  await env.DB
    .prepare(
      `INSERT INTO client_claims (
         id, client_id, claimed_client_code, claimant_phone_e164, receiving_wa_id,
         verification_code_hash, verification_mode, state, attempt_count, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
    )
    .bind(
      claimId,
      client.id,
      client.client_code,
      phoneNorm.e164,
      receivingWaId,
      otpHash,
      isSim ? 'simulated_whatsapp_otp' : 'whatsapp_otp_required',
      expiresAt,
      ts,
      ts
    )
    .run();

  // Transition unclaimed -> claim_pending (never downgrade an active account!)
  if (client.account_state === 'unclaimed') {
    await env.DB
      .prepare(`UPDATE clients SET account_state = 'claim_pending', updated_at = ? WHERE id = ? AND account_state = 'unclaimed'`)
      .bind(ts, client.id)
      .run();
  }

  await recordAuditLog(env.DB, {
    actorType: 'customer',
    actorId: client.id,
    action: 'verification_challenge_created',
    entityType: 'client_claim',
    entityId: claimId,
    details: { clientCode: client.client_code, receivingWaId, purpose: input.purpose ?? 'signin', simulated: isSim },
  });

  return {
    ok: true as const,
    replayed: false,
    claim: {
      claimId,
      clientCode: client.client_code,
      accountState: client.account_state === 'unclaimed' ? 'claim_pending' : client.account_state,
      claimantPhoneMasked: maskPhone(phoneNorm.e164),
      receivingWaId,
      expiresAt,
      verificationMode: isSim ? ('simulated_whatsapp_otp' as const) : ('whatsapp_otp_required' as const),
      simulationLabel: isSim
        ? 'SIMULATED VERIFICATION — Local prototype only; production sends this one-time code via Official WhatsApp Business Platform'
        : 'A one-time verification code is required via Official WhatsApp Business Platform (never displayed in HTTP responses).',
      ...(isSim ? { demoOtpPreview: otp } : {}),
    },
  };
}

/**
 * Verifies a pending claim/sign-in OTP atomically.
 * Guards against: expired claims, wrong codes, brute-force attempts, replayed verified claims,
 * and two simultaneous activation requests trying to consume the same claim.
 */
export async function verifyClaimAndCreateSession(
  env: Env,
  input: { claimId: string; verificationCode: string }
) {
  const claim = await env.DB
    .prepare(`SELECT * FROM client_claims WHERE id = ?`)
    .bind(input.claimId)
    .first<{
      id: string;
      client_id: string;
      claimed_client_code: string;
      claimant_phone_e164: string;
      verification_code_hash: string;
      verification_mode: string;
      state: string;
      attempt_count: number;
      expires_at: string;
    }>();

  if (!claim) {
    return { ok: false as const, status: 400, error: 'Invalid or expired verification request.' };
  }

  const ts = nowIso();

  if (claim.state === 'verified') {
    return { ok: false as const, status: 409, code: 'CLAIM_ALREADY_USED', error: 'This verification code has already been used. Please request a new code.' };
  }
  if (claim.state === 'rejected') {
    return { ok: false as const, status: 403, error: 'This verification request has been rejected.' };
  }
  if (claim.state === 'expired' || claim.expires_at <= ts) {
    await env.DB
      .prepare(`UPDATE client_claims SET state = 'expired', updated_at = ? WHERE id = ? AND state = 'pending'`)
      .bind(ts, claim.id)
      .run();
    return { ok: false as const, status: 410, code: 'CLAIM_EXPIRED', error: 'This verification code has expired. Please request a fresh code.' };
  }
  if (claim.attempt_count >= MAX_CLAIM_ATTEMPTS) {
    await env.DB
      .prepare(`UPDATE client_claims SET state = 'rejected', review_reason = 'Too many failed attempts', updated_at = ? WHERE id = ?`)
      .bind(ts, claim.id)
      .run();
    return { ok: false as const, status: 429, error: 'Maximum verification attempts exceeded. Please request a new code.' };
  }

  const submittedHash = await sha256Hex(input.verificationCode.trim());
  if (!timingSafeEqual(submittedHash, claim.verification_code_hash)) {
    await env.DB
      .prepare(`UPDATE client_claims SET attempt_count = attempt_count + 1, updated_at = ? WHERE id = ?`)
      .bind(ts, claim.id)
      .run();
    return { ok: false as const, status: 401, error: 'Incorrect verification code. Please check and try again.' };
  }

  // ATOMIC transition: only one concurrent caller can transition pending -> verified!
  const claimUpdate = await env.DB
    .prepare(
      `UPDATE client_claims
       SET state = 'verified', verified_at = ?, updated_at = ?
       WHERE id = ? AND state = 'pending' AND expires_at > ?`
    )
    .bind(ts, ts, claim.id, ts)
    .run();

  if ((claimUpdate.meta.changes ?? 0) !== 1) {
    return { ok: false as const, status: 409, code: 'CONCURRENT_ACTIVATION_PREVENTED', error: 'Verification code was already consumed or expired.' };
  }

  const clientBefore = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(claim.client_id)
    .first<ClientRow>();

  if (!clientBefore) {
    return { ok: false as const, status: 404, error: 'Client record not found.' };
  }

  const wasUnclaimed = clientBefore.account_state !== 'active';

  if (wasUnclaimed) {
    await env.DB
      .prepare(
        `UPDATE clients
         SET account_state = 'active', updated_at = ?
         WHERE id = ? AND account_state IN ('unclaimed', 'claim_pending', 'review_required')`
      )
      .bind(ts, clientBefore.id)
      .run();

    await recordAttributionEvent(env.DB, {
      eventType: 'client_activated',
      clientId: clientBefore.id,
      acquisitionSource: clientBefore.first_acquisition_source,
      campaignId: clientBefore.campaign_id,
    });

    await syncClientToSheets(env, clientBefore.id);
  }

  // Mark contact verified
  await env.DB
    .prepare(
      `INSERT INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
       VALUES (?, ?, 'whatsapp', ?, 1, 1, ?)
       ON CONFLICT(client_id, contact_type, contact_value) DO UPDATE SET is_verified = 1`
    )
    .bind(newUuid(), clientBefore.id, claim.claimant_phone_e164, ts)
    .run();

  const session = await createSession(env.DB, {
    actorType: 'customer',
    actorId: clientBefore.id,
    clientId: clientBefore.id,
    role: 'customer',
    verificationMode: claim.verification_mode,
  });

  await recordAuditLog(env.DB, {
    actorType: 'customer',
    actorId: clientBefore.id,
    action: wasUnclaimed ? 'imported_client_activated' : 'customer_signed_in',
    entityType: 'client',
    entityId: clientBefore.id,
    details: { claimId: claim.id, clientCode: clientBefore.client_code },
  });

  const clientAfter = await env.DB
    .prepare(`SELECT * FROM clients WHERE id = ?`)
    .bind(clientBefore.id)
    .first<ClientRow>();

  return {
    ok: true as const,
    activatedFromImported: wasUnclaimed,
    client: toCustomerSafeClient(clientAfter ?? clientBefore),
    sessionToken: session.token,
    expiresAt: session.expiresAt,
  };
}

/**
 * Imports an existing VEGAFLAIR customer record (pre-digital history) while preventing duplicate imports
 * and flagging conflicting records cleanly.
 */
export async function importExistingClient(
  env: Env,
  input: {
    clientCode?: string;
    fullName: string;
    whatsappPhone?: string | null;
    email?: string | null;
    location?: string | null;
    importSource?: string;
    acquisitionSource?: string;
    relationshipStatus?: string;
  }
) {
  const fullName = input.fullName.trim();
  const normName = normalizeName(fullName);
  const phoneNorm = input.whatsappPhone ? normalizeNigerianPhone(input.whatsappPhone) : { valid: true, e164: null };
  if (input.whatsappPhone && !phoneNorm.valid) {
    return { ok: false as const, status: 400, error: phoneNorm.reason ?? 'Invalid phone format' };
  }

  // Duplicate import check by client_code or exact normalized_name + phone
  if (input.clientCode) {
    const byCode = await env.DB
      .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
      .bind(input.clientCode.trim().toUpperCase())
      .first<ClientRow>();
    if (byCode) {
      return {
        ok: true as const,
        deduplicated: true,
        client: byCode,
        message: `Imported record ${byCode.client_code} already exists; duplicate import prevented.`,
      };
    }
  }

  if (phoneNorm.e164) {
    const byNamePhone = await env.DB
      .prepare(`SELECT * FROM clients WHERE normalized_name = ? AND whatsapp_phone_e164 = ?`)
      .bind(normName, phoneNorm.e164)
      .first<ClientRow>();
    if (byNamePhone) {
      return {
        ok: true as const,
        deduplicated: true,
        client: byNamePhone,
        message: `Duplicate import prevented; matched existing client ${byNamePhone.client_code}.`,
      };
    }

    // Check for conflicting record with same phone & near-match name
    const samePhone = await env.DB
      .prepare(`SELECT * FROM clients WHERE whatsapp_phone_e164 = ?`)
      .bind(phoneNorm.e164)
      .all<ClientRow>();

    for (const c of samePhone.results) {
      const sim = nameSimilarity(fullName, c.full_name);
      if (sim >= 0.55) {
        await env.DB
          .prepare(`UPDATE clients SET account_state = 'review_required', review_reason = ?, updated_at = ? WHERE id = ?`)
          .bind(`Conflicting import entry "${fullName}" shares phone with "${c.full_name}"`, nowIso(), c.id)
          .run();
        return {
          ok: true as const,
          conflictFlagged: true,
          client: c,
          message: `Conflicting imported record flagged for owner review on ${c.client_code}.`,
        };
      }
    }
  }

  const ts = nowIso();
  const id = newUuid();
  const clientCode = input.clientCode?.trim().toUpperCase() || (await generateClientCode(env.DB));
  const acq = normalizeAcquisitionSource(input.acquisitionSource);

  await env.DB
    .prepare(
      `INSERT INTO clients (
         id, tenant_id, client_code, full_name, normalized_name,
         whatsapp_phone_e164, whatsapp_phone_raw, email, location,
         account_state, relationship_status, import_source,
         first_acquisition_source, last_acquisition_source,
         contact_permission, registered_at, updated_at
       ) VALUES (?, 'vegaflair', ?, ?, ?, ?, ?, ?, ?, 'unclaimed', ?, ?, ?, ?, 1, ?, ?)`
    )
    .bind(
      id,
      clientCode,
      fullName,
      normName,
      phoneNorm.e164,
      input.whatsappPhone ?? null,
      input.email?.trim() || null,
      input.location?.trim() || null,
      input.relationshipStatus ?? 'active_client',
      input.importSource ?? 'legacy_atelier_import',
      acq,
      acq,
      ts,
      ts
    )
    .run();

  if (phoneNorm.e164) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
         VALUES (?, ?, 'whatsapp', ?, 1, 0, ?)`
      )
      .bind(newUuid(), id, phoneNorm.e164, ts)
      .run();
  }

  await syncClientToSheets(env, id);

  const created = await env.DB.prepare(`SELECT * FROM clients WHERE id = ?`).bind(id).first<ClientRow>();
  return { ok: true as const, deduplicated: false, client: created! };
}

/**
 * Customer requests a WhatsApp number change or recovery review (routes safely to owner approval).
 */
export async function requestNumberChangeOrRecovery(
  env: Env,
  input: { clientCode: string; newWhatsappPhone: string; fullName: string; reason?: string }
) {
  const phoneNorm = normalizeNigerianPhone(input.newWhatsappPhone);
  if (!phoneNorm.valid || !phoneNorm.e164) {
    return { ok: false as const, status: 400, error: phoneNorm.reason ?? 'Invalid WhatsApp phone number.' };
  }
  const code = input.clientCode.trim().toUpperCase();
  const client = await env.DB
    .prepare(`SELECT * FROM clients WHERE UPPER(client_code) = ?`)
    .bind(code)
    .first<ClientRow>();

  // Always return a calm non-enumerating acknowledgement
  if (client) {
    const ts = nowIso();
    await env.DB
      .prepare(
        `UPDATE clients
         SET account_state = 'review_required', review_reason = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        `Number change / recovery requested by "${input.fullName.trim()}" -> new WhatsApp ${phoneNorm.e164}${input.reason ? ` (${input.reason})` : ''}`,
        ts,
        client.id
      )
      .run();

    await recordAuditLog(env.DB, {
      actorType: 'customer',
      actorId: client.id,
      action: 'number_change_recovery_requested',
      entityType: 'client',
      entityId: client.id,
      details: { requestedNewPhone: phoneNorm.e164, submittedName: input.fullName.trim() },
    });
  }

  return {
    ok: true as const,
    message:
      'Your account recovery request has been queued for VEGAFLAIR atelier review. No private details are changed until ownership is confirmed.',
  };
}

/**
 * Ensures the default owner account exists and authenticates owner sessions.
 */
export async function authenticateOwner(env: Env, passcode: string) {
  const isSim = isSimulatedLocalMode(env);
  const submitted = passcode.trim();

  // Hard guard: never accept the published demonstration passcode outside simulated local mode
  if (!isSim && submitted === PUBLISHED_DEMO_OWNER_PASSCODE) {
    return {
      ok: false as const,
      status: 403,
      code: 'DEMO_PASSCODE_DISABLED',
      error: 'The published demonstration owner passcode is restricted to local simulated mode only.',
    };
  }

  const resolved = resolveExpectedOwnerPasscode(env);
  if (!resolved.ok) {
    return { ok: false as const, status: resolved.status, code: resolved.code, error: resolved.error };
  }

  const expectedHash = await sha256Hex(resolved.passcode);
  const submittedHash = await sha256Hex(submitted);
  const demoHash = await sha256Hex(PUBLISHED_DEMO_OWNER_PASSCODE);

  // Ensure owner user row exists
  const ownerEmail = 'atelier@vegaflair.com';
  let owner = await env.DB
    .prepare(`SELECT id, email, full_name, role, passcode_hash FROM users WHERE email = ?`)
    .bind(ownerEmail)
    .first<{ id: string; email: string; full_name: string; role: string; passcode_hash: string }>();

  if (!owner) {
    const id = newUuid();
    const ts = nowIso();
    await env.DB
      .prepare(
        `INSERT INTO users (id, tenant_id, email, full_name, role, passcode_hash, active, created_at, updated_at)
         VALUES (?, 'vegaflair', ?, 'VEGAFLAIR Creative Director', 'owner', ?, 1, ?, ?)`
      )
      .bind(id, ownerEmail, expectedHash, ts, ts)
      .run();
    owner = { id, email: ownerEmail, full_name: 'VEGAFLAIR Creative Director', role: 'owner', passcode_hash: expectedHash };
  }

  // In non-simulated mode, only match the configured production secret (never a legacy/seeded demo hash)
  const matchesConfigured = timingSafeEqual(submittedHash, expectedHash);
  const matchesStoredNonDemo =
    isSim
      ? timingSafeEqual(submittedHash, owner.passcode_hash)
      : !timingSafeEqual(owner.passcode_hash, demoHash) && timingSafeEqual(submittedHash, owner.passcode_hash);

  if (!matchesConfigured && !matchesStoredNonDemo) {
    return { ok: false as const, status: 401, code: 'INVALID_OWNER_CREDENTIALS', error: 'Invalid owner credentials.' };
  }

  const session = await createSession(env.DB, {
    actorType: 'owner',
    actorId: owner.id,
    clientId: null,
    role: owner.role,
    verificationMode: isSim ? 'simulated_owner_passcode' : 'owner_authenticated',
  });

  await recordAuditLog(env.DB, {
    actorType: 'owner',
    actorId: owner.id,
    action: 'owner_signed_in',
    entityType: 'user',
    entityId: owner.id,
    details: { mode: resolved.mode },
  });

  return {
    ok: true as const,
    owner: { id: owner.id, email: owner.email, fullName: owner.full_name, role: owner.role },
    sessionToken: session.token,
    expiresAt: session.expiresAt,
  };
}
