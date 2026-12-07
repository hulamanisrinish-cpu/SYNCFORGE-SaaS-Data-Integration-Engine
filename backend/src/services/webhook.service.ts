import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { loadEnv } from '../config/env';
import { SyncRepository } from '../database/repositories/sync.repository';
import type { Payment } from '../types/domain';
import { normalizePayment } from '../normalizers';

const equal = (actual: string, expected: string) => { const a = Buffer.from(actual); const b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a, b); };
const raw = (req: Request) => (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body));
export function verifyPayment(req: Request): boolean { const secret = loadEnv().PAYMENTS_WEBHOOK_SECRET; const signature = req.header('x-payment-signature') ?? ''; const expected = createHmac('sha256', secret).update(raw(req)).digest('hex'); return equal(signature, expected); }
export function verifyCalendar(req: Request): boolean { const expected = loadEnv().GOOGLE_WEBHOOK_CHANNEL_TOKEN; return Boolean(expected && equal(req.header('x-goog-channel-token') ?? '', expected)); }
export function verifyHubSpot(req: Request): boolean { const secret = loadEnv().HUBSPOT_WEBHOOK_CLIENT_SECRET; if (!secret) return false; const signature = req.header('x-hubspot-signature-v3') ?? ''; const timestamp = req.header('x-hubspot-request-timestamp') ?? ''; if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300_000) return false; const uri = `${req.protocol}://${req.get('host')}${req.originalUrl}`; const expected = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${req.method}${uri}`), raw(req), Buffer.from(timestamp)])).digest('base64'); return equal(signature, expected); }
export async function processPaymentWebhook(repository: SyncRepository, payment: Payment) { return repository.upsertMany([normalizePayment(payment)]); }
