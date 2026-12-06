import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from './types.js';
import { LocalFsObjectStore } from './adapters/fs-storage.js';
import { TesseractOcrAdapter } from './adapters/ocr-tesseract.js';
import { applyMigrationsFromDir, NodeSqliteD1Database } from './db/d1-node-adapter.js';
import { seedSyntheticPrototypeData } from './db/seed.js';
import { handleWorkerRequest } from './worker.js';

function detectLanIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    // Deprioritize docker/virtual bridge interfaces when a primary LAN interface exists
    const isVirtual = /^(docker|br-|veth|virbr|lo)/i.test(name);
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('127.')) {
        if (!isVirtual) return addr.address;
        candidates.push(addr.address);
      }
    }
  }
  return candidates[0] ?? null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const publicDir = path.join(projectRoot, 'public');
const migrationsDir = path.join(projectRoot, 'migrations');
const localDataDir = path.join(projectRoot, '.local-data');

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function loadDotDevVars(): Record<string, string> {
  const varsPath = path.join(projectRoot, '.dev.vars');
  if (!fs.existsSync(varsPath)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(varsPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function createStaticAssetResolver() {
  return async (pathname: string): Promise<Response | null> => {
    let targetFile = 'index.html';
    if (pathname === '/' || pathname === '/customer' || pathname === '/customer/') {
      targetFile = 'index.html';
    } else if (pathname === '/owner' || pathname === '/owner/') {
      targetFile = 'owner.html';
    } else if (pathname === '/mobile-upload' || pathname === '/mobile-upload/') {
      targetFile = 'mobile-upload.html';
    } else {
      const clean = pathname.replace(/^\/+/, '').replace(/\.\./g, '');
      targetFile = clean;
    }

    const fullPath = path.resolve(publicDir, targetFile);
    if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      return null;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const content = fs.readFileSync(fullPath);
    return new Response(content, {
      status: 200,
      headers: {
        'content-type': MIME_MAP[ext] ?? 'application/octet-stream',
        'cache-control': ext === '.png' || ext === '.jpg' ? 'public, max-age=3600' : 'no-cache',
      },
    });
  };
}

async function main() {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '0.0.0.0';
  const lanIp = detectLanIpv4();
  const dbPath = path.join(localDataDir, 'vegaflair.db');

  const d1 = new NodeSqliteD1Database(dbPath);
  const applied = applyMigrationsFromDir(d1, migrationsDir);
  if (applied.length > 0) {
    console.log(`[VEGAFLAIR] Applied D1 SQL migrations: ${applied.join(', ')}`);
  }

  const devVars = loadDotDevVars();
  const ocrAdapter = new TesseractOcrAdapter();
  const resolvedMobileBaseUrl =
    process.env.PUBLIC_APP_URL ??
    devVars.PUBLIC_APP_URL ??
    process.env.MOBILE_UPLOAD_BASE_URL ??
    devVars.MOBILE_UPLOAD_BASE_URL ??
    (lanIp ? `http://${lanIp}:${port}` : undefined);

  const env: Env = {
    DB: d1.asD1(),
    LOCAL_BACKUP_STORE: new LocalFsObjectStore(path.join(localDataDir, 'r2-backups'), 'local_encrypted_r2_sim'),
    LOCAL_DOCUMENT_STORE: new LocalFsObjectStore(path.join(localDataDir, 'uploads'), 'memory_sim'),
    OCR_ADAPTER: ocrAdapter,
    STATIC_ASSETS: createStaticAssetResolver(),
    ENVIRONMENT: process.env.ENVIRONMENT ?? 'development',
    TENANT_ID: 'vegaflair',
    BRAND_NAME: 'VEGAFLAIR',
    SHOPIFY_STOREFRONT_URL: 'https://shop.vegaflair.com',
    WHATSAPP_BUSINESS_NUMBER: '+2348090000100',
    WHATSAPP_RECEIVING_WA_ID: '2348090000100',
    SIMULATION_MODE: process.env.SIMULATION_MODE ?? 'true',
    GOOGLE_SHEETS_MODE: 'simulated',
    BACKUP_ADAPTER_MODE: 'local_encrypted_r2_sim',
    MOBILE_UPLOAD_BASE_URL: resolvedMobileBaseUrl,
    ...devVars,
  };

  const seedResult = await seedSyntheticPrototypeData(env);
  console.log(`[VEGAFLAIR] ${seedResult.message}`);

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `127.0.0.1:${port}`}`;
      const fullUrl = new URL(req.url ?? '/', origin);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (v !== undefined) headers.set(k, v);
      }

      const chunks: Buffer[] = [];
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }

      const webReq = new Request(fullUrl.toString(), {
        method: req.method ?? 'GET',
        headers,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });

      const webRes = await handleWorkerRequest(webReq, env);

      const resHeaders: Record<string, string | string[]> = {};
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') {
          const prev = resHeaders['set-cookie'];
          resHeaders['set-cookie'] = Array.isArray(prev) ? [...prev, value] : prev ? [prev, value] : [value];
        } else {
          resHeaders[key] = value;
        }
      });

      res.writeHead(webRes.status, resHeaders);
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      console.error('[VEGAFLAIR] Unhandled request error:', err);
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });

  server.listen(port, host, () => {
    const desktopBase = `http://127.0.0.1:${port}`;
    const mobileBase = resolvedMobileBaseUrl ?? '(not configured — set PUBLIC_APP_URL)';
    console.log(`\n╔══════════════════════════════════════════════════════════════════════╗`);
    console.log(`║  VEGAFLAIR Smart Client Intelligence & Automation Prototype          ║`);
    console.log(`╠══════════════════════════════════════════════════════════════════════╣`);
    console.log(`║  Listen Address  : http://${host}:${port}                            `);
    console.log(`║  Customer Portal : ${desktopBase}/                                   `);
    console.log(`║  Owner Atelier   : ${desktopBase}/owner                              `);
    console.log(`║  Phone QR Origin : ${mobileBase}                                     `);
    console.log(`║  Photo OCR       : tesseract.js-wasm (local offline eng)             `);
    console.log(`║  Health Status   : ${desktopBase}/api/health                         `);
    console.log(`╚══════════════════════════════════════════════════════════════════════╝\n`);
  });

  const shutdown = async () => {
    server.close();
    await ocrAdapter.terminate().catch(() => {});
    d1.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[VEGAFLAIR] Startup failed:', err);
  process.exit(1);
});
