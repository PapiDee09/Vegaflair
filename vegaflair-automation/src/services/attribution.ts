import type { D1Database } from '@cloudflare/workers-types';
import type { AcquisitionSource, AttributionEventType } from '../types.js';
import { ACQUISITION_SOURCES } from '../types.js';
import { newUuid, nowIso } from '../utils/ids.js';

export function normalizeAcquisitionSource(raw: string | null | undefined): AcquisitionSource {
  if (!raw) return 'unknown';
  const s = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if ((ACQUISITION_SOURCES as readonly string[]).includes(s)) {
    return s as AcquisitionSource;
  }
  if (s === 'ig' || s.includes('instagram')) return 'instagram';
  if (s === 'tt' || s.includes('tiktok')) return 'tiktok';
  if (s === 'fb' || s.includes('facebook') || s.includes('meta_ads')) return 'facebook';
  if (s.includes('whatsapp')) return 'whatsapp_referral';
  if (s.includes('referral') || s.includes('friend')) return 'customer_referral';
  if (s === 'direct' || s.includes('website') || s.includes('vegaflair.com')) return 'direct_website';
  if (s.includes('google') || s.includes('organic')) return 'google_search';
  if (s.includes('shopify') || s.includes('storefront')) return 'shopify_storefront';
  if (s && s !== 'none' && s !== 'null' && s !== 'undefined') return 'other_campaign';
  return 'unknown';
}

export interface RecordAttributionInput {
  eventType: AttributionEventType;
  clientId?: string | null;
  orderId?: string | null;
  leadId?: string | null;
  conversationId?: string | null;
  acquisitionSource?: string | null;
  campaignId?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  orderChannel?: string | null;
  metadata?: Record<string, unknown>;
}

export async function recordAttributionEvent(
  db: D1Database,
  input: RecordAttributionInput
): Promise<string> {
  const id = newUuid();
  const source = normalizeAcquisitionSource(input.acquisitionSource ?? input.utmSource);

  // Prevent duplicate order_created / shopify_order_received counting for the same order_id + event_type
  if (
    input.orderId &&
    (input.eventType === 'order_created' ||
      input.eventType === 'shopify_order_received' ||
      input.eventType === 'returning_customer_order')
  ) {
    const existing = await db
      .prepare(`SELECT id FROM attribution_events WHERE order_id = ? AND event_type = ? LIMIT 1`)
      .bind(input.orderId, input.eventType)
      .first<{ id: string }>();
    if (existing) {
      return existing.id;
    }
  }

  await db
    .prepare(
      `INSERT INTO attribution_events (
         id, event_type, client_id, order_id, lead_id, conversation_id,
         acquisition_source, campaign_id, utm_source, utm_medium, utm_campaign,
         order_channel, metadata_json, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      input.eventType,
      input.clientId ?? null,
      input.orderId ?? null,
      input.leadId ?? null,
      input.conversationId ?? null,
      source,
      input.campaignId ?? input.utmCampaign ?? null,
      input.utmSource ?? null,
      input.utmMedium ?? null,
      input.utmCampaign ?? null,
      input.orderChannel ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      nowIso()
    )
    .run();

  return id;
}

export interface ConversionOverview {
  demoNotice: string;
  eventCounts: Record<string, number>;
  sourceBreakdown: Array<{
    source: string;
    clients: number;
    leads: number;
    whatsappClicks: number;
    enquiriesReceived: number;
    consultationsCompleted: number;
    whatsappOrders: number;
    shopifyOrders: number;
    totalOrders: number;
    conversionRatePct: number;
  }>;
  funnels: Array<{
    label: string;
    steps: Array<{ stage: string; count: number }>;
  }>;
  channelTotals: {
    whatsappOrders: number;
    shopifyOrders: number;
    atelierDirectOrders: number;
    totalOrders: number;
    unknownAttributionOrders: number;
  };
}

export async function getConversionOverview(db: D1Database): Promise<ConversionOverview> {
  const eventRows = await db
    .prepare(`SELECT event_type, COUNT(*) as cnt FROM attribution_events GROUP BY event_type`)
    .all<{ event_type: string; cnt: number }>();

  const eventCounts: Record<string, number> = {};
  for (const r of eventRows.results) {
    eventCounts[r.event_type] = Number(r.cnt);
  }

  const clientBySource = await db
    .prepare(`SELECT first_acquisition_source as src, COUNT(*) as cnt FROM clients GROUP BY first_acquisition_source`)
    .all<{ src: string; cnt: number }>();

  const leadsBySource = await db
    .prepare(`SELECT acquisition_source as src, COUNT(*) as cnt FROM leads GROUP BY acquisition_source`)
    .all<{ src: string; cnt: number }>();

  const eventsBySource = await db
    .prepare(
      `SELECT acquisition_source as src, event_type, COUNT(*) as cnt
       FROM attribution_events
       GROUP BY acquisition_source, event_type`
    )
    .all<{ src: string; event_type: string; cnt: number }>();

  // Count distinct confirmed/non-cancelled orders once per order record
  const ordersBySourceChannel = await db
    .prepare(
      `SELECT first_acquisition_source as src, order_channel, COUNT(*) as cnt
       FROM orders
       WHERE production_status != 'cancelled'
       GROUP BY first_acquisition_source, order_channel`
    )
    .all<{ src: string; order_channel: string; cnt: number }>();

  const sourceSet = new Set<string>(['instagram', 'tiktok', 'customer_referral', 'direct_website', 'shopify_storefront', 'unknown']);
  for (const r of clientBySource.results) sourceSet.add(r.src || 'unknown');
  for (const r of leadsBySource.results) sourceSet.add(r.src || 'unknown');
  for (const r of eventsBySource.results) sourceSet.add(r.src || 'unknown');
  for (const r of ordersBySourceChannel.results) sourceSet.add(r.src || 'unknown');

  const clientMap = new Map(clientBySource.results.map((r) => [r.src || 'unknown', Number(r.cnt)]));
  const leadMap = new Map(leadsBySource.results.map((r) => [r.src || 'unknown', Number(r.cnt)]));
  const evMap = new Map<string, number>();
  for (const r of eventsBySource.results) {
    evMap.set(`${r.src || 'unknown'}:${r.event_type}`, Number(r.cnt));
  }
  const ordMap = new Map<string, number>();
  for (const r of ordersBySourceChannel.results) {
    ordMap.set(`${r.src || 'unknown'}:${r.order_channel}`, Number(r.cnt));
  }

  let whatsappOrdersTotal = 0;
  let shopifyOrdersTotal = 0;
  let atelierOrdersTotal = 0;
  let unknownAttributionOrders = 0;

  const sourceBreakdown = Array.from(sourceSet).map((source) => {
    const clients = clientMap.get(source) ?? 0;
    const leads = leadMap.get(source) ?? 0;
    const whatsappClicks = evMap.get(`${source}:whatsapp_action_clicked`) ?? 0;
    const enquiriesReceived = evMap.get(`${source}:incoming_enquiry_received`) ?? 0;
    const consultationsCompleted = evMap.get(`${source}:consultation_completed`) ?? 0;
    const waOrders = ordMap.get(`${source}:whatsapp`) ?? 0;
    const shOrders = ordMap.get(`${source}:shopify`) ?? 0;
    const directOrders = ordMap.get(`${source}:atelier_direct`) ?? 0;
    const totalOrders = waOrders + shOrders + directOrders;

    whatsappOrdersTotal += waOrders;
    shopifyOrdersTotal += shOrders;
    atelierOrdersTotal += directOrders;
    if (source === 'unknown') {
      unknownAttributionOrders += totalOrders;
    }

    const denom = Math.max(leads, clients, enquiriesReceived, totalOrders);
    const conversionRatePct = denom > 0 ? Math.round((totalOrders / denom) * 100) : 0;

    return {
      source,
      clients,
      leads,
      whatsappClicks,
      enquiriesReceived,
      consultationsCompleted,
      whatsappOrders: waOrders,
      shopifyOrders: shOrders,
      totalOrders,
      conversionRatePct,
    };
  });

  // Truthful funnels derived directly from stored events & orders
  const getEv = (src: string, ev: string) => evMap.get(`${src}:${ev}`) ?? 0;
  const getOrd = (src: string, ch: string) => ordMap.get(`${src}:${ch}`) ?? 0;

  const funnels = [
    {
      label: 'Instagram → WhatsApp → Consultation → Order',
      steps: [
        { stage: 'Instagram Clicks / Arrivals', count: getEv('instagram', 'whatsapp_action_clicked') + getEv('instagram', 'website_visit') },
        { stage: 'Verified WhatsApp Enquiries', count: getEv('instagram', 'incoming_enquiry_received') },
        { stage: 'Consultations Completed', count: getEv('instagram', 'consultation_completed') },
        { stage: 'Confirmed WhatsApp Orders', count: getOrd('instagram', 'whatsapp') },
      ],
    },
    {
      label: 'TikTok → Website → WhatsApp → Order',
      steps: [
        { stage: 'TikTok Website Visits / Regs', count: getEv('tiktok', 'website_visit') + getEv('tiktok', 'registration_completed') },
        { stage: 'WhatsApp Action Clicked', count: getEv('tiktok', 'whatsapp_action_clicked') },
        { stage: 'Verified Enquiries', count: getEv('tiktok', 'incoming_enquiry_received') },
        { stage: 'Confirmed Orders', count: getOrd('tiktok', 'whatsapp') + getOrd('tiktok', 'shopify') },
      ],
    },
    {
      label: 'Instagram → Shopify → Order',
      steps: [
        { stage: 'Instagram Clients / Clicks', count: clientMap.get('instagram') ?? 0 },
        { stage: 'Shopify Orders (Instagram Attributed)', count: getOrd('instagram', 'shopify') },
      ],
    },
    {
      label: 'Direct Shopify → Order',
      steps: [
        { stage: 'Shopify Storefront Orders', count: getOrd('shopify_storefront', 'shopify') + getOrd('direct_website', 'shopify') },
      ],
    },
    {
      label: 'Referral → Consultation → Order',
      steps: [
        { stage: 'Referred Clients', count: (clientMap.get('customer_referral') ?? 0) + (clientMap.get('whatsapp_referral') ?? 0) },
        { stage: 'Consultations Completed', count: getEv('customer_referral', 'consultation_completed') + getEv('whatsapp_referral', 'consultation_completed') },
        { stage: 'Confirmed Orders', count: getOrd('customer_referral', 'whatsapp') + getOrd('whatsapp_referral', 'whatsapp') + getOrd('customer_referral', 'shopify') },
      ],
    },
  ];

  return {
    demoNotice: 'Prototype demonstration metrics calculated truthfully from local synthetic events (no revenue/payment metrics).',
    eventCounts,
    sourceBreakdown,
    funnels,
    channelTotals: {
      whatsappOrders: whatsappOrdersTotal,
      shopifyOrders: shopifyOrdersTotal,
      atelierDirectOrders: atelierOrdersTotal,
      totalOrders: whatsappOrdersTotal + shopifyOrdersTotal + atelierOrdersTotal,
      unknownAttributionOrders,
    },
  };
}
