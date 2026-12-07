import type { RequestHandler } from 'express';
import type { AppEnv } from '../config/env';
import { safeEqual } from '../utils/crypto';
import { HttpError } from './errors';

/**
 * Public surface. Webhooks authenticate with provider signatures, Swagger is read-only, and the
 * three probe endpoints must stay reachable by infrastructure.
 */
const PUBLIC_PATHS = ['/health', '/ready', '/metrics', '/docs', '/docs/openapi.json'];

const isPublic = (path: string): boolean =>
  PUBLIC_PATHS.some((publicPath) => path === publicPath || path.startsWith(`${publicPath}/`)) ||
  path.startsWith('/webhooks/') ||
  path.startsWith('/auth/google');

/**
 * When `ADMIN_API_KEY` is configured, every non-public route requires `x-api-key`. This is an
 * operator credential, not an end-user identity system: the README states the tenant boundary
 * that is and is not implemented.
 */
export function apiKeyAuth(env: AppEnv): RequestHandler {
  return (req, _res, next) => {
    if (!env.ADMIN_API_KEY || isPublic(req.path)) return next();
    const provided = req.header('x-api-key') ?? '';
    if (!safeEqual(provided, env.ADMIN_API_KEY)) return next(new HttpError(401, 'UNAUTHORIZED', 'A valid x-api-key header is required'));
    next();
  };
}
