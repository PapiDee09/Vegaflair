import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env, OcrAdapter } from '../src/types.js';
import { MemoryObjectStore } from '../src/adapters/storage.js';
import { applyMigrationsFromDir, NodeSqliteD1Database } from '../src/db/d1-node-adapter.js';
import { authenticateOwner } from '../src/services/identity.js';
import { handleWorkerRequest } from '../src/worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '..', 'migrations');

export interface TestHarness {
  d1: NodeSqliteD1Database;
  env: Env;
  ownerToken: string;
  request(pathname: string, init?: RequestInit): Promise<{ status: number; json: Record<string, unknown>; text: string; headers: Headers }>;
  close(): void;
}

export async function createTestHarness(options?: {
  envOverrides?: Partial<Env>;
  ocrAdapter?: OcrAdapter;
  skipOwnerBootstrap?: boolean;
}): Promise<TestHarness> {
  const d1 = new NodeSqliteD1Database(':memory:');
  applyMigrationsFromDir(d1, migrationsDir);

  const env: Env = {
    DB: d1.asD1(),
    LOCAL_BACKUP_STORE: new MemoryObjectStore('local_encrypted_r2_sim'),
    LOCAL_DOCUMENT_STORE: new MemoryObjectStore('memory_sim'),
    OCR_ADAPTER: options?.ocrAdapter,
    ENVIRONMENT: 'test',
    TENANT_ID: 'vegaflair',
    BRAND_NAME: 'VEGAFLAIR',
    SHOPIFY_STOREFRONT_URL: 'https://shop.vegaflair.com',
    WHATSAPP_BUSINESS_NUMBER: '+2348090000100',
    WHATSAPP_RECEIVING_WA_ID: '2348090000100',
    SIMULATION_MODE: 'true',
    GOOGLE_SHEETS_MODE: 'simulated',
    BACKUP_ADAPTER_MODE: 'local_encrypted_r2_sim',
    MOBILE_UPLOAD_BASE_URL: 'http://192.168.1.50:8787',
    WHATSAPP_VERIFY_TOKEN: 'test-verify-token',
    WHATSAPP_APP_SECRET: 'test-meta-app-secret',
    SHOPIFY_WEBHOOK_SECRET: 'test-shopify-secret',
    OWNER_DEMO_PASSCODE: 'test-owner-pass',
    BACKUP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ...(options?.envOverrides ?? {}),
  };

  let ownerToken = '';
  if (!options?.skipOwnerBootstrap) {
    const ownerPass = env.OWNER_PASSCODE ?? env.OWNER_DEMO_PASSCODE ?? 'test-owner-pass';
    const ownerAuth = await authenticateOwner(env, ownerPass);
    if (!ownerAuth.ok) throw new Error(`Failed to bootstrap test owner: ${ownerAuth.error}`);
    ownerToken = ownerAuth.sessionToken;
  }

  return {
    d1,
    env,
    ownerToken,
    async request(pathname: string, init?: RequestInit) {
      const url = pathname.startsWith('http') ? pathname : `http://127.0.0.1:8787${pathname}`;
      const res = await handleWorkerRequest(new Request(url, init), env);
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // non-JSON response (e.g. text/plain hub.challenge)
      }
      return { status: res.status, json, text, headers: res.headers };
    },
    close() {
      d1.close();
    },
  };
}
