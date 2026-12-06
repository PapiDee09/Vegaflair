import type { D1Database, R2Bucket } from '@cloudflare/workers-types';

export interface StorageBlob {
  key: string;
  body: Uint8Array;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

export interface ObjectStoreAdapter {
  readonly mode: 'cloudflare_r2' | 'local_encrypted_r2_sim' | 'memory_sim';
  put(key: string, data: Uint8Array, metadata?: Record<string, string>): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix?: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

export interface OcrResult {
  text: string;
  confidence: number | null;
  engine: string;
  warnings: string[];
}

export interface OcrAdapter {
  readonly mode: 'local_tesseract_wasm' | 'remote_ocr_service' | 'unavailable';
  recognizeImage(bytes: Uint8Array, mimeType: string): Promise<OcrResult>;
}

export interface Env {
  DB: D1Database;
  BACKUPS_BUCKET?: R2Bucket;
  DOCUMENTS_BUCKET?: R2Bucket;
  // Runtime adapters injected for local Node dev/testing; fall back to R2 or in-memory in Worker
  LOCAL_BACKUP_STORE?: ObjectStoreAdapter;
  LOCAL_DOCUMENT_STORE?: ObjectStoreAdapter;
  OCR_ADAPTER?: OcrAdapter;
  STATIC_ASSETS?: (pathname: string) => Promise<Response | null>;

  // Config vars
  ENVIRONMENT?: string;
  TENANT_ID?: string;
  BRAND_NAME?: string;
  SHOPIFY_STOREFRONT_URL?: string;
  WHATSAPP_BUSINESS_NUMBER?: string;
  WHATSAPP_RECEIVING_WA_ID?: string;
  SIMULATION_MODE?: string;
  GOOGLE_SHEETS_MODE?: string;
  BACKUP_ADAPTER_MODE?: string;
  PUBLIC_APP_URL?: string;
  MOBILE_UPLOAD_BASE_URL?: string;
  OCR_SERVICE_URL?: string;

  // Secrets (from .dev.vars or Worker secrets — never hardcoded in production)
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  SHOPIFY_WEBHOOK_SECRET?: string;
  BACKUP_ENCRYPTION_KEY?: string;
  OWNER_PASSCODE?: string;
  OWNER_DEMO_PASSCODE?: string;
  SESSION_SIGNING_SECRET?: string;
  GOOGLE_SHEETS_SPREADSHEET_ID?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
}

export const NINE_SHEET_SECTIONS = [
  'Clients',
  'Measurements',
  'Orders',
  'Leads',
  'Fittings',
  'Client Preferences',
  'Appointments',
  'Communication',
  'Dashboard',
] as const;

export type SheetSection = (typeof NINE_SHEET_SECTIONS)[number];

export const ACCOUNT_STATES = [
  'unclaimed',
  'claim_pending',
  'active',
  'review_required',
] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

export const CLAIM_STATES = [
  'pending',
  'verified',
  'rejected',
  'expired',
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

export const ORDER_STAGES = [
  'pending',
  'confirmed',
  'measurements_required',
  'design_preparation',
  'in_production',
  'ready_for_fitting',
  'alterations',
  'ready_for_pickup',
  'completed',
  'cancelled',
] as const;
export type OrderStage = (typeof ORDER_STAGES)[number];

export const CONVERSATION_STATES = [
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
  'escalated_to_owner',
] as const;
export type ConversationState = (typeof CONVERSATION_STATES)[number];

export const ACQUISITION_SOURCES = [
  'instagram',
  'tiktok',
  'facebook',
  'whatsapp_referral',
  'customer_referral',
  'direct_website',
  'google_search',
  'shopify_storefront',
  'other_campaign',
  'unknown',
] as const;
export type AcquisitionSource = (typeof ACQUISITION_SOURCES)[number];

export const ATTRIBUTION_EVENTS = [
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
  'returning_customer_order',
] as const;
export type AttributionEventType = (typeof ATTRIBUTION_EVENTS)[number];

export interface AuthSession {
  id: string;
  actor_type: 'customer' | 'owner';
  actor_id: string;
  client_id: string | null;
  role: string;
  verification_mode: string;
  expires_at: string;
}

export interface ClientRow {
  id: string;
  tenant_id: string;
  client_code: string;
  full_name: string;
  normalized_name: string;
  whatsapp_phone_e164: string | null;
  whatsapp_phone_raw: string | null;
  email: string | null;
  location: string | null;
  account_state: AccountState;
  relationship_status: string;
  import_source: string;
  first_acquisition_source: string;
  last_acquisition_source: string;
  campaign_id: string | null;
  contact_permission: number;
  privacy_acknowledged_at: string | null;
  review_reason: string | null;
  registered_at: string;
  updated_at: string;
}

export interface OrderRow {
  id: string;
  order_code: string;
  client_id: string | null;
  order_channel: 'whatsapp' | 'shopify' | 'atelier_direct';
  consultation_id: string | null;
  shopify_order_id: string | null;
  shopify_order_number: string | null;
  garment_category: string;
  garment_description: string | null;
  fabric: string | null;
  color: string | null;
  occasion: string | null;
  order_date: string;
  expected_date: string | null;
  production_status: OrderStage;
  unresolved_client_flag: number;
  unresolved_client_payload_json: string | null;
  first_acquisition_source: string;
  last_acquisition_source: string;
  campaign_id: string | null;
  internal_notes: string | null;
  created_at: string;
  updated_at: string;
}
