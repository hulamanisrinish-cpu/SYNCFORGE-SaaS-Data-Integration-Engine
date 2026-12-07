import { rateLimit } from 'express-rate-limit';
import type { AppEnv } from '../config/env';

const response = { error: { code: 'RATE_LIMITED', message: 'Too many requests; retry later' } };

export function createRateLimits(env: AppEnv) {
  const base = (limit: number, extra: { skip?: (req: { path: string }) => boolean } = {}) =>
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: response,
      ...extra,
    });
  return {
    api: base(env.RATE_LIMIT_MAX, { skip: (req) => ['/health', '/ready', '/metrics'].includes(req.path) }),
    sync: rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: response }),
    webhook: rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false, message: response }),
  };
}
