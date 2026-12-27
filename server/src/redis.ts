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

/**
 * Fixed-window Redis rate limiter middleware (fails closed with 503 if Redis is unreachable).
 */
export function createRedisRateLimiter(options: {
  keyPrefix: string;
  limit: number;
  windowSeconds: number;
  keyFn?: (req: Request) => string;
}) {
  return async function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
    try {
      const client = getRedis();
      const subject = options.keyFn ? options.keyFn(req) : req.ip || 'unknown';
      const bucket = Math.floor(Date.now() / (options.windowSeconds * 1000));
      const key = `lp:rl:${options.keyPrefix}:${subject}:${bucket}`;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, options.windowSeconds + 1);
      }
      const remaining = Math.max(0, options.limit - count);
      res.setHeader('X-RateLimit-Limit', String(options.limit));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      if (count > options.limit) {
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
