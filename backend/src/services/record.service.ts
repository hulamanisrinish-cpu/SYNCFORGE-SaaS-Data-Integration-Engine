import type { RecordRepository } from '../database/repositories/record.repository';
import type { RecordQuery } from '../types/domain';

export class RecordService {
  constructor(private readonly repository: RecordRepository) {}
  list(query: RecordQuery) { return this.repository.list(query); }
  find(id: number) { return this.repository.find(id); }
}
