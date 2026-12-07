import { timingSafeEqual } from 'node:crypto';

/** Constant-time comparison that also hides length differences. */
export function safeEqual(actual: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  const length = Math.max(a.length, b.length);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return timingSafeEqual(paddedA, paddedB) && a.length === b.length;
}
