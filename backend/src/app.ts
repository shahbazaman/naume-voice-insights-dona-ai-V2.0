import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express, type Response } from 'express';
import { connectDb } from './config/db.js';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { limits } from './middleware/rateLimit.js';
import { requestId } from './middleware/requestId.js';
import { corsPolicy, sanitizeInput, securityHeaders } from './middleware/security.js';
import { buildRouter } from './routes/index.js';
import { logger } from './utils/logger.js';

const SPA_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob: https:; connect-src 'self' https: blob:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|txt|xml|json|webmanifest)$/i;
const FRONTEND_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/dist');

function applySpaSecurityHeaders(res: Response) {
  res.setHeader('Content-Security-Policy', SPA_CSP);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : 1);
  app.use(requestId, securityHeaders(), corsPolicy());
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () =>
      logger.info({ requestId: req.id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - t0 }, 'request'),
    );
    next();
  });

  app.use('/api', limits.global());
  app.use((req, res, next) =>
    req.path.startsWith('/api/storage/local') ? next() : express.json({ limit: '1mb' })(req, res, next),
  );
  app.use(cookieParser(), sanitizeInput);

  app.use('/api', (req, _res, next) => {
    if (process.env.NODE_ENV === 'test' || req.path === '/health' || req.path === '/health/ready') return next();
    connectDb().then(() => next(), next);
  });
  app.use('/api', buildRouter());

  if (env().SERVE_FRONTEND && !process.env.VERCEL && existsSync(FRONTEND_DIST)) {
    const staticMiddleware = express.static(FRONTEND_DIST, {
      index: false,
      setHeaders(res, filePath) {
        applySpaSecurityHeaders(res);
        const rel = path.relative(FRONTEND_DIST, filePath).replace(/\\/g, '/');
        if (rel.startsWith('assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (rel === 'index.html' || rel === 'sw.js' || rel === 'manifest.webmanifest') {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=86400');
        }
      },
    });
    app.use((req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) return next();
      return staticMiddleware(req, res, next);
    });
    app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
      if (STATIC_EXT_RE.test(req.path)) return next();
      applySpaSecurityHeaders(res);
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
    });
  }

  app.use(notFoundHandler, errorHandler);
  return app;
}
