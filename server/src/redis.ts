import { Redis } from 'ioredis';
import type { NextFunction, Request, Response } from 'express';
import { getEnv } from './env.js';

let redisClient: Redis | null = null;

export function getRedis(): Redis {
  if (redisClient) return redisClient;
  const env = getEnv();
  redisClient = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null, // Required for BullMQ compatibility
    enableReadyCheck: true,
    lazyConnect: false,
  });
  redisClient.on('error', (err) => {
    console.error('[redis] error:', err.message);
  });
  return redisClient;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const pong = await getRedis().ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  if (redisClient) {
    await redisClient.quit().catch(() => undefined);
    redisClient = null;
  }
}

const appliedRateLimits = new WeakMap<Request, Set<string>>();

/**
 * Fixed-window Redis rate limiter middleware (fails closed with 503 if Redis is unreachable).
 * Idempotent per (request, keyPrefix) so stacked Express routers mounted at /api count each HTTP request once.
 */
export function createRedisRateLimiter(options: {
  keyPrefix: string;
  limit: number;
  windowSeconds: number;
  keyFn?: (req: Request) => string;
  redisClientFn?: () => { incr(key: string): Promise<number>; expire(key: string, seconds: number): Promise<unknown> };
}) {
  return async function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    let seen = appliedRateLimits.get(req);
    if (seen?.has(options.keyPrefix)) {
      next();
      return;
    }
    try {
      const client = options.redisClientFn ? options.redisClientFn() : getRedis();
      const subject = options.keyFn ? options.keyFn(req) : req.ip || 'unknown';
      const nowSec = Math.floor(Date.now() / 1000);
      const bucket = Math.floor(nowSec / options.windowSeconds);
      const key = `lp:rl:${options.keyPrefix}:${subject}:${bucket}`;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, options.windowSeconds + 1);
      }
      if (!seen) {
        seen = new Set<string>();
        appliedRateLimits.set(req, seen);
      }
      seen.add(options.keyPrefix);
      const remaining = Math.max(0, options.limit - count);
      res.setHeader('X-RateLimit-Limit', String(options.limit));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      if (count > options.limit) {
        const retryAfter = Math.max(1, (bucket + 1) * options.windowSeconds - nowSec);
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          error: 'Too many requests. Please wait a moment and try again.',
        });
        return;
      }
      next();
    } catch {
      res.status(503).json({
        error: 'Rate limiter unavailable (Redis connection failed).',
      });
    }
  };
}
