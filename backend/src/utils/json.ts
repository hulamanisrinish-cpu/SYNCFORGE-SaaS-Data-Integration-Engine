/**
 * MySQL JSON columns come back already parsed from mysql2, but TEXT columns holding JSON come back
 * as strings — and legacy rows can contain the stringified `[object Object]` that an unstringified
 * write produced. `JSON.parse` coerces anything that is not a string, so calling it on an object
 * throws "Unexpected token 'o'"; this helper accepts both shapes and never throws.
 */
export function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value as T;
  const text = value.trim();
  if (text === '' || text === '[object Object]') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
