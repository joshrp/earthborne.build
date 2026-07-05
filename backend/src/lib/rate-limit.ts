import type { Context } from "hono";

// Simple in-memory token bucket: `capacity` requests, refilling one token
// every `refillIntervalMs`. Good enough at this scale — the backend is a
// single Node process with no shared cache (see docs/architecture.md).
export class TokenBucketLimiter {
  private readonly buckets = new Map<
    string,
    { tokens: number; lastRefill: number }
  >();
  private readonly capacity: number;
  private readonly refillIntervalMs: number;

  constructor(capacity: number, refillIntervalMs: number) {
    this.capacity = capacity;
    this.refillIntervalMs = refillIntervalMs;
  }

  // Returns true if a token was available and has been consumed.
  take(key: string): boolean {
    const now = Date.now();
    const bucket = this.buckets.get(key) ?? {
      tokens: this.capacity,
      lastRefill: now,
    };

    const refilled = Math.floor(
      (now - bucket.lastRefill) / this.refillIntervalMs,
    );
    if (refilled > 0) {
      bucket.tokens = Math.min(this.capacity, bucket.tokens + refilled);
      bucket.lastRefill += refilled * this.refillIntervalMs;
    }

    if (bucket.tokens <= 0) {
      this.buckets.set(key, bucket);
      return false;
    }

    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }

  clear(): void {
    this.buckets.clear();
  }
}

// Locks a key out for `cooldownMs` after `threshold` consecutive failures.
// A success clears the count; a lockout that has expired is dropped
// entirely (rather than left at `threshold`) so recovery is a clean reset
// instead of one more failure away from re-locking.
export class FailureLockout {
  private readonly attempts = new Map<
    string,
    { count: number; lockedUntil: number }
  >();
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(threshold: number, cooldownMs: number) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
  }

  isLocked(key: string): boolean {
    const entry = this.attempts.get(key);
    if (!entry?.lockedUntil) return false;
    if (Date.now() < entry.lockedUntil) return true;
    this.attempts.delete(key);
    return false;
  }

  recordFailure(key: string): void {
    const entry = this.attempts.get(key) ?? { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= this.threshold) {
      entry.lockedUntil = Date.now() + this.cooldownMs;
    }
    this.attempts.set(key, entry);
  }

  recordSuccess(key: string): void {
    this.attempts.delete(key);
  }

  clear(): void {
    this.attempts.clear();
  }
}

// Client IP, matching the reverse-proxy setup in docs/deployment.md's
// nginx example: `X-Real-IP` is set unconditionally to `$remote_addr`
// (nginx overwrites any client-supplied value), so it's the trustworthy
// choice and preferred. `X-Forwarded-For` is only ever appended to by nginx
// (`$proxy_add_x_forwarded_for`), so earlier hops in that header can be
// forged by the client — the last hop is nginx's own view of the
// connecting peer, so that's the one taken if `X-Real-IP` is absent.
// Requests with neither header (no reverse proxy in front) share a single
// "unknown" bucket.
export function getClientIp(c: Context): string {
  const realIp = c.req.header("X-Real-IP")?.trim();
  if (realIp) return realIp;

  const forwardedFor = c.req.header("X-Forwarded-For");
  if (forwardedFor) {
    const hops = forwardedFor
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }

  return "unknown";
}
