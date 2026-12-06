import type { Env } from '../types.js';

/**
 * Published demonstration owner passcode — STRICTLY restricted to simulated local mode.
 * Never accepted when ENVIRONMENT === 'production' or SIMULATION_MODE !== 'true'.
 */
export const PUBLISHED_DEMO_OWNER_PASSCODE = 'vegaflair-owner-2026';

export const DEFAULT_LOCAL_BACKUP_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const LOCAL_SIM_ENVIRONMENTS = new Set(['development', 'test', 'local']);

/**
 * Returns true ONLY when explicitly running in local simulated mode
 * AND NOT in production/staging. Fails closed when env vars are missing.
 */
export function isSimulatedLocalMode(env: Env): boolean {
  const environment = (env.ENVIRONMENT ?? '').trim().toLowerCase();
  return env.SIMULATION_MODE === 'true' && LOCAL_SIM_ENVIRONMENTS.has(environment);
}

/**
 * Resolves the expected owner authentication passcode under strict boundary rules:
 * - In simulated local mode: permits OWNER_PASSCODE, OWNER_DEMO_PASSCODE, or PUBLISHED_DEMO_OWNER_PASSCODE.
 * - Outside simulated local mode (e.g., production or SIMULATION_MODE=false):
 *   STRICTLY rejects PUBLISHED_DEMO_OWNER_PASSCODE and ignores OWNER_DEMO_PASSCODE.
 *   Requires an explicit, non-demo OWNER_PASSCODE secret (>= 12 chars).
 */
export function resolveExpectedOwnerPasscode(
  env: Env
): { ok: true; passcode: string; mode: 'simulated_local_demo' | 'production_secret' } | { ok: false; status: number; code: string; error: string } {
  if (isSimulatedLocalMode(env)) {
    const passcode = (env.OWNER_PASSCODE ?? env.OWNER_DEMO_PASSCODE ?? PUBLISHED_DEMO_OWNER_PASSCODE).trim();
    return { ok: true, passcode, mode: 'simulated_local_demo' };
  }

  const prodPasscode = (env.OWNER_PASSCODE ?? '').trim();
  if (!prodPasscode || prodPasscode.length < 12) {
    return {
      ok: false,
      status: 503,
      code: 'OWNER_AUTH_NOT_CONFIGURED',
      error:
        'Owner authentication is not configured for non-simulated mode. Configure a strong OWNER_PASSCODE secret (>= 12 chars); demo passcodes are disabled outside local simulation.',
    };
  }

  if (
    prodPasscode === PUBLISHED_DEMO_OWNER_PASSCODE ||
    (env.OWNER_DEMO_PASSCODE && prodPasscode === env.OWNER_DEMO_PASSCODE.trim())
  ) {
    return {
      ok: false,
      status: 503,
      code: 'DEMO_PASSCODE_FORBIDDEN',
      error:
        'Published demonstration owner passcode is strictly prohibited outside local simulated mode.',
    };
  }

  return { ok: true, passcode: prodPasscode, mode: 'production_secret' };
}

/**
 * Resolves webhook secrets. Fails closed (returns null) outside simulated local mode if secret is missing.
 */
export function resolveWebhookSecret(
  env: Env,
  kind: 'whatsapp_verify' | 'whatsapp_app' | 'shopify'
): string | null {
  const sim = isSimulatedLocalMode(env);
  if (kind === 'whatsapp_verify') {
    const v = env.WHATSAPP_VERIFY_TOKEN?.trim();
    if (v) return v;
    return sim ? 'vegaflair-local-verify-token' : null;
  }
  if (kind === 'whatsapp_app') {
    const v = env.WHATSAPP_APP_SECRET?.trim();
    if (v) return v;
    return sim ? 'vegaflair-local-meta-app-secret' : null;
  }
  const v = env.SHOPIFY_WEBHOOK_SECRET?.trim();
  if (v) return v;
  return sim ? 'vegaflair-local-shopify-hmac-secret' : null;
}

/**
 * Resolves backup encryption key. Fails closed outside simulated local mode if missing or using the published dev key.
 */
export function resolveBackupEncryptionKey(
  env: Env
): { ok: true; key: string } | { ok: false; status: number; error: string } {
  const configured = env.BACKUP_ENCRYPTION_KEY?.trim();
  if (isSimulatedLocalMode(env)) {
    return { ok: true, key: configured || DEFAULT_LOCAL_BACKUP_KEY };
  }
  if (!configured || configured === DEFAULT_LOCAL_BACKUP_KEY || configured.length < 32) {
    return {
      ok: false,
      status: 503,
      error:
        'Backup encryption key is not securely configured for non-simulated mode (published local dev key is forbidden).',
    };
  }
  return { ok: true, key: configured };
}

/**
 * Returns true if the hostname points to a loopback/local-only address unreachable from a separate mobile phone.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h.startsWith('127.') ||
    h.endsWith('.localhost')
  );
}
