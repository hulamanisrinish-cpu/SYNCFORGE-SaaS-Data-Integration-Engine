import { loadEnv } from '../config/env';
import { normalizePayment } from '../normalizers';
import { ExpiredPaymentCursorError, paymentMockService } from '../services/mocks/payment-mock.service';
import type { Payment, UnifiedInput } from '../types/domain';
import { ConnectorError } from './errors';
import { discoverFields, schemaVersion, type Connector, type ErrorClass, type ExtractRequest, type ExtractedPage, type StreamDefinition, type StreamSchema } from './sdk';
import { classifyCheckpointError } from './watermark';

/**
 * Deterministic MOCK payment source.
 *
 * This is NOT a real payment-provider integration. It exists so the pipeline, checkpointing,
 * idempotency and demo scenarios can be exercised without credentials or network access.
 */
export const PAYMENT_STREAM: StreamDefinition = {
  name: 'payments',
  label: 'Mock payments',
  recordType: 'payment',
  supportsIncremental: true,
  checkpointStrategy: 'page',
  primaryKey: 'id',
};

export interface PaymentOptions {
  pageSize?: number;
}

export class PaymentConnector implements Connector<Payment> {
  readonly source = 'payments' as const;
  readonly streams = [PAYMENT_STREAM] as const;
  constructor(private readonly options: PaymentOptions = {}) {}

  async validateConnection(): Promise<{ ok: boolean; message: string }> {
    return { ok: true, message: `Deterministic mock source available (${paymentMockService.all().length} records)` };
  }

  async discoverSchema(stream: string): Promise<StreamSchema> {
    this.assertStream(stream);
    const fields = discoverFields(
      [
        { name: 'id', type: 'string', nullable: false },
        { name: 'customerName', type: 'string', nullable: false },
        { name: 'email', type: 'string', nullable: false },
        { name: 'amount', type: 'string', nullable: false },
        { name: 'currency', type: 'string', nullable: false },
        { name: 'status', type: 'string', nullable: false },
        { name: 'updatedAt', type: 'timestamp', nullable: false },
      ],
      paymentMockService.all().slice(0, 3),
    );
    return { source: this.source, stream, fields, sampleSize: 3, version: schemaVersion(fields) };
  }

  async *extract(request: ExtractRequest): AsyncIterable<ExtractedPage<Payment>> {
    this.assertStream(request.stream);
    const limit = Math.min(100, Math.max(1, this.options.pageSize ?? loadEnv().SYNC_PAGE_SIZE));
    let cursor = request.mode === 'incremental' && request.checkpoint?.cursor ? Number(request.checkpoint.cursor) : 0;
    let pages = request.checkpoint?.pages ?? 0;
    for (;;) {
      let page: ReturnType<typeof paymentMockService.incremental>;
      try {
        page = paymentMockService.incremental(cursor, limit);
      } catch (error) {
        if (error instanceof ExpiredPaymentCursorError) {
          throw new ConnectorError(this.source, error.message, 410, undefined, 'invalid_checkpoint');
        }
        throw error;
      }
      cursor = page.nextCursor;
      pages += 1;
      yield {
        records: [...page.data],
        checkpoint: {
          cursor: String(cursor),
          pages,
          // Mock data is static, so the watermark is advisory only. It is fixed for the run.
          watermark: page.hasMore ? null : new Date(request.now.getTime()).toISOString(),
          windowStart: null,
          windowEnd: null,
        },
        hasMore: page.hasMore,
      };
      if (!page.hasMore) return;
    }
  }

  normalize(record: Payment, stream: string): UnifiedInput {
    this.assertStream(stream);
    return normalizePayment(record);
  }

  classifyError(error: unknown): ErrorClass {
    if (classifyCheckpointError(error)) return 'invalid_checkpoint';
    if (error instanceof ConnectorError) return error.errorClass;
    return 'transient';
  }

  private assertStream(stream: string): void {
    if (!this.streams.some((definition) => definition.name === stream)) {
      throw new ConnectorError(this.source, `Unknown payments stream "${stream}"`, 400, undefined, 'permanent');
    }
  }
}
