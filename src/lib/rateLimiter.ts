import type { NextFunction, Response } from 'express';
import type { AuthedRequest } from './auth';
import { AppError } from './errors';

interface BucketEntry {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimiterOptions {
  enabled: boolean;
  windowMs: number;
  maxRequests: number;
  locationMaxRequests: number;
}

/**
 * Token-bucket rate limiter (Bonus feature) with higher budget for high-frequency
 * rider location pings and clean X-RateLimit-* response headers.
 */
export class RateLimiter {
  private readonly enabled: boolean;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly locationMaxRequests: number;
  private readonly buckets = new Map<string, BucketEntry>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(options: RateLimiterOptions) {
    this.enabled = options.enabled;
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.locationMaxRequests = options.locationMaxRequests;

    this.cleanupTimer = setInterval(() => this.cleanup(), Math.max(30_000, this.windowMs));
    this.cleanupTimer.unref?.();
  }

  public stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  public middleware() {
    return (req: AuthedRequest, res: Response, next: NextFunction): void => {
      if (!this.enabled) {
        next();
        return;
      }

      // Skip health & docs endpoints
      if (
        req.path === '/health' ||
        req.path === '/ready' ||
        req.path.startsWith('/docs') ||
        req.path === '/openapi.json'
      ) {
        next();
        return;
      }

      const isLocationPing = req.method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(req.path);
      const limit = isLocationPing ? this.locationMaxRequests : this.maxRequests;
      const actorKey =
        req.user?.id ||
        req.headers.authorization?.slice(-16) ||
        req.ip ||
        req.socket.remoteAddress ||
        'anon';
      const bucketKey = `${isLocationPing ? 'loc' : 'api'}:${actorKey}`;

      const now = Date.now();
      let entry = this.buckets.get(bucketKey);
      if (!entry) {
        entry = { tokens: limit, lastRefillMs: now };
        this.buckets.set(bucketKey, entry);
      } else {
        const elapsed = now - entry.lastRefillMs;
        const refill = (elapsed / this.windowMs) * limit;
        entry.tokens = Math.min(limit, entry.tokens + refill);
        entry.lastRefillMs = now;
      }

      const resetSec = Math.ceil((now + this.windowMs) / 1000);
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, Math.floor(entry.tokens - 1))));
      res.setHeader('X-RateLimit-Reset', String(resetSec));

      if (entry.tokens < 1) {
        const retryAfterSec = Math.max(1, Math.ceil(((1 - entry.tokens) / limit) * (this.windowMs / 1000)));
        res.setHeader('Retry-After', String(retryAfterSec));
        next(
          AppError.tooManyRequests(
            'RATE_LIMIT_EXCEEDED',
            `Rate limit exceeded. Retry after ${retryAfterSec} seconds.`,
            { limit, window_ms: this.windowMs, retry_after_sec: retryAfterSec }
          )
        );
        return;
      }

      entry.tokens -= 1;
      next();
    };
  }

  private cleanup(): void {
    const cutoff = Date.now() - this.windowMs * 2;
    for (const [key, entry] of this.buckets.entries()) {
      if (entry.lastRefillMs < cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}
