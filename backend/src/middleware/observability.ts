import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { logger } from '../observability/logger';
import { httpDuration, httpRequests } from '../observability/metrics';

const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const requestContext: RequestHandler = (req, res, next) => {
  const incoming = req.header('x-request-id');
  const requestId = incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  req.headers['x-request-id'] = requestId;
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const route = (req.route as { path?: string } | undefined)?.path ?? req.path;
    httpRequests.inc({ method: req.method, route, status: res.statusCode });
    httpDuration.observe({ method: req.method, route }, Number(elapsedMs.toFixed(3)));
    logger.info('http_request', {
      requestId,
      method: req.method,
      path: req.path,
      route,
      status: res.statusCode,
      durationMs: Number(elapsedMs.toFixed(2)),
    });
  });
  next();
};
