import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { HttpError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

interface Opts {
  windowMs: number;
  limit: number;
  name: string;
  perUser?: boolean;
  skip?: (req: Request) => boolean;
}

export function limiter({ windowMs, limit, name, perUser, skip }: Opts) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip,
    keyGenerator: (req: Request) => {
      if (perUser) {
        if (req.device) return `d:${req.device.id}`;
        if (req.auth) return `u:${req.auth.userId}`;
      }
      return ipKeyGenerator(req.ip ?? 'unknown');
    },
    handler: (req, _res, next) => {
      logger.warn({ limiter: name, requestId: req.id, ip: req.ip }, 'rate limit exceeded');
      next(new HttpError(429, 'Too many requests. Please slow down and try again shortly.', 'rate_limited'));
    },
  });
}

// Separate budgets for anonymous/shared-NAT (per-IP) and authenticated (per-user/per-device) traffic.
// Sized so 45+ office employees sharing a single NAT IP behind Northflank's proxy do not hit false-positive 429s
// when polling /api/recordings/* or syncing via /api/mobile/sync/*.
export const limits = {
  global: () =>
    limiter({
      name: 'global',
      windowMs: 60_000,
      limit: 4500,
      skip: (req) => req.path === '/health' || req.path === '/health/ready',
    }),
  auth: () => limiter({ name: 'auth', windowMs: 15 * 60_000, limit: 20 }),
  refresh: () => limiter({ name: 'refresh', windowMs: 15 * 60_000, limit: 300 }),
  passwordReset: () => limiter({ name: 'reset', windowMs: 60 * 60_000, limit: 5 }),
  upload: () => limiter({ name: 'upload', windowMs: 60 * 60_000, limit: 600, perUser: true }),
  ai: () => limiter({ name: 'ai', windowMs: 60 * 60_000, limit: 60, perUser: true }),
  integration: () => limiter({ name: 'integration', windowMs: 60_000, limit: 300 }),
};
