/** Clamps persisted error text. Provider/DB errors can embed entire payloads; logs must stay bounded. */
export function truncate(value: string, max = 2_000): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}… [truncated ${value.length - max} chars]`;
}

export function messageOf(error: unknown): string {
  return truncate(error instanceof Error ? error.message : String(error));
}
