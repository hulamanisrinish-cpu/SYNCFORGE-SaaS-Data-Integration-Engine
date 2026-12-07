import type { Source } from '../types/domain';

/**
 * Deterministic, in-memory fault injection used by the demo/QA controls.
 *
 * A fault is consumed by the next run of the matching source, which lets the walkthrough show a
 * retry and recovery without touching a provider. It is not a production failure-injection system.
 */
const armed = new Set<Source>();

export const faultInjector = {
  arm(source: Source): void {
    armed.add(source);
  },
  consume(source: Source): boolean {
    return armed.delete(source);
  },
  isArmed(source: Source): boolean {
    return armed.has(source);
  },
  clear(): void {
    armed.clear();
  },
};
