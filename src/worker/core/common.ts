// Shared constants and error type for the worker core.

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
export const SYNC_LOCK_MS = 60_000;
export const SYNC_BUSY_ERROR = 'Another sync is already running';

/** An expected user-facing error with an HTTP status (the API turns it into {error}). */
export class ActionError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}
