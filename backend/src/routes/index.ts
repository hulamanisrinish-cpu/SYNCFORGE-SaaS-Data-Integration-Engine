import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { loadEnv, type AppEnv } from '../config/env';
import { getDatabase } from '../database/connection';
import { LogRepository } from '../database/repositories/log.repository';
import { RecordRepository } from '../database/repositories/record.repository';
import { StatusRepository } from '../database/repositories/status.repository';
import { SyncRepository } from '../database/repositories/sync.repository';
import { HttpError } from '../middleware/errors';
import { recordAudit } from '../observability/audit';
import { queueDepth, renderMetrics } from '../observability/metrics';
import { createConnector, connectorCatalog } from '../connectors/registry';
import { JobRepository, jobStatuses } from '../queue/job.repository';
import { LockRepository } from '../queue/locks';
import { ExpiredPaymentCursorError, paymentMockService } from '../services/mocks/payment-mock.service';
import { DemoService } from '../services/demo.service';
import { GoogleOAuthService } from '../services/google-oauth.service';
import { processPaymentWebhook, verifyCalendar, verifyHubSpot, verifyPayment } from '../services/webhook.service';
import { sources, type Source } from '../types/domain';
import { mapLimit } from '../utils/async';
import { safeEqual } from '../utils/crypto';
import { getRecord, listRecords } from '../controllers/record.controller';
import { parseJsonColumn } from '../utils/json';

const page = z.coerce.number().int().min(1).default(1);
const pageSize = z.coerce.number().int().min(1).max(100).default(20);
const asyncRoute = (handler: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler => (req, res, next) => {
  void handler(req, res, next).catch(next);
};
const booleanParam = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .optional()
  .transform((value) => value === true || value === 'true');
const sourceParam = z.enum(sources);

export function createRouter(env: AppEnv, limits: ReturnType<typeof import('../middleware/rate-limits').createRateLimits>): Router {
  const router = Router();
  const db = () => getDatabase();
  const jobs = () => new JobRepository(db());

  router.get('/health', (_req, res) => res.json({ status: 'ok', service: 'syncforge-api', timestamp: new Date().toISOString() }));
  router.get(
    '/ready',
    asyncRoute(async (_req, res) => {
      await getDatabase().raw('SELECT 1');
      res.json({ status: 'ready', database: 'connected', timestamp: new Date().toISOString() });
    }),
  );
  router.get(
    '/metrics',
    asyncRoute(async (_req, res) => {
      // Queue depth is authoritative in MySQL, not process memory.
      const depth = await jobs().depth();
      for (const [status, count] of Object.entries(depth)) queueDepth.set({ status }, count);
      res.type('text/plain; version=0.0.4').send(renderMetrics());
    }),
  );

  router.get('/status', asyncRoute(async (_req, res) => res.json({ data: await new StatusRepository(getDatabase()).getAll() })));
  router.get('/streams', asyncRoute(async (req, res) => {
    const validate = req.query.validate === 'true';
    const catalog = connectorCatalog();
    if (!validate) return res.json({ data: catalog });
    const data = await mapLimit(catalog, 2, async (entry) => {
      const connector = createConnector(entry.source);
      const health = await connector.validateConnection().catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : 'validation failed' }));
      return { ...entry, health };
    });
    res.json({ data });
  }));

  router.get('/schemas', asyncRoute(async (_req, res) => {
    const rows = await getDatabase()('stream_schemas').orderBy('discovered_at', 'desc').limit(100);
    const latest = new Map<string, Record<string, unknown>>();
    for (const row of rows as Array<Record<string, unknown>>) {
      const key = `${row.source}:${row.stream}`;
      if (!latest.has(key)) latest.set(key, { source: row.source, stream: row.stream, version: row.version, fields: parseJsonColumn<unknown>(row.fields, []), sampleSize: row.sample_size, discoveredAt: row.discovered_at });
    }
    res.json({ data: [...latest.values()] });
  }));
  router.get('/schema-changes', asyncRoute(async (_req, res) => {
    const rows = await getDatabase()('stream_schemas').orderBy('discovered_at', 'desc').limit(100);
    res.json({ data: (rows as Array<Record<string, unknown>>).map((row) => ({ source: row.source, stream: row.stream, version: row.version, fields: parseJsonColumn<unknown>(row.fields, []), sampleSize: row.sample_size, discoveredAt: row.discovered_at })) });
  }));
  router.post(
    '/schemas/:source/:stream/discover',
    asyncRoute(async (req, res) => {
      const source = sourceParam.parse(req.params.source);
      const stream = z.string().min(1).max(64).parse(req.params.stream);
      const connector = createConnector(source);
      const schema = await connector.discoverSchema(stream);
      const result = await new SyncRepository(getDatabase()).recordSchema({ source, stream, fields: schema.fields, version: schema.version, sampleSize: schema.sampleSize });
      await recordAudit(getDatabase(), { actor: 'api', action: 'discover_schema', target: `${source}/${stream}`, metadata: { version: result.version, changed: result.changed, changes: result.changes } });
      res.json({ data: { ...result, fields: schema.fields } });
    }),
  );
  router.get('/validation-errors', asyncRoute(async (req, res) => {
    const query = z.object({ page, pageSize, source: sourceParam.optional() }).parse(req.query);
    const builder = getDatabase()('data_validation_errors');
    if (query.source) builder.where('source', query.source);
    const [rows, count] = await Promise.all([
      builder.clone().select('*').orderBy('created_at', 'desc').limit(query.pageSize).offset((query.page - 1) * query.pageSize),
      builder.clone().count<{ total: string }[]>({ total: '*' }).first(),
    ]);
    const total = Number(count?.total ?? 0);
    res.json({
      data: (rows as Array<Record<string, unknown>>).map((row) => ({ id: Number(row.id), source: row.source, stream: row.stream, sourceId: row.source_id, jobId: row.job_id, message: row.message, createdAt: row.created_at })),
      pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) },
    });
  }));
  router.get('/audit-log', asyncRoute(async (req, res) => {
    const query = z.object({ page, pageSize }).parse(req.query);
    const [rows, count] = await Promise.all([
      getDatabase()('audit_log').select('*').orderBy('created_at', 'desc').limit(query.pageSize).offset((query.page - 1) * query.pageSize),
      getDatabase()('audit_log').count<{ total: string }[]>({ total: '*' }).first(),
    ]);
    const total = Number(count?.total ?? 0);
    res.json({
      data: (rows as Array<Record<string, unknown>>).map((row) => ({ id: Number(row.id), actor: row.actor, action: row.action, target: row.target, metadata: parseJsonColumn<Record<string, unknown> | null>(row.metadata, null), createdAt: row.created_at })),
      pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) },
    });
  }));

  router.get('/records', asyncRoute(listRecords as (...args: Parameters<RequestHandler>) => Promise<unknown>));
  router.get('/records/:id', asyncRoute(getRecord as (...args: Parameters<RequestHandler>) => Promise<unknown>));
  router.get(
    '/logs',
    asyncRoute(async (req, res) => {
      const query = z.object({ page, pageSize, source: sourceParam.optional(), status: z.enum(['running', 'success', 'failed']).optional(), jobId: z.string().min(1).max(64).optional() }).parse(req.query);
      res.json(await new LogRepository(getDatabase()).list(query));
    }),
  );

  router.get(
    '/jobs',
    asyncRoute(async (req, res) => {
      const query = z.object({ page, pageSize, status: z.enum(jobStatuses as unknown as [string, ...string[]]).optional() }).parse(req.query);
      res.json(await jobs().list(query));
    }),
  );
  router.get(
    '/jobs/:id',
    asyncRoute(async (req, res) => {
      const job = await jobs().get(z.string().uuid().parse(req.params.id));
      if (!job) throw new HttpError(404, 'JOB_NOT_FOUND', 'Job not found');
      const logs = await getDatabase()('sync_logs').where({ job_id: job.id }).select('*');
      res.json({ data: { ...job, logs } });
    }),
  );
  router.post(
    '/jobs/:id/cancel',
    asyncRoute(async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const result = await jobs().cancel(id);
      if (!result) throw new HttpError(404, 'JOB_NOT_FOUND', 'Job not found');
      if (!['queued', 'running'].includes(result.job.status) && result.applied === 'cancelled' && result.job.status !== 'cancelled') {
        throw new HttpError(409, 'JOB_NOT_CANCELLABLE', `Job is already ${result.job.status}`);
      }
      await recordAudit(getDatabase(), { actor: 'api', action: 'cancel_job', target: id, metadata: { applied: result.applied } });
      res.json({ data: result });
    }),
  );
  router.post(
    '/jobs/:id/retry',
    asyncRoute(async (req, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const job = await jobs().retry(id);
      if (!job) throw new HttpError(409, 'JOB_NOT_RETRYABLE', 'Job is not retryable, or an equivalent job is already active');
      await recordAudit(getDatabase(), { actor: 'api', action: 'retry_job', target: id });
      res.json({ data: job });
    }),
  );
  router.get('/queue', asyncRoute(async (_req, res) => {
    res.json({ data: { depth: await jobs().depth(), locks: await new LockRepository(getDatabase()).list() } });
  }));

  router.post(
    '/sync',
    limits.sync,
    asyncRoute(async (req, res) => {
      const body = z.object({ sources: z.array(sourceParam).min(1).optional() }).parse(req.body ?? {});
      const requested = body.sources ?? [...sources];
      const result = await jobs().enqueue({ sources: requested, requestedBy: 'api', maxAttempts: env.SYNC_MAX_ATTEMPTS });
      await recordAudit(getDatabase(), { actor: 'api', action: 'enqueue_job', target: result.job.id, metadata: { sources: result.job.sources, deduplicated: result.deduplicated } });
      res.status(202).json({ jobId: result.job.id, status: result.job.status, deduplicated: result.deduplicated });
    }),
  );

  router.get('/mock/payments', (_req, res) => res.json({ data: paymentMockService.all() }));
  router.get('/mock/payments/incremental', (req, res) => {
    const input = z.object({ cursor: z.coerce.number().int(), limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
    try {
      res.json(paymentMockService.incremental(input.cursor, input.limit));
    } catch (error) {
      if (error instanceof ExpiredPaymentCursorError) throw new HttpError(410, 'CURSOR_EXPIRED', error.message);
      throw error;
    }
  });

  router.post('/webhooks/hubspot', limits.webhook, asyncRoute(async (req, res) => {
    if (!verifyHubSpot(req)) throw new HttpError(401, 'INVALID_SIGNATURE', 'HubSpot signature is invalid');
    const result = await jobs().enqueue({ sources: ['hubspot'], requestedBy: 'webhook:hubspot', maxAttempts: env.SYNC_MAX_ATTEMPTS });
    res.status(202).json({ jobId: result.job.id, deduplicated: result.deduplicated });
  }));
  router.post('/webhooks/calendar', limits.webhook, asyncRoute(async (req, res) => {
    if (!verifyCalendar(req)) throw new HttpError(401, 'INVALID_TOKEN', 'Calendar channel token is invalid');
    const result = await jobs().enqueue({ sources: ['calendar'], requestedBy: 'webhook:calendar', maxAttempts: env.SYNC_MAX_ATTEMPTS });
    res.status(202).json({ jobId: result.job.id, deduplicated: result.deduplicated });
  }));
  router.post('/webhooks/payments', limits.webhook, asyncRoute(async (req, res) => {
    if (!verifyPayment(req)) throw new HttpError(401, 'INVALID_SIGNATURE', 'Payment signature is invalid');
    const payment = z
      .object({
        id: z.string().min(1),
        customerName: z.string().min(1),
        email: z.string().email(),
        amount: z.string().regex(/^\d+\.\d{2}$/)
        ,
        currency: z.string().length(3),
        status: z.enum(['succeeded', 'pending', 'failed', 'refunded']),
        updatedAt: z.string().datetime(),
        cursor: z.number().int().nonnegative().default(0),
      })
      .parse(req.body);
    await processPaymentWebhook(new SyncRepository(getDatabase()), payment);
    res.status(204).end();
  }));

  router.get('/auth/google', (_req, res) => {
    const service = new GoogleOAuthService(env);
    const { url, state } = service.authorization();
    const secure = env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `google_oauth_state=${encodeURIComponent(state)}; Path=/auth/google/callback; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    res.redirect(url);
  });
  router.get(
    '/auth/google/callback',
    asyncRoute(async (req, res) => {
      const query = z.object({ code: z.string().min(1).optional(), state: z.string().min(1).optional(), error: z.string().optional() }).parse(req.query);
      if (query.error) throw new HttpError(400, 'GOOGLE_AUTH_DENIED', `Google authorization failed: ${query.error}`);
      if (!query.code || !query.state) throw new HttpError(400, 'GOOGLE_AUTH_INVALID_CALLBACK', 'Google callback is missing code or state');
      const cookies = Object.fromEntries(
        (req.header('cookie') ?? '')
          .split(';')
          .map((value) => value.trim().split('=').map(decodeURIComponent))
          .filter((value) => value.length === 2) as Array<[string, string]>,
      );
      const service = new GoogleOAuthService(env);
      if (!cookies.google_oauth_state || !service.verifyState(query.state, cookies.google_oauth_state)) {
        throw new HttpError(400, 'GOOGLE_AUTH_STATE_MISMATCH', 'Google OAuth state is invalid or expired');
      }
      const tokens = await service.exchange(query.code);
      res.setHeader('Set-Cookie', 'google_oauth_state=; Path=/auth/google/callback; HttpOnly; SameSite=Lax; Max-Age=0');
      if (!tokens.refresh_token) throw new HttpError(400, 'GOOGLE_REFRESH_TOKEN_MISSING', 'Google did not return a refresh token. Revoke the app grant and authorize again.');
      // The token is written to a 0600 file inside APP_SECRETS_DIR and is never logged.
      const directory = path.resolve(env.APP_SECRETS_DIR);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, 'google-refresh-token.txt');
      await writeFile(file, tokens.refresh_token, { mode: 0o600, encoding: 'utf8' });
      res.type('html').send(
        `<!doctype html><html><body><h1>Google Calendar authorization complete</h1><p>The refresh token was written to <code>${file}</code> with owner-only permissions. Move it into your secret store as <code>GOOGLE_REFRESH_TOKEN</code> and delete the file.</p><p>You may close this window.</p></body></html>`,
      );
    }),
  );

  router.post(
    '/demo/:action',
    asyncRoute(async (req, res) => {
      if (!env.DEMO_CONTROLS_ENABLED) throw new HttpError(404, 'NOT_FOUND', 'Demo controls are disabled');
      if (!safeEqual(req.header('x-demo-key') ?? '', env.DEMO_CONTROL_KEY)) throw new HttpError(401, 'INVALID_DEMO_KEY', 'Demo control key is invalid');
      const action = z.string().min(1).max(64).parse(req.params.action);
      try {
        await new DemoService(getDatabase()).run(action);
        await recordAudit(getDatabase(), { actor: 'demo', action: 'demo_action', target: action });
        res.json({ message: 'Demo action completed' });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Unknown')) throw new HttpError(404, 'UNKNOWN_DEMO_ACTION', error.message);
        throw error;
      }
    }),
  );

  return router;
}

export { sources };
export type { Source };
