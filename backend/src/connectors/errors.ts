import type { ErrorClass } from './sdk';

export class ConnectorError extends Error {
  constructor(
    public readonly source: string,
    message: string,
    public readonly status?: number,
    public readonly body?: unknown,
    public readonly errorClass: ErrorClass = 'permanent',
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}

export class ExpiredCheckpointError extends ConnectorError {
  constructor(source: string, message = 'Provider checkpoint is no longer valid') {
    super(source, message, 410, undefined, 'invalid_checkpoint');
    this.name = 'ExpiredCheckpointError';
  }
}
