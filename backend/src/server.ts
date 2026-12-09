import { createApp } from './app.js';
import { connectDb, disconnectDb } from './config/db.js';
import { env } from './config/env.js';
import { aiProvider } from './services/ai/index.js';
import {
  claimNextMongoJob,
  cleanupExpiredAudio,
  cleanupOldDatabaseRecords,
  closeRedisQueue,
  executeClaimedMongoJob,
  processDueRetries,
  recoverStaleJobs,
} from './queue/queue.js';
import { logger } from './utils/logger.js';

const app = createApp();
export default app;

async function main() {
  const e = env(); // throws a readable error listing every missing variable
  await connectDb();
  if (e.AI_MODE === 'mock') {
    logger.warn('AI_MODE=mock: results are FAKE test data. Set AI_MODE=gemini for real processing.');
  } else {
    await aiProvider().verifyModel?.().catch((err) => logger.warn({ err: (err as Error).message }, 'Gemini model check failed'));
  }
  const queueLabel =
    e.QUEUE_DRIVER === 'redis' && e.REDIS_URL
      ? 'redis-bullmq'
      : e.ENABLE_INLINE_WORKER
        ? 'inline-dev'
        : 'mongo-fifo';

  const server = app.listen(e.PORT, () =>
    logger.info(
      { port: e.PORT, env: e.NODE_ENV, storage: e.STORAGE_PROVIDER, queue: queueLabel, serveFrontend: e.SERVE_FRONTEND },
      'api listening',
    ),
  );

  let retryTimer: NodeJS.Timeout | undefined;
  let cleanupTimer: NodeJS.Timeout | undefined;
  let inlineDraining = false;
  if (e.ENABLE_INLINE_WORKER) {
    if (e.QUEUE_DRIVER === 'mongo') {
      void recoverStaleJobs().catch(() => undefined);
      void cleanupExpiredAudio().catch(() => undefined);
      void cleanupOldDatabaseRecords().catch(() => undefined);
      cleanupTimer = setInterval(() => {
        void cleanupExpiredAudio().catch(() => undefined);
        void cleanupOldDatabaseRecords().catch(() => undefined);
      }, 3_600_000);
      cleanupTimer.unref();
    }
    retryTimer = setInterval(() => {
      void processDueRetries().catch(() => undefined);
      if (e.QUEUE_DRIVER === 'mongo' && !inlineDraining) {
        inlineDraining = true;
        void (async () => {
          try {
            await recoverStaleJobs().catch(() => undefined);
            for (let job = await claimNextMongoJob('web-inline'); job; job = await claimNextMongoJob('web-inline')) {
              await executeClaimedMongoJob(job);
            }
          } finally {
            inlineDraining = false;
          }
        })().catch(() => undefined);
      }
    }, 30_000);
    retryTimer.unref();
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    logger.info('api shutting down');
    if (retryTimer) clearInterval(retryTimer);
    if (cleanupTimer) clearInterval(cleanupTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeRedisQueue();
    await disconnectDb();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
