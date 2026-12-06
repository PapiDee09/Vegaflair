/**
 * Nigerian phone normalization & safe name comparison utilities.
 * Supports standard Nigerian domestic (0803..., 803...) and international
 * (+234803..., 234803..., 00234803..., +234 0803...) formats, plus general E.164 international numbers.
 */

export interface NormalizedPhoneResult {
  valid: boolean;
  e164: string | null;
  reason?: string;
}

export function normalizeNigerianPhone(rawInput: string | null | undefined): NormalizedPhoneResult {
  if (!rawInput || typeof rawInput !== 'string') {
    return { valid: false, e164: null, reason: 'Phone number is required' };
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { valid: false, e164: null, reason: 'Phone number is empty' };
  }

  // Reject alphabetic characters (except optional leading whatsapp: prefix)
  const strippedPrefix = trimmed.replace(/^whatsapp:/i, '').trim();
  if (/[a-zA-Z]/.test(strippedPrefix)) {
    return { valid: false, e164: null, reason: 'Phone number contains invalid characters' };
  }

  // Keep leading + if present, strip spaces, dashes, parentheses, dots
  const hasPlus = strippedPrefix.startsWith('+');
  const digits = strippedPrefix.replace(/\D/g, '');

  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, e164: null, reason: 'Phone number length is invalid' };
  }

  // Case 1: 00234... (IDD prefix to Nigeria)
  if (digits.startsWith('00234')) {
    const rest = digits.slice(5).replace(/^0/, '');
    if (rest.length === 10 && /^[789][01]\d{8}$/.test(rest)) {
      return { valid: true, e164: `+234${rest}` };
    }
    return { valid: false, e164: null, reason: 'Invalid Nigerian subscriber number after 00234' };
  }

  // Case 2: 234... (with or without +, including accidental 2340803...)
  if (digits.startsWith('234')) {
    const rest = digits.slice(3).replace(/^0/, '');
    if (rest.length === 10 && /^[789][01]\d{8}$/.test(rest)) {
      return { valid: true, e164: `+234${rest}` };
    }
    return { valid: false, e164: null, reason: 'Invalid Nigerian mobile number after +234' };
  }

  // Case 3: Domestic 11-digit Nigerian mobile (070, 080, 081, 090, 091)
  if (!hasPlus && digits.length === 11 && /^0[789][01]\d{8}$/.test(digits)) {
    return { valid: true, e164: `+234${digits.slice(1)}` };
  }

  // Case 4: Domestic 10-digit Nigerian mobile missing leading 0 (70..., 80..., 81..., 90..., 91...)
  if (!hasPlus && digits.length === 10 && /^[789][01]\d{8}$/.test(digits)) {
    return { valid: true, e164: `+234${digits}` };
  }

  // Case 5: Non-Nigerian international E.164 explicitly prefixed with + (e.g. UK +44..., US +1...)
  if (hasPlus && digits.length >= 10 && digits.length <= 15 && !digits.startsWith('0')) {
    return { valid: true, e164: `+${digits}` };
  }

  return { valid: false, e164: null, reason: 'Unrecognized Nigerian or international phone format' };
}

export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
    }
  }
  return dp[m]![n]!;
}

/**
 * Computes conservative similarity between two names in [0, 1].
 * Never used alone to auto-merge accounts; used to flag review_required or suggest document matches.
 */
export function nameSimilarity(aRaw: string, bRaw: string): number {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aTokens = new Set(a.split(' ').filter((t) => t.length > 1));
  const bTokens = new Set(b.split(' ').filter((t) => t.length > 1));
  let overlap = 0;
  for (const t of aTokens) {
    if (bTokens.has(t)) overlap++;
  }
  const tokenJaccard = aTokens.size + bTokens.size - overlap > 0
    ? overlap / (aTokens.size + bTokens.size - overlap)
    : 0;

  const maxLen = Math.max(a.length, b.length);
  const editSim = maxLen > 0 ? 1 - levenshtein(a, b) / maxLen : 0;

  return Math.max(tokenJaccard, editSim);
}

export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return 'Not on file';
  if (e164.length < 7) return '***';
  return `${e164.slice(0, 6)}••••${e164.slice(-3)}`;
}
