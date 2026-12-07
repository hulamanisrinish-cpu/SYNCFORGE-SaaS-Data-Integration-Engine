import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { parse } from 'yaml';
import { apiKeyAuth } from './middleware/auth';
import { errorHandler, notFound } from './middleware/errors';
import { requestContext } from './middleware/observability';
import { createRateLimits } from './middleware/rate-limits';
import { createRouter } from './routes';
import { loadEnv, type AppEnv } from './config/env';

export function createApp(env: AppEnv = loadEnv()) {
  const app = express();
  const limits = createRateLimits(env);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(requestContext);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors({ origin: env.FRONTEND_ORIGIN, credentials: false }));
  app.use(limits.api);
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buffer) => {
        (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );

  const specPath = [
    path.resolve(__dirname, '../../docs/openapi.yaml'),
    path.resolve(__dirname, '../../../docs/openapi.yaml'),
    path.resolve(process.cwd(), '../docs/openapi.yaml'),
    path.resolve(process.cwd(), 'docs/openapi.yaml'),
  ].find(existsSync);
  if (!specPath) throw new Error('Unable to locate docs/openapi.yaml');
  const specification = parse(readFileSync(specPath, 'utf8'));
  app.get('/docs/openapi.json', (_req, res) => res.json(specification));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(specification));

  app.use(apiKeyAuth(env));
  app.use(createRouter(env, limits));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
