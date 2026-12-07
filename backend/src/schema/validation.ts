import { z } from 'zod';
import { recordTypes, sources, type RecordType, type Source, type UnifiedInput } from '../types/domain';

const nullableString = z.string().nullable();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DECIMAL = /^-?\d+(\.\d{1,2})?$/;

const recordSchema = z.object({
  source: z.enum(sources),
  stream: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(191),
  recordType: z.enum(recordTypes as [RecordType, ...RecordType[]]),
  name: nullableString,
  email: nullableString,
  title: nullableString,
  amount: nullableString,
  status: nullableString,
  sourceUpdatedAt: z.date(),
  rawData: z.unknown(),
  isDeleted: z.boolean(),
});

export interface ValidationResult {
  record: UnifiedInput | null;
  errors: string[];
}

/**
 * Validates the destination contract.
 *
 * Rejections are reserved for conditions that would corrupt identity or ordering (missing stable
 * identity, unknown source, invalid timestamp). Dirty but usable values (a malformed email, an
 * amount that is not decimal) are sanitised to `null` and reported as validation errors so the
 * record is not lost. Every error is persisted, never swallowed.
 */
export function validateRecord(input: UnifiedInput): ValidationResult {
  const errors: string[] = [];
  const parsed = recordSchema.safeParse(input);
  if (!parsed.success) {
    return { record: null, errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'record'}: ${issue.message}`) };
  }
  const record: UnifiedInput = { ...parsed.data, rawData: parsed.data.rawData ?? null };
  if (Number.isNaN(record.sourceUpdatedAt.getTime())) {
    return { record: null, errors: ['sourceUpdatedAt: invalid date'] };
  }
  if (record.email !== null && !EMAIL.test(record.email)) {
    errors.push(`email: "${record.email}" is not a valid address; stored as null`);
    record.email = null;
  }
  if (record.amount !== null && !DECIMAL.test(record.amount)) {
    errors.push(`amount: "${record.amount}" is not a decimal; stored as null`);
    record.amount = null;
  }
  return { record, errors };
}

export function validateRecords(records: UnifiedInput[]): { valid: UnifiedInput[]; errors: Array<{ sourceId: string; message: string }>; rejected: number } {
  const valid: UnifiedInput[] = [];
  const errors: Array<{ sourceId: string; message: string }> = [];
  let rejected = 0;
  for (const record of records) {
    const result = validateRecord(record);
    if (!result.record) {
      rejected += 1;
      for (const message of result.errors) errors.push({ sourceId: record.sourceId ?? '(unknown)', message });
      continue;
    }
    valid.push(result.record);
    for (const message of result.errors) errors.push({ sourceId: result.record.sourceId, message });
  }
  return { valid, errors, rejected };
}

export function isSource(value: string): value is Source {
  return (sources as readonly string[]).includes(value);
}
