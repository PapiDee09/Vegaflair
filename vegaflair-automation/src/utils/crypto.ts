const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) {
    throw new Error('Invalid hex string length');
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const raw = typeof data === 'string' ? encoder.encode(data) : data;
  const buf = new Uint8Array(raw);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return toHex(new Uint8Array(digest));
}

export async function hmacSha256Raw(secret: string, payload: string | Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const raw = typeof payload === 'string' ? encoder.encode(payload) : payload;
  const sig = await crypto.subtle.sign('HMAC', key, new Uint8Array(raw));
  return new Uint8Array(sig);
}

export async function hmacSha256Hex(secret: string, payload: string | Uint8Array): Promise<string> {
  return toHex(await hmacSha256Raw(secret, payload));
}

export async function hmacSha256Base64(secret: string, payload: string | Uint8Array): Promise<string> {
  return toBase64(await hmacSha256Raw(secret, payload));
}

export async function verifyMetaSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const provided = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) {
    return false;
  }
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return timingSafeEqual(provided, expected);
}

export async function verifyShopifyHmac(
  rawBody: string,
  hmacHeader: string | null,
  webhookSecret: string
): Promise<boolean> {
  if (!hmacHeader) {
    return false;
  }
  const expected = await hmacSha256Base64(webhookSecret, rawBody);
  return timingSafeEqual(hmacHeader.trim(), expected);
}

export function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export function generateNumericOtp(digits = 6): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const val = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const mod = Math.pow(10, digits);
  return String(val % mod).padStart(digits, '0');
}

async function importAesKey(hexKey: string): Promise<CryptoKey> {
  const keyBytes = hexKey.length === 64
    ? fromHex(hexKey)
    : new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(hexKey)));
  return crypto.subtle.importKey('raw', new Uint8Array(keyBytes), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptAesGcm(
  plaintext: string | Uint8Array,
  secretKeyHex: string
): Promise<{ ciphertext: Uint8Array; ivHex: string }> {
  const key = await importAesKey(secretKeyHex);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const data = typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext;
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new Uint8Array(data)
  );
  return {
    ciphertext: new Uint8Array(encrypted),
    ivHex: toHex(iv),
  };
}

export async function decryptAesGcm(
  ciphertext: Uint8Array,
  ivHex: string,
  secretKeyHex: string
): Promise<string> {
  const key = await importAesKey(secretKeyHex);
  const iv = new Uint8Array(fromHex(ivHex));
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    new Uint8Array(ciphertext)
  );
  return decoder.decode(decrypted);
}
