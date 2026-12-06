import type { Env } from '../types.js';
import { sha256Hex } from '../utils/crypto.js';
import { nowIso } from '../utils/ids.js';
import { isSimulatedLocalMode, PUBLISHED_DEMO_OWNER_PASSCODE } from '../utils/security.js';
import { recordAttributionEvent } from '../services/attribution.js';
import { createEncryptedBackupSnapshot } from '../services/backup.js';
import { ingestUploadedDocument } from '../services/documents.js';
import {
  processSyncOutbox,
  syncAppointmentToSheets,
  syncClientToSheets,
  syncCommunicationToSheets,
  syncDashboardSection,
  syncFittingToSheets,
  syncLeadToSheets,
  syncMeasurementToSheets,
  syncOrderToSheets,
  syncPreferencesToSheets,
} from '../services/sheets.js';

/**
 * Seeds 100% synthetic (fictional) demonstration data covering all 8 prototype roles.
 * Idempotent: skips if synthetic seed clients already exist.
 */
export async function seedSyntheticPrototypeData(env: Env): Promise<{ seeded: boolean; message: string }> {
  if (!isSimulatedLocalMode(env)) {
    return {
      seeded: false,
      message: 'Synthetic prototype seeding is disabled outside simulated local mode.',
    };
  }

  const existing = await env.DB
    .prepare(`SELECT COUNT(*) as cnt FROM clients`)
    .first<{ cnt: number }>();

  if ((existing?.cnt ?? 0) > 0) {
    return { seeded: false, message: 'Database already populated; skipping synthetic seed.' };
  }

  const ts = nowIso();
  const ownerPassHash = await sha256Hex(env.OWNER_DEMO_PASSCODE ?? PUBLISHED_DEMO_OWNER_PASSCODE);

  // 1. Owner account
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO users (id, tenant_id, email, full_name, role, passcode_hash, active, created_at, updated_at)
       VALUES ('owner-vegaflair-001', 'vegaflair', 'atelier@vegaflair.com', 'VEGAFLAIR Creative Director', 'owner', ?, 1, ?, ?)`
    )
    .bind(ownerPassHash, ts, ts)
    .run();

  // 2. Seed sequence starting points past our synthetic records
  const seqs: Array<[string, number]> = [
    ['client', 7],
    ['order_2026', 5],
    ['lead', 4],
    ['appointment', 3],
    ['fitting', 2],
    ['measurement', 2],
    ['communication', 4],
    ['document', 1],
    ['wa_interaction_2026', 3],
    ['backup_2026', 0],
  ];
  for (const [k, v] of seqs) {
    await env.DB
      .prepare(`INSERT OR REPLACE INTO id_sequences (sequence_key, current_value, updated_at) VALUES (?, ?, ?)`)
      .bind(k, v, ts)
      .run();
  }

  // 3. Synthetic Clients covering every demo persona
  const clients = [
    {
      id: 'cli-amara-001',
      code: 'VGF-C-00001',
      name: 'Amara Okonkwo',
      norm: 'amara okonkwo',
      phone: '+2348035550101',
      email: 'amara.okonkwo@example.test',
      loc: 'Victoria Island, Lagos',
      state: 'active',
      rel: 'returning_client',
      imp: 'web_registration',
      src: 'instagram',
      camp: 'ig_autumn_couture_2026',
      review: null,
    },
    {
      id: 'cli-zainab-002',
      code: 'VGF-C-00002',
      name: 'Zainab Bello',
      norm: 'zainab bello',
      phone: '+2348095550102',
      email: 'zainab.bello@example.test',
      loc: 'Maitama, Abuja',
      state: 'unclaimed',
      rel: 'active_client',
      imp: 'legacy_atelier_book_import',
      src: 'customer_referral',
      camp: 'client_referral_2025',
      review: null,
    },
    {
      id: 'cli-tolu-003',
      code: 'VGF-C-00003',
      name: 'Tolu Adeyemi',
      norm: 'tolu adeyemi',
      phone: '+2348125550103',
      email: 'tolu.adeyemi@example.test',
      loc: 'Lekki Phase 1, Lagos',
      state: 'active',
      rel: 'prospect',
      imp: 'web_registration',
      src: 'tiktok',
      camp: 'tiktok_atelier_reel_09',
      review: null,
    },
    {
      id: 'cli-chidinma-004',
      code: 'VGF-C-00004',
      name: 'Chidinma Nwosu',
      norm: 'chidinma nwosu',
      phone: '+2348055550104',
      email: 'chidinma.nwosu@example.test',
      loc: 'Ikoyi, Lagos',
      state: 'claim_pending',
      rel: 'active_client',
      imp: 'legacy_spreadsheet_import',
      src: 'customer_referral',
      camp: null,
      review: null,
    },
    {
      id: 'cli-folake-005',
      code: 'VGF-C-00005',
      name: 'Folake Balogun',
      norm: 'folake balogun',
      phone: null,
      email: 'folake.balogun@example.test',
      loc: 'Ikeja GRA, Lagos',
      state: 'review_required',
      rel: 'active_client',
      imp: 'legacy_atelier_book_import',
      src: 'unknown',
      camp: null,
      review: 'Imported historical atelier record has no WhatsApp number on file — confirm identity with owner.',
    },
    {
      id: 'cli-ngozi-006',
      code: 'VGF-C-00006',
      name: 'Ngozi Eze',
      norm: 'ngozi eze',
      phone: '+2348185550106',
      email: 'ngozi.eze@example.test',
      loc: 'Port Harcourt',
      state: 'active',
      rel: 'active_client',
      imp: 'web_registration',
      src: 'whatsapp_referral',
      camp: null,
      review: null,
    },
    {
      id: 'cli-kemi-007',
      code: 'VGF-C-00007',
      name: 'Kemi Eze',
      norm: 'kemi eze',
      phone: '+2348185550106',
      email: 'kemi.eze@example.test',
      loc: 'Port Harcourt',
      state: 'unclaimed',
      rel: 'prospect',
      imp: 'legacy_atelier_book_import',
      src: 'whatsapp_referral',
      camp: null,
      review: 'Shares household WhatsApp number with Ngozi Eze (VGF-C-00006).',
    },
  ];

  for (const c of clients) {
    await env.DB
      .prepare(
        `INSERT INTO clients (
           id, tenant_id, client_code, full_name, normalized_name,
           whatsapp_phone_e164, whatsapp_phone_raw, email, location,
           account_state, relationship_status, import_source,
           first_acquisition_source, last_acquisition_source, campaign_id,
           contact_permission, privacy_acknowledged_at, review_reason,
           registered_at, updated_at
         ) VALUES (?, 'vegaflair', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
      )
      .bind(
        c.id,
        c.code,
        c.name,
        c.norm,
        c.phone,
        c.phone,
        c.email,
        c.loc,
        c.state,
        c.rel,
        c.imp,
        c.src,
        c.src,
        c.camp,
        c.state === 'active' ? ts : null,
        c.review,
        ts,
        ts
      )
      .run();

    if (c.phone) {
      await env.DB
        .prepare(
          `INSERT OR IGNORE INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
           VALUES (?, ?, 'whatsapp', ?, 1, ?, ?)`
        )
        .bind(`cnt-wa-${c.id}`, c.id, c.phone, c.state === 'active' ? 1 : 0, ts)
        .run();
    }
    if (c.email) {
      await env.DB
        .prepare(
          `INSERT OR IGNORE INTO client_contacts (id, client_id, contact_type, contact_value, is_primary, is_verified, created_at)
           VALUES (?, ?, 'email', ?, 1, 0, ?)`
        )
        .bind(`cnt-em-${c.id}`, c.id, c.email, ts)
        .run();
    }
  }

  // Pending claim for Chidinma Nwosu (demo OTP: 246810)
  const demoOtpHash = await sha256Hex('246810');
  const futureExp = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await env.DB
    .prepare(
      `INSERT INTO client_claims (
         id, client_id, claimed_client_code, claimant_phone_e164, receiving_wa_id,
         verification_code_hash, verification_mode, state, attempt_count, expires_at, created_at, updated_at
       ) VALUES ('claim-chidinma-001', 'cli-chidinma-004', 'VGF-C-00004', '+2348055550104', '2348090000100', ?, 'simulated_whatsapp_otp', 'pending', 0, ?, ?, ?)`
    )
    .bind(demoOtpHash, futureExp, ts, ts)
    .run();

  // 4. Leads
  await env.DB
    .prepare(
      `INSERT INTO leads (
         id, lead_code, client_id, enquiry_date, clothing_interest, occasion, event_date,
         acquisition_source, campaign_id, contact_permission, lead_status, consultation_status,
         follow_up_status, conversion_status, related_order_id, created_at, updated_at
       ) VALUES
       ('lead-001', 'VGF-L-00001', 'cli-amara-001', ?, 'Evening Gown', 'Gala', '2026-12-20', 'instagram', 'ig_autumn_couture_2026', 1, 'converted', 'completed', 'completed', 'converted', 'ord-wa-001', ?, ?),
       ('lead-002', 'VGF-L-00002', 'cli-tolu-003', ?, 'Sculptural Two-Piece', 'Birthday Dinner', '2026-12-28', 'tiktok', 'tiktok_atelier_reel_09', 1, 'follow_up_required', 'in_progress', 'overdue', 'open', NULL, ?, ?),
       ('lead-003', 'VGF-L-00003', 'cli-ngozi-006', ?, 'Bridal Couture', 'Wedding Reception', '2027-01-18', 'whatsapp_referral', NULL, 1, 'consultation_completed', 'completed', 'pending', 'open', NULL, ?, ?)`
    )
    .bind(ts, ts, ts, ts, ts, ts, ts, ts, ts)
    .run();

  // 5. WhatsApp Conversations (one converted, one awaiting owner business acceptance!)
  await env.DB
    .prepare(
      `INSERT INTO whatsapp_conversations (
         id, interaction_ref, client_id, lead_id, wa_phone_e164, workflow_type,
         state, draft_order_json, acquisition_source, campaign_id, order_id, created_at, updated_at
       ) VALUES
       ('conv-001', 'VGF-WA-2026-0001', 'cli-amara-001', 'lead-001', '+2348035550101', 'enquiry_consultation', 'order_created', '{"garmentCategory":"Evening Gown","fabric":"silk","color":"bronze","occasion":"gala"}', 'instagram', 'ig_autumn_couture_2026', 'ord-wa-001', ?, ?),
       ('conv-002', 'VGF-WA-2026-0002', 'cli-ngozi-006', 'lead-003', '+2348185550106', 'enquiry_consultation', 'business_acceptance_pending', '{"garmentCategory":"Bridal Couture","garmentDescription":"Ivory mikado sculpted reception dress with draped waist","fabric":"mikado","color":"ivory","occasion":"wedding","expectedDate":"2027-01-14","measurementsRequired":true}', 'whatsapp_referral', NULL, NULL, ?, ?)`
    )
    .bind(ts, ts, ts, ts)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO whatsapp_messages (id, conversation_id, wa_message_id, direction, body, intent, state_before, state_after, delivery_status, created_at)
       VALUES
       ('wmsg-001', 'conv-002', 'wamid.seed.001', 'inbound', 'Hello VEGAFLAIR (VGF-C-00006), I would like an ivory mikado sculpted reception dress for my wedding on 2027-01-14.', 'enquiry_opened', 'initiated', 'order_details_pending', 'received', ?),
       ('wmsg-002', 'conv-002', 'wamid.seed.002', 'inbound', 'CONFIRM ORDER — please proceed with the ivory mikado bridal reception gown.', 'customer_order_confirmation', 'order_details_pending', 'business_acceptance_pending', 'received', ?)`
    )
    .bind(ts, ts)
    .run();

  // 6. Orders: Independent WhatsApp + Independent Shopify + Historical + Unresolved Shopify Order (NO PAYMENT FIELDS)
  await env.DB
    .prepare(
      `INSERT INTO orders (
         id, order_code, client_id, order_channel, consultation_id,
         shopify_order_id, shopify_order_number,
         garment_category, garment_description, fabric, color, occasion,
         order_date, expected_date, production_status,
         unresolved_client_flag, unresolved_client_payload_json,
         first_acquisition_source, last_acquisition_source, campaign_id,
         internal_notes, created_at, updated_at
       ) VALUES
       ('ord-wa-001', 'VGF-O-2026-0001', 'cli-amara-001', 'whatsapp', 'conv-001', NULL, NULL, 'Evening Gown', 'Draped burnished-bronze silk evening gown with structured bodice', 'Silk', 'Bronze', 'Gala', ?, '2026-12-18', 'ready_for_fitting', 0, NULL, 'instagram', 'instagram', 'ig_autumn_couture_2026', 'First fitting scheduled; waist dart adjustment noted.', ?, ?),
       ('ord-sh-002', 'VGF-O-2026-0002', 'cli-amara-001', 'shopify', NULL, '6100450101', '#VF-1042', 'Editorial Tailoring', '1x Obsidian Sculpted Blazer Dress (Size M / Obsidian)', 'Wool Crepe', 'Obsidian', 'Ready-to-Wear', ?, '2026-12-14', 'in_production', 0, NULL, 'instagram', 'shopify_storefront', 'ig_autumn_couture_2026', 'Independent Shopify storefront order linked to returning client VGF-C-00001.', ?, ?),
       ('ord-his-003', 'VGF-O-2026-0003', 'cli-zainab-002', 'atelier_direct', NULL, NULL, NULL, 'Bespoke Occasion Wear', 'Champagne silk brocade kaftan ensemble (historical atelier record)', 'Silk Brocade', 'Champagne', 'Celebration', ?, '2026-11-10', 'completed', 0, NULL, 'customer_referral', 'customer_referral', 'client_referral_2025', 'Preserved historical order prior to customer digital claim.', ?, ?),
       ('ord-sh-004', 'VGF-O-2026-0004', NULL, 'shopify', NULL, '6100450189', '#VF-1089', 'Evening Gown', '1x Ivory Satin Column Dress (Size S / Ivory)', 'Satin', 'Ivory', 'Storefront Order', ?, '2026-12-22', 'confirmed', 1, '{"reason":"Shopify customer email/phone did not reliably match existing VEGAFLAIR record; owner review required.","customerName":"F. Balogun","email":"f.balogun.shop@example.test","phone":"+2348025550199"}', 'unknown', 'unknown', NULL, 'Unresolved Shopify customer match — review and link to Folake Balogun (VGF-C-00005) if verified.', ?, ?)`
    )
    .bind(ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts)
    .run();

  // 7. Approved Measurements (Version 1 for Amara & Zainab)
  await env.DB
    .prepare(
      `INSERT INTO measurements (
         id, measurement_code, client_id, related_order_id, version_number,
         measurement_date, units, bust, waist, hips, shoulder, sleeve_length,
         arm_circumference, neck, dress_length, garment_length,
         fabric_design_notes, fit_preferences, verification_status, approved_by, approved_at, created_at
       ) VALUES
       ('meas-001', 'VGF-M-00001', 'cli-amara-001', 'ord-wa-001', 1, '2026-11-22', 'in', 36, 28.5, 41, 15.5, 23, 12.5, 14, 60, 60, 'Prefers structured boned bodice with breathable silk lining', 'Tailored waist, relaxed hip drape', 'approved', 'owner-vegaflair-001', ?, ?),
       ('meas-002', 'VGF-M-00002', 'cli-zainab-002', 'ord-his-003', 1, '2026-10-15', 'in', 38, 31, 43, 16, 24, 13, 14.5, 61, 61, 'Imported from physical VEGAFLAIR atelier book #4', 'Graceful modest drape', 'approved', 'owner-vegaflair-001', ?, ?)`
    )
    .bind(ts, ts, ts, ts)
    .run();

  // 8. Client Preferences
  await env.DB
    .prepare(
      `INSERT INTO client_preferences (
         id, client_id, preferred_colors, preferred_fabrics, preferred_silhouettes,
         clothing_interests, fit_preferences, preferred_styles, design_notes, recorded_at, updated_at
       ) VALUES
       ('pref-001', 'cli-amara-001', 'Burnished Bronze, Obsidian, Deep Emerald', 'Duchess Silk, Wool Crepe', 'Sculpted A-Line, Column Gown', 'Evening Gowns, Editorial Tailoring', 'Structured waist with fluid skirt', 'Architectural luxury', 'Loves clean necklines and bespoke draping', ?, ?)`
    )
    .bind(ts, ts)
    .run();

  // 9. Appointments & Fittings
  await env.DB
    .prepare(
      `INSERT INTO appointments (
         id, appointment_code, client_id, related_order_id, appointment_type,
         requested_date, confirmed_date, appointment_status, source_channel,
         reminder_status, owner_notes, created_at, updated_at
       ) VALUES
       ('appt-001', 'VGF-A-00001', 'cli-amara-001', 'ord-wa-001', 'fitting', '2026-12-11', '2026-12-11', 'confirmed', 'whatsapp', 'sent_simulated', 'First atelier fitting for bronze silk gown', ?, ?),
       ('appt-002', 'VGF-A-00002', 'cli-tolu-003', NULL, 'consultation', '2026-12-13', NULL, 'requested', 'whatsapp', 'pending', 'Birthday dinner bespoke two-piece consultation request', ?, ?)`
    )
    .bind(ts, ts, ts, ts)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO fittings (
         id, fitting_code, client_id, related_order_id, appointment_id,
         fitting_date, fitting_status, alteration_notes, outcome, approval_status, created_at, updated_at
       ) VALUES
       ('fit-001', 'VGF-F-00001', 'cli-amara-001', 'ord-wa-001', 'appt-001', '2026-12-11', 'scheduled', 'Check hem clearance with 4-inch heels', 'Pending fitting session', 'pending', ?, ?)`
    )
    .bind(ts, ts)
    .run();

  // 10. Communications
  await env.DB
    .prepare(
      `INSERT INTO communications (
         id, communication_code, client_id, channel, interaction_ref, conversation_type,
         event_timestamp, direction, delivery_status, consultation_outcome,
         follow_up_required, next_action, related_order_id, summary, created_at
       ) VALUES
       ('comm-001', 'VGF-COM-00001', 'cli-amara-001', 'whatsapp', 'VGF-WA-2026-0001', 'enquiry_consultation', ?, 'outbound', 'simulated_sent', 'order_created', 0, 'Complete first fitting', 'ord-wa-001', 'Order VGF-O-2026-0001 confirmed after WhatsApp consultation', ?),
       ('comm-002', 'VGF-COM-00002', 'cli-ngozi-006', 'whatsapp', 'VGF-WA-2026-0002', 'enquiry_consultation', ?, 'inbound', 'received', 'business_acceptance_pending', 1, 'Owner acceptance to generate Order ID', NULL, 'Client confirmed bridal reception gown details; awaiting atelier acceptance', ?)`
    )
    .bind(ts, ts, ts, ts)
    .run();

  // 11. Truthful Attribution Events matching the seeded records
  const attrEvents: Array<Parameters<typeof recordAttributionEvent>[1]> = [
    { eventType: 'website_visit', clientId: 'cli-amara-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026' },
    { eventType: 'registration_completed', clientId: 'cli-amara-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026' },
    { eventType: 'whatsapp_action_clicked', clientId: 'cli-amara-001', conversationId: 'conv-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026' },
    { eventType: 'incoming_enquiry_received', clientId: 'cli-amara-001', leadId: 'lead-001', conversationId: 'conv-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026' },
    { eventType: 'consultation_completed', clientId: 'cli-amara-001', leadId: 'lead-001', conversationId: 'conv-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026' },
    { eventType: 'order_created', clientId: 'cli-amara-001', orderId: 'ord-wa-001', leadId: 'lead-001', conversationId: 'conv-001', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026', orderChannel: 'whatsapp' },
    { eventType: 'shopify_order_received', clientId: 'cli-amara-001', orderId: 'ord-sh-002', acquisitionSource: 'instagram', campaignId: 'ig_autumn_couture_2026', orderChannel: 'shopify' },
    { eventType: 'returning_customer_order', clientId: 'cli-amara-001', orderId: 'ord-sh-002', acquisitionSource: 'instagram', orderChannel: 'shopify' },
    { eventType: 'website_visit', clientId: 'cli-tolu-003', acquisitionSource: 'tiktok', campaignId: 'tiktok_atelier_reel_09' },
    { eventType: 'registration_completed', clientId: 'cli-tolu-003', acquisitionSource: 'tiktok', campaignId: 'tiktok_atelier_reel_09' },
    { eventType: 'whatsapp_action_clicked', clientId: 'cli-tolu-003', acquisitionSource: 'tiktok', campaignId: 'tiktok_atelier_reel_09' },
    { eventType: 'incoming_enquiry_received', clientId: 'cli-ngozi-006', leadId: 'lead-003', conversationId: 'conv-002', acquisitionSource: 'whatsapp_referral' },
    { eventType: 'consultation_completed', clientId: 'cli-ngozi-006', leadId: 'lead-003', conversationId: 'conv-002', acquisitionSource: 'whatsapp_referral' },
    { eventType: 'shopify_order_received', orderId: 'ord-sh-004', acquisitionSource: 'unknown', orderChannel: 'shopify' },
  ];
  for (const ev of attrEvents) {
    await recordAttributionEvent(env.DB, ev);
  }

  // 12. Sample Uploaded Measurement Note Pending Human Review (demonstrates uncertainty highlighting!)
  const sampleNote = [
    'VEGAFLAIR ATELIER MEASUREMENT SHEET',
    'Client: Amara Okonkwo',
    'Client ID: VGF-C-00001',
    'Phone: 0803 555 0101',
    'Date: 2026-12-05',
    'Units: inches',
    'Bust: 36.5',
    'Waist: 28?',
    'Hips: 41.5',
    'Shoulder width: 15.5',
    'Sleeve length: 23.5',
    'Dress length: 60.5',
    'Fabric notes: Burnished bronze duchess silk with soft champagne lining',
    'Alteration notes: Confirm waist ease after first fitting',
    'Fit preferences: Structured bodice, effortless movement',
  ].join('\n');

  await ingestUploadedDocument(env, {
    filename: 'amara-dec2026-fitting-notes.txt',
    mimeType: 'text/plain',
    bytes: new TextEncoder().encode(sampleNote),
    uploadedBy: 'owner-vegaflair-001',
    hintClientId: 'cli-amara-001',
    hintOrderId: 'ord-wa-001',
  });

  // 13. Project all 9 required sections to Sheets Simulator
  for (const c of clients) await syncClientToSheets(env, c.id);
  for (const oid of ['ord-wa-001', 'ord-sh-002', 'ord-his-003', 'ord-sh-004']) await syncOrderToSheets(env, oid);
  for (const mid of ['meas-001', 'meas-002']) await syncMeasurementToSheets(env, mid);
  for (const lid of ['lead-001', 'lead-002', 'lead-003']) await syncLeadToSheets(env, lid);
  for (const aid of ['appt-001', 'appt-002']) await syncAppointmentToSheets(env, aid);
  await syncFittingToSheets(env, 'fit-001');
  await syncPreferencesToSheets(env, 'cli-amara-001');
  for (const cid of ['comm-001', 'comm-002']) await syncCommunicationToSheets(env, cid);
  await syncDashboardSection(env);
  await processSyncOutbox(env, 100);

  // 14. Create an initial verified cold backup snapshot
  await createEncryptedBackupSnapshot(env, 'owner-vegaflair-001');

  return { seeded: true, message: 'Seeded synthetic VEGAFLAIR prototype dataset with 7 fictional clients, dual-channel orders, document review item, 9-section Sheets projection, and initial encrypted cold backup.' };
}
