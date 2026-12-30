// Shared constants and error type for the worker core.

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** Sync lock staleness. A multi-channel sync with AI calls can legitimately run for minutes
 * (per-channel watch budget, fetch timeouts, two AI passes per signal), so the lock must be
 * considered "still running" for longer than the worst case, or a second sync overlaps the
 * first and both can act on the same positions (double events, double live exits). */
export const SYNC_LOCK_MS = 300_000;
export const SYNC_BUSY_ERROR = 'Another sync is already running';

/** An expected user-facing error with an HTTP status (the API turns it into {error}). */
export class ActionError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}
