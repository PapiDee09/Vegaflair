-- VEGAFLAIR Smart Client Intelligence & Automation System
-- Migration 0001: Identity, Auth, Claims, Rate Limiting, and WhatsApp Webhook Foundation

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain TEXT,
  whatsapp_business_number TEXT,
  shopify_storefront_url TEXT,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO tenants (id, name, domain, whatsapp_business_number, shopify_storefront_url, created_at)
VALUES ('vegaflair', 'VEGAFLAIR', 'vegaflair.com', '+2348090000100', 'https://shop.vegaflair.com', '2026-01-01T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'atelier_staff')),
  passcode_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS id_sequences (
  sequence_key TEXT PRIMARY KEY,
  current_value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'vegaflair' REFERENCES tenants(id),
  client_code TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  whatsapp_phone_e164 TEXT,
  whatsapp_phone_raw TEXT,
  email TEXT,
  location TEXT,
  account_state TEXT NOT NULL CHECK (account_state IN ('unclaimed', 'claim_pending', 'active', 'review_required')),
  relationship_status TEXT NOT NULL DEFAULT 'prospect' CHECK (relationship_status IN ('prospect', 'active_client', 'returning_client', 'vip', 'inactive')),
  import_source TEXT NOT NULL DEFAULT 'web_registration',
  first_acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  last_acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  campaign_id TEXT,
  contact_permission INTEGER NOT NULL DEFAULT 1,
  privacy_acknowledged_at TEXT,
  review_reason TEXT,
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_clients_code ON clients(client_code);
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(whatsapp_phone_e164);
CREATE INDEX IF NOT EXISTS idx_clients_norm_name ON clients(normalized_name);
CREATE INDEX IF NOT EXISTS idx_clients_email ON clients(email);
CREATE INDEX IF NOT EXISTS idx_clients_account_state ON clients(account_state);

CREATE TABLE IF NOT EXISTS client_contacts (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  contact_type TEXT NOT NULL CHECK (contact_type IN ('whatsapp', 'phone', 'email')),
  contact_value TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  is_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(client_id, contact_type, contact_value)
);

CREATE INDEX IF NOT EXISTS idx_client_contacts_value ON client_contacts(contact_type, contact_value);

CREATE TABLE IF NOT EXISTS client_identities (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('whatsapp', 'shopify', 'legacy_import')),
  external_id TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(provider, external_id)
);

CREATE TABLE IF NOT EXISTS client_claims (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  claimed_client_code TEXT NOT NULL,
  claimant_phone_e164 TEXT NOT NULL,
  receiving_wa_id TEXT NOT NULL,
  verification_code_hash TEXT NOT NULL,
  verification_mode TEXT NOT NULL DEFAULT 'simulated_whatsapp_otp',
  state TEXT NOT NULL CHECK (state IN ('pending', 'verified', 'rejected', 'expired')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  reviewed_by TEXT,
  review_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_client_claims_client ON client_claims(client_id, state);
CREATE INDEX IF NOT EXISTS idx_client_claims_phone ON client_claims(claimant_phone_e164, state);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('customer', 'owner')),
  actor_id TEXT NOT NULL,
  client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  verification_mode TEXT NOT NULL DEFAULT 'simulated_whatsapp_otp',
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

CREATE TABLE IF NOT EXISTS rate_limits (
  rate_key TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS whatsapp_webhook_inbox (
  id TEXT PRIMARY KEY,
  payload_sha256 TEXT NOT NULL UNIQUE,
  wa_message_id TEXT,
  sender_phone_e164 TEXT,
  receiving_wa_id TEXT,
  signature_verified INTEGER NOT NULL DEFAULT 0,
  raw_payload TEXT NOT NULL,
  processing_state TEXT NOT NULL CHECK (processing_state IN ('received', 'processing', 'processed', 'failed', 'retrying')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_inbox_msg_id ON whatsapp_webhook_inbox(wa_message_id) WHERE wa_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wa_inbox_state ON whatsapp_webhook_inbox(processing_state);
