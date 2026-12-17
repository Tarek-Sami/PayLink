/**
 * US-13 / Section 2.5 status re-query backoff policy for UNKNOWN payments:
 * Attempt #1: +1 minute after initial timeout
 * Attempt #2: +5 minutes after inconclusive Attempt #1
 * Attempt #3: +15 minutes after inconclusive Attempt #2
 * After 3 exhausted attempts, nextRetryAt becomes null and payment stays UNKNOWN with held funds.
 */
export const REQUERY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const MAX_REQUERY_ATTEMPTS = REQUERY_DELAYS_MS.length;
export const REQUERY_LEASE_MS = 60_000;
