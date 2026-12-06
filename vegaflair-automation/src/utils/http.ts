import type { D1Database } from '@cloudflare/workers-types';

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  message: string,
  status = 400,
  code?: string,
  details?: Record<string, unknown>
): Response {
  return jsonResponse(
    {
      error: message,
      code: code ?? `HTTP_${status}`,
      ...(details ? { details } : {}),
    },
    status
  );
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) result[k] = decodeURIComponent(v);
  }
  return result;
}

export function extractAuthToken(request: Request, cookieName = 'vgf_session'): string | null {
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const tok = authHeader.slice(7).trim();
    if (tok) return tok;
  }
  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[cookieName] ?? null;
}

export async function readBoundedText(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const cl = request.headers.get('content-length');
  if (cl && Number(cl) > maxBytes) {
    return { ok: false, status: 413, error: `Payload exceeds maximum allowed size (${maxBytes} bytes)` };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    return { ok: false, status: 413, error: `Payload exceeds maximum allowed size (${maxBytes} bytes)` };
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  return { ok: true, text };
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = 256 * 1024
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.ok) return raw;
  try {
    const data = JSON.parse(raw.text) as T;
    if (data === null || typeof data !== 'object') {
      return { ok: false, status: 400, error: 'JSON body must be an object' };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON payload' };
  }
}

export async function checkRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowMs: number
): Promise<{ allowed: boolean; remaining: number }> {
  const now = Date.now();
  const row = await db
    .prepare(`SELECT window_start_ms, hit_count FROM rate_limits WHERE rate_key = ?`)
    .bind(key)
    .first<{ window_start_ms: number; hit_count: number }>();

  if (!row || now - row.window_start_ms >= windowMs) {
    await db
      .prepare(
        `INSERT INTO rate_limits (rate_key, window_start_ms, hit_count)
         VALUES (?, ?, 1)
         ON CONFLICT(rate_key) DO UPDATE SET window_start_ms = excluded.window_start_ms, hit_count = 1`
      )
      .bind(key, now)
      .run();
    return { allowed: true, remaining: Math.max(0, limit - 1) };
  }

  if (row.hit_count >= limit) {
    return { allowed: false, remaining: 0 };
  }

  await db
    .prepare(`UPDATE rate_limits SET hit_count = hit_count + 1 WHERE rate_key = ?`)
    .bind(key)
    .run();

  return { allowed: true, remaining: Math.max(0, limit - (row.hit_count + 1)) };
}

export function getClientIpKey(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local-dev'
  );
}
