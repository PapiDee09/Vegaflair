-- VEGAFLAIR Smart Client Intelligence & Automation System
-- Migration 0002: Leads, Conversations, Orders (No Payments), Appointments, Fittings,
-- Measurements, Preferences, Communications, Documents, Attribution, Sync Outbox, Backups, Audit

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  lead_code TEXT NOT NULL UNIQUE,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  enquiry_date TEXT NOT NULL,
  clothing_interest TEXT,
  occasion TEXT,
  event_date TEXT,
  acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  campaign_id TEXT,
  contact_permission INTEGER NOT NULL DEFAULT 1,
  lead_status TEXT NOT NULL DEFAULT 'new' CHECK (lead_status IN ('new', 'contacted', 'consultation_scheduled', 'consultation_completed', 'follow_up_required', 'converted', 'closed_unconverted')),
  consultation_status TEXT NOT NULL DEFAULT 'not_started' CHECK (consultation_status IN ('not_started', 'requested', 'in_progress', 'completed', 'cancelled')),
  follow_up_status TEXT NOT NULL DEFAULT 'none' CHECK (follow_up_status IN ('none', 'pending', 'overdue', 'completed')),
  follow_up_due_at TEXT,
  conversion_status TEXT NOT NULL DEFAULT 'open' CHECK (conversion_status IN ('open', 'converted', 'not_converted')),
  related_order_id TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_leads_client ON leads(client_id);
CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(lead_status);

CREATE TABLE IF NOT EXISTS whatsapp_conversations (
  id TEXT PRIMARY KEY,
  interaction_ref TEXT NOT NULL UNIQUE,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL,
  wa_phone_e164 TEXT,
  workflow_type TEXT NOT NULL DEFAULT 'enquiry_consultation' CHECK (workflow_type IN ('enquiry_consultation', 'appointment_fitting')),
  state TEXT NOT NULL CHECK (state IN (
    'initiated',
    'message_received',
    'enquiry_open',
    'consultation_in_progress',
    'follow_up_required',
    'order_details_pending',
    'customer_confirmed',
    'business_acceptance_pending',
    'order_created',
    'closed_without_order',
    'escalated_to_owner'
  )),
  draft_order_json TEXT,
  acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  campaign_id TEXT,
  order_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wa_conv_client ON whatsapp_conversations(client_id);
CREATE INDEX IF NOT EXISTS idx_wa_conv_phone ON whatsapp_conversations(wa_phone_e164);
CREATE INDEX IF NOT EXISTS idx_wa_conv_state ON whatsapp_conversations(state);

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
  wa_message_id TEXT UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body TEXT NOT NULL,
  intent TEXT,
  state_before TEXT,
  state_after TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'simulated_delivered',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wa_messages_conv ON whatsapp_messages(conversation_id, created_at);

-- Orders table: Explicitly excludes all payment, deposit, balance, and revenue fields.
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_code TEXT NOT NULL UNIQUE,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  order_channel TEXT NOT NULL CHECK (order_channel IN ('whatsapp', 'shopify', 'atelier_direct')),
  consultation_id TEXT REFERENCES whatsapp_conversations(id) ON DELETE SET NULL,
  shopify_order_id TEXT UNIQUE,
  shopify_order_number TEXT,
  garment_category TEXT NOT NULL,
  garment_description TEXT,
  fabric TEXT,
  color TEXT,
  occasion TEXT,
  order_date TEXT NOT NULL,
  expected_date TEXT,
  production_status TEXT NOT NULL DEFAULT 'pending' CHECK (production_status IN (
    'pending',
    'confirmed',
    'measurements_required',
    'design_preparation',
    'in_production',
    'ready_for_fitting',
    'alterations',
    'ready_for_pickup',
    'completed',
    'cancelled'
  )),
  unresolved_client_flag INTEGER NOT NULL DEFAULT 0,
  unresolved_client_payload_json TEXT,
  first_acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  last_acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  campaign_id TEXT,
  internal_notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_client ON orders(client_id);
CREATE INDEX IF NOT EXISTS idx_orders_channel ON orders(order_channel);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(production_status);
CREATE INDEX IF NOT EXISTS idx_orders_shopify ON orders(shopify_order_id);

CREATE TABLE IF NOT EXISTS shopify_webhook_inbox (
  id TEXT PRIMARY KEY,
  delivery_key TEXT NOT NULL UNIQUE,
  payload_sha256 TEXT NOT NULL,
  topic TEXT NOT NULL,
  shopify_order_id TEXT,
  hmac_verified INTEGER NOT NULL DEFAULT 0,
  raw_payload TEXT NOT NULL,
  processing_state TEXT NOT NULL CHECK (processing_state IN ('received', 'processing', 'processed', 'failed')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT
);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  appointment_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  related_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  appointment_type TEXT NOT NULL CHECK (appointment_type IN ('consultation', 'fitting', 'pickup')),
  requested_date TEXT NOT NULL,
  confirmed_date TEXT,
  appointment_status TEXT NOT NULL DEFAULT 'requested' CHECK (appointment_status IN ('requested', 'confirmed', 'completed', 'cancelled', 'rescheduled')),
  source_channel TEXT NOT NULL DEFAULT 'whatsapp',
  reminder_status TEXT NOT NULL DEFAULT 'pending' CHECK (reminder_status IN ('pending', 'sent_simulated', 'skipped')),
  owner_notes TEXT,
  completion_outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_appointments_client ON appointments(client_id);
CREATE INDEX IF NOT EXISTS idx_appointments_order ON appointments(related_order_id);

CREATE TABLE IF NOT EXISTS fittings (
  id TEXT PRIMARY KEY,
  fitting_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  related_order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  appointment_id TEXT REFERENCES appointments(id) ON DELETE SET NULL,
  fitting_date TEXT NOT NULL,
  fitting_status TEXT NOT NULL DEFAULT 'scheduled' CHECK (fitting_status IN ('scheduled', 'in_progress', 'alterations_needed', 'approved', 'completed', 'cancelled')),
  alteration_notes TEXT,
  outcome TEXT,
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'needs_alteration')),
  follow_up_date TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fittings_client ON fittings(client_id);
CREATE INDEX IF NOT EXISTS idx_fittings_order ON fittings(related_order_id);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_owner_id TEXT NOT NULL,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  scope TEXT NOT NULL DEFAULT 'document_upload_only',
  expires_at TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  max_files INTEGER NOT NULL DEFAULT 10,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  document_code TEXT NOT NULL UNIQUE,
  upload_session_id TEXT REFERENCES upload_sessions(id) ON DELETE SET NULL,
  uploaded_by TEXT NOT NULL,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  proposed_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  proposed_match_confidence REAL DEFAULT 0,
  related_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  parsing_status TEXT NOT NULL CHECK (parsing_status IN ('staged', 'parsing', 'extracted', 'review_required', 'approved', 'rejected', 'failed')),
  raw_extracted_text TEXT,
  extracted_fields_json TEXT,
  uncertainty_flags_json TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_decision TEXT CHECK (review_decision IN ('approved', 'rejected')),
  review_notes TEXT,
  approved_measurement_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(parsing_status);
CREATE INDEX IF NOT EXISTS idx_documents_client ON documents(client_id);

CREATE TABLE IF NOT EXISTS measurements (
  id TEXT PRIMARY KEY,
  measurement_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  related_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  version_number INTEGER NOT NULL DEFAULT 1,
  measurement_date TEXT NOT NULL,
  units TEXT NOT NULL DEFAULT 'in' CHECK (units IN ('in', 'cm')),
  bust REAL,
  waist REAL,
  hips REAL,
  shoulder REAL,
  sleeve_length REAL,
  arm_circumference REAL,
  neck REAL,
  dress_length REAL,
  garment_length REAL,
  other_measurements_json TEXT,
  fabric_design_notes TEXT,
  alteration_notes TEXT,
  fit_preferences TEXT,
  source_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  verification_status TEXT NOT NULL DEFAULT 'approved' CHECK (verification_status IN ('pending_review', 'approved', 'rejected', 'superseded')),
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_measurements_client ON measurements(client_id, version_number DESC);

CREATE TABLE IF NOT EXISTS client_preferences (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  preferred_colors TEXT,
  preferred_fabrics TEXT,
  preferred_silhouettes TEXT,
  clothing_interests TEXT,
  fit_preferences TEXT,
  preferred_styles TEXT,
  design_notes TEXT,
  recorded_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS communications (
  id TEXT PRIMARY KEY,
  communication_code TEXT NOT NULL UNIQUE,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  interaction_ref TEXT,
  conversation_type TEXT NOT NULL,
  event_timestamp TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'internal')),
  delivery_status TEXT NOT NULL DEFAULT 'recorded',
  consultation_outcome TEXT,
  follow_up_required INTEGER NOT NULL DEFAULT 0,
  next_action TEXT,
  related_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  summary TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_communications_client ON communications(client_id, event_timestamp DESC);

CREATE TABLE IF NOT EXISTS attribution_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'website_visit',
    'registration_started',
    'registration_completed',
    'client_activated',
    'whatsapp_action_clicked',
    'incoming_enquiry_received',
    'consultation_confirmed',
    'consultation_completed',
    'appointment_requested',
    'appointment_confirmed',
    'order_initiated',
    'order_created',
    'shopify_order_received',
    'order_completed',
    'returning_customer_order'
  )),
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES whatsapp_conversations(id) ON DELETE SET NULL,
  acquisition_source TEXT NOT NULL DEFAULT 'unknown',
  campaign_id TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  order_channel TEXT,
  metadata_json TEXT,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attr_event_type ON attribution_events(event_type);
CREATE INDEX IF NOT EXISTS idx_attr_source ON attribution_events(acquisition_source);
CREATE INDEX IF NOT EXISTS idx_attr_order ON attribution_events(order_id);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL DEFAULT 'google_sheets',
  section TEXT NOT NULL CHECK (section IN (
    'Clients',
    'Measurements',
    'Orders',
    'Leads',
    'Fittings',
    'Client Preferences',
    'Appointments',
    'Communication',
    'Dashboard'
  )),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'synced', 'failed')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(status, next_retry_at);

CREATE TABLE IF NOT EXISTS sheets_projection (
  section TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  row_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (section, entity_id)
);

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_manifests (
  id TEXT PRIMARY KEY,
  backup_code TEXT NOT NULL UNIQUE,
  adapter TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  encryption_alg TEXT NOT NULL DEFAULT 'AES-256-GCM',
  iv_hex TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  record_counts_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'verified')),
  error_message TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_logs(created_at DESC);
