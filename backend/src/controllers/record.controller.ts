import type { RequestHandler } from 'express';
import { z } from 'zod';
import { getDatabase } from '../database/connection';
import { RecordRepository } from '../database/repositories/record.repository';
import { HttpError } from '../middleware/errors';
import { RecordService } from '../services/record.service';
import { recordTypes, sources } from '../types/domain';

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  source: z.enum(sources).optional(),
  recordType: z.enum(recordTypes as [string, ...string[]]).optional(),
  status: z.string().trim().min(1).optional(),
  includeDeleted: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((value) => value === true || value === 'true'),
  sortBy: z.enum(['sourceUpdatedAt', 'createdAt', 'name', 'amount', 'status']).default('sourceUpdatedAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

const service = () => new RecordService(new RecordRepository(getDatabase()));

export const listRecords: RequestHandler = async (req, res) => {
  const parsed = querySchema.parse(req.query);
  res.json(await service().list({ ...parsed, recordType: parsed.recordType }));
};

export const getRecord: RequestHandler = async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const record = await service().find(id);
  if (!record) throw new HttpError(404, 'RECORD_NOT_FOUND', `Record ${id} was not found`);
  res.json({ data: record });
};
