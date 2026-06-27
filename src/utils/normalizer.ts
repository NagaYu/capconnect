/**
 * CapConnect — Normalization & Hashing Core
 * ------------------------------------------------------------------
 * Implements the field-by-field normalization rules published by Meta
 * (Conversions API "Customer Information Parameters") and Google
 * (Enhanced Conversions "Data formatting guidelines"), followed by an
 * immediate SHA-256 hash.
 *
 * Design rules:
 *   1. Pure functions, no I/O, no logging of inputs. PII never leaves
 *      this module in plaintext — callers receive only hex digests.
 *   2. Normalize FIRST, hash SECOND, in the same call, so plaintext is
 *      not held in any long-lived structure.
 *   3. Empty / unusable inputs return `undefined` (the field is dropped)
 *      rather than hashing an empty string, which would create a useless
 *      but identical "match" across all records.
 */

import { createHash } from 'crypto';
import type { RawCustomerData, HashedIdentifiers } from '../types/index';

/* ============================================================================
 * Low-level primitives
 * ========================================================================== */

/**
 * SHA-256 a UTF-8 string into a lowercase hex digest.
 * Returns `undefined` for empty/whitespace-only input so we never emit the
 * well-known hash of "" (which would match every other empty record).
 */
export function sha256Hex(input: string): string | undefined {
  if (typeof input !== 'string') {
    return undefined;
  }
  const value = input.trim();
  if (value.length === 0) {
    return undefined;
  }
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Detects whether a string already looks like a lowercase hex SHA-256 digest.
 * Lets callers pass pre-hashed data through idempotently (some upstream CDPs
 * hash on their side; re-hashing would corrupt the match).
 */
export function isSha256Hex(input: string): boolean {
  return /^[a-f0-9]{64}$/.test(input);
}

/**
 * Collapse all internal/`leading`/`trailing` Unicode whitespace runs to a
 * single space, then trim. Used by name-like fields where words matter.
 */
function collapseWhitespace(input: string): string {
  return input.replace(/\s+/gu, ' ').trim();
}

/**
 * Remove ALL whitespace characters (Meta/Google strip whitespace entirely
 * for many single-token fields such as city/state/zip).
 */
function stripWhitespace(input: string): string {
  return input.replace(/\s+/gu, '');
}

/* ============================================================================
 * Email
 * ========================================================================== */

/**
 * Normalize an email per Meta/Google:
 *   - trim surrounding whitespace
 *   - lowercase
 *   - (no dot-stripping: the official specs do NOT ask for gmail-style
 *     dot removal, so we must not, or we break matching for other domains)
 *
 * Returns `undefined` for anything that is not a syntactically plausible
 * single email address.
 */
export function normalizeEmail(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const value = raw.trim().toLowerCase();
  if (value.length === 0) {
    return undefined;
  }
  // Minimal, deliberately permissive RFC-5322-ish single-address check:
  // exactly one "@", a non-empty local part, and a dotted domain.
  const emailPattern =
    /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;
  if (!emailPattern.test(value)) {
    return undefined;
  }
  return value;
}

/* ============================================================================
 * Phone
 * ========================================================================== */

/**
 * Normalize a phone number to E.164 *digits only* (no '+'), the exact
 * representation both Meta and Google expect before hashing.
 *
 * Algorithm (defaultCountryCode example: "81" for Japan):
 *   1. If the raw value begins with a '+', the remaining digits are treated
 *      as already-international; we just keep the digits.
 *   2. Otherwise strip every non-digit character.
 *   3. If the digits already start with the default country code AND the
 *      remaining length is plausible, keep as-is.
 *   4. If the digits start with a national trunk prefix '0' (used in JP and
 *      many other plans), drop that single leading 0 and prepend the
 *      country code.
 *   5. Otherwise prepend the country code directly.
 *
 * @param raw                The inbound phone string in any format.
 * @param defaultCountryCode Digits only, e.g. "81". Auto-prepended when the
 *                           number is not already international.
 */
export function normalizePhone(
  raw: string,
  defaultCountryCode: string,
): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const cc = defaultCountryCode.replace(/\D+/gu, '');
  const startedInternational = trimmed.startsWith('+') || trimmed.startsWith('00');

  // Keep digits only (removes hyphens, spaces, parentheses, dots, '+', etc.).
  let digits = trimmed.replace(/\D+/gu, '');

  // "00" is the international call prefix in many countries; collapse it.
  if (trimmed.startsWith('00')) {
    digits = digits.replace(/^00/u, '');
  }

  if (digits.length === 0) {
    return undefined;
  }

  let e164Digits: string;

  if (startedInternational) {
    // Caller asserted international form; trust the digits as-is.
    e164Digits = digits;
  } else if (cc.length > 0 && digits.startsWith(cc) && digits.length > cc.length) {
    // Already carries the country code.
    e164Digits = digits;
  } else if (digits.startsWith('0')) {
    // National form with trunk prefix -> swap leading 0 for country code.
    e164Digits = cc + digits.replace(/^0+/u, '');
  } else if (cc.length > 0) {
    // Bare national number -> prepend country code.
    e164Digits = cc + digits;
  } else {
    e164Digits = digits;
  }

  // Final sanity: E.164 numbers are between 8 and 15 digits inclusive.
  if (e164Digits.length < 8 || e164Digits.length > 15) {
    return undefined;
  }

  return e164Digits;
}

/* ============================================================================
 * Names / city / state / country / zip / dob / gender
 * ========================================================================== */

/**
 * Names: lowercase, strip accents-adjacent punctuation, collapse whitespace.
 * Meta/Google: lowercase, remove leading/trailing whitespace, remove
 * punctuation. We strip characters that are neither letters, marks, nor
 * spaces, then collapse whitespace.
 */
export function normalizeName(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const lowered = raw.toLowerCase();
  // Keep Unicode letters, combining marks and spaces; drop the rest.
  const cleaned = lowered.replace(/[^\p{L}\p{M}\s]+/gu, '');
  const value = collapseWhitespace(cleaned);
  return value.length > 0 ? value : undefined;
}

/**
 * City: lowercase, remove ALL whitespace and punctuation (Meta/Google).
 */
export function normalizeCity(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const cleaned = stripWhitespace(raw.toLowerCase()).replace(/[^\p{L}\p{M}]+/gu, '');
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * State / region: lowercase, remove whitespace & punctuation. For US states
 * the caller should already be passing the 2-letter code; this keeps letters.
 */
export function normalizeState(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const cleaned = stripWhitespace(raw.toLowerCase()).replace(/[^\p{L}\p{M}]+/gu, '');
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Country: ISO 3166-1 alpha-2, lowercased. We keep only the first two
 * alphabetic characters (Meta/Google require the 2-letter code).
 */
export function normalizeCountry(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const letters = raw.toLowerCase().replace(/[^a-z]+/gu, '');
  if (letters.length < 2) {
    return undefined;
  }
  return letters.slice(0, 2);
}

/**
 * ZIP / postal code: lowercase, strip whitespace. For US-style 5+4 ZIPs Meta
 * recommends using only the first 5 digits; we apply that when the value is
 * purely numeric and longer than five characters.
 */
export function normalizeZip(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let value = stripWhitespace(raw.toLowerCase());
  // Drop any "+4" extension on US ZIPs.
  value = value.replace(/-.*$/u, '');
  if (value.length === 0) {
    return undefined;
  }
  if (/^\d+$/u.test(value) && value.length > 5) {
    value = value.slice(0, 5);
  }
  return value;
}

/**
 * Date of birth -> "YYYYMMDD" (Meta `db`). Accepts a handful of common
 * formats: ISO (YYYY-MM-DD), slashed (YYYY/MM/DD), compact (YYYYMMDD), and
 * US (MM/DD/YYYY). Returns `undefined` if no plausible date is found.
 */
export function normalizeDateOfBirth(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const value = raw.trim();
  if (value.length === 0) {
    return undefined;
  }

  const pad = (s: string): string => (s.length === 1 ? `0${s}` : s);
  const build = (y: string, m: string, d: string): string | undefined => {
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    if (
      year < 1900 ||
      year > 2100 ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31
    ) {
      return undefined;
    }
    return `${y}${pad(m)}${pad(d)}`;
  };

  // YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/u.exec(value);
  if (iso && iso[1] && iso[2] && iso[3]) {
    return build(iso[1], iso[2], iso[3]);
  }

  // Compact YYYYMMDD
  const compact = /^(\d{4})(\d{2})(\d{2})$/u.exec(value);
  if (compact && compact[1] && compact[2] && compact[3]) {
    return build(compact[1], compact[2], compact[3]);
  }

  // MM/DD/YYYY or MM-DD-YYYY (US)
  const us = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/u.exec(value);
  if (us && us[1] && us[2] && us[3]) {
    return build(us[3], us[1], us[2]);
  }

  return undefined;
}

/**
 * Gender -> "m" | "f" (Meta `ge`). Anything ambiguous returns undefined.
 */
export function normalizeGender(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'm' || value === 'male' || value === '男' || value === '男性') {
    return 'm';
  }
  if (value === 'f' || value === 'female' || value === '女' || value === '女性') {
    return 'f';
  }
  return undefined;
}

/**
 * External id: NOT normalized for case (it is an opaque key) but trimmed.
 * It is still hashed for Meta. Returns the trimmed plaintext for the caller
 * to hash (kept separate so we don't lowercase a case-sensitive id).
 */
export function normalizeExternalId(raw: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const value = raw.trim();
  return value.length > 0 ? value : undefined;
}

/* ============================================================================
 * Orchestration: normalize an entire RawCustomerData -> HashedIdentifiers
 * ========================================================================== */

/**
 * Hash a value that may already be hashed: if it is, pass it through; if not,
 * SHA-256 it. Keeps the pipeline idempotent for upstream-hashed inputs.
 */
function hashOrPassthrough(normalized: string | undefined): string | undefined {
  if (normalized === undefined) {
    return undefined;
  }
  return isSha256Hex(normalized) ? normalized : sha256Hex(normalized);
}

/**
 * The single entry point used by the rest of the connector.
 *
 * Takes raw, plaintext identifiers and returns a structure where every
 * personal field is a SHA-256 hex digest (or omitted). The plaintext only
 * exists as local consts inside this function's stack frame and is eligible
 * for GC the instant the function returns — central to the zero-knowledge
 * guarantee.
 *
 * @param raw                Inbound identifiers.
 * @param defaultCountryCode Digits-only default country code (e.g. "81").
 */
export function normalizeAndHash(
  raw: RawCustomerData,
  defaultCountryCode: string,
): HashedIdentifiers {
  const emailNorm = raw.email !== undefined ? normalizeEmail(raw.email) : undefined;
  const phoneNorm =
    raw.phone !== undefined ? normalizePhone(raw.phone, defaultCountryCode) : undefined;
  const firstNorm = raw.firstName !== undefined ? normalizeName(raw.firstName) : undefined;
  const lastNorm = raw.lastName !== undefined ? normalizeName(raw.lastName) : undefined;
  const countryNorm =
    raw.country !== undefined ? normalizeCountry(raw.country) : undefined;
  const cityNorm = raw.city !== undefined ? normalizeCity(raw.city) : undefined;
  const stateNorm = raw.state !== undefined ? normalizeState(raw.state) : undefined;
  const zipNorm = raw.zip !== undefined ? normalizeZip(raw.zip) : undefined;
  const dobNorm =
    raw.dateOfBirth !== undefined ? normalizeDateOfBirth(raw.dateOfBirth) : undefined;
  const genderNorm = raw.gender !== undefined ? normalizeGender(raw.gender) : undefined;
  const extIdNorm =
    raw.externalId !== undefined ? normalizeExternalId(raw.externalId) : undefined;

  // Build the result without ever assigning `undefined` keys, so the object
  // is clean for JSON serialization and compatible with
  // exactOptionalPropertyTypes.
  const result: {
    -readonly [K in keyof HashedIdentifiers]: HashedIdentifiers[K];
  } = {};

  const em = hashOrPassthrough(emailNorm);
  if (em !== undefined) {
    result.em = em;
  }
  const ph = hashOrPassthrough(phoneNorm);
  if (ph !== undefined) {
    result.ph = ph;
  }
  const fn = hashOrPassthrough(firstNorm);
  if (fn !== undefined) {
    result.fn = fn;
  }
  const ln = hashOrPassthrough(lastNorm);
  if (ln !== undefined) {
    result.ln = ln;
  }
  const country = hashOrPassthrough(countryNorm);
  if (country !== undefined) {
    result.country = country;
  }
  const ct = hashOrPassthrough(cityNorm);
  if (ct !== undefined) {
    result.ct = ct;
  }
  const st = hashOrPassthrough(stateNorm);
  if (st !== undefined) {
    result.st = st;
  }
  const zp = hashOrPassthrough(zipNorm);
  if (zp !== undefined) {
    result.zp = zp;
  }
  const db = hashOrPassthrough(dobNorm);
  if (db !== undefined) {
    result.db = db;
  }
  const ge = hashOrPassthrough(genderNorm);
  if (ge !== undefined) {
    result.ge = ge;
  }
  const externalId = hashOrPassthrough(extIdNorm);
  if (externalId !== undefined) {
    result.externalId = externalId;
  }

  return result;
}

/**
 * True when a HashedIdentifiers object contains at least one usable
 * identifier — both Meta and Google reject events with no match keys.
 */
export function hasAtLeastOneIdentifier(hashed: HashedIdentifiers): boolean {
  return Object.keys(hashed).length > 0;
}
