import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../observability/logger';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const notFound: RequestHandler = (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Route not found'));

export const errorHandler: ErrorRequestHandler = (error, req, res: Response, _next) => {
  const known = error instanceof HttpError;
  const validation = error instanceof ZodError;
  const status = known ? error.status : validation ? 400 : 500;
  const code = known ? error.code : validation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
  const message = known || validation ? error.message : 'An unexpected error occurred';
  const requestId = (res.locals.requestId as string | undefined) ?? req.headers['x-request-id'];
  if (status >= 500) logger.error('request_failed', { requestId, method: req.method, path: req.path, error });
  else logger.warn('request_rejected', { requestId, method: req.method, path: req.path, status, code });
  res.status(status).json({ error: { code, message, requestId } });
};
