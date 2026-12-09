import { hostname } from 'node:os';
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { ProcessingJob, Recording } from '../models/index.js';
import { aiProvider } from '../services/ai/index.js';
import {
  claimNextMongoJob,
  cleanupExpiredAudio,
  cleanupOldDatabaseRecords,
  closeRedisQueue,
  executeClaimedMongoJob,
  processDueRetries,
  recordWorkerHeartbeat,
  recoverStaleJobs,
  startBullMqWorker,
} from '../queue/queue.js';
import { logger } from '../utils/logger.js';

const workerId = `${hostname()}:${process.pid}`;

/**
 * Standalone always-on worker process (`npm run start:worker`).
 * Runs either the strict FIFO MongoDB queue (default, WORKER_CONCURRENCY=1) or BullMQ when QUEUE_DRIVER=redis.
 */
async function main() {
  const e = env();
  await connectDb();
  if (e.AI_MODE === 'mock') {
    logger.warn('AI_MODE=mock: worker results are FAKE test data.');
  } else {
    await aiProvider().verifyModel?.().catch((err) => logger.warn({ err: (err as Error).message }, 'Gemini model check failed'));
  }

  let shuttingDown = false;
  const activeJobIds = new Set<string>();
  const wakeResolvers: Array<() => void> = [];
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (shuttingDown) return resolve();
      const timer = setTimeout(() => {
        const i = wakeResolvers.indexOf(done);
        if (i >= 0) wakeResolvers.splice(i, 1);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      wakeResolvers.push(done);
    });

  await recordWorkerHeartbeat(workerId, 0).catch(() => undefined);

  const heartbeatTimer = setInterval(() => {
    void recordWorkerHeartbeat(workerId, activeJobIds.size).catch(() => undefined);
  }, 15_000);
  heartbeatTimer.unref();

  const retryTimer = setInterval(() => {
    if (!shuttingDown) void processDueRetries().catch(() => undefined);
  }, 30_000);
  retryTimer.unref();

  const cleanupTimer = setInterval(() => {
    if (!shuttingDown) {
      void cleanupExpiredAudio()
        .then((n) => { if (n > 0) logger.info({ cleaned: n }, 'expired audio cleanup completed'); })
        .catch((err) => logger.warn({ err: (err as Error).message }, 'expired audio cleanup error'));
      void cleanupOldDatabaseRecords().catch((err) => logger.warn({ err: (err as Error).message }, 'DB cleanup error'));
    }
  }, 3_600_000);
  cleanupTimer.unref();

  // Initial sweeps on startup
  void cleanupExpiredAudio().catch(() => undefined);
  void cleanupOldDatabaseRecords().catch(() => undefined);
  void processDueRetries().catch(() => undefined);

  if (e.QUEUE_DRIVER === 'redis') {
    if (!e.REDIS_URL) throw new Error('REDIS_URL is required when QUEUE_DRIVER=redis');
    const w = startBullMqWorker();
    logger.info({ ai: aiProvider().name, driver: 'redis-bullmq', workerId }, 'worker started');
    const stop = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(heartbeatTimer);
      clearInterval(retryTimer);
      clearInterval(cleanupTimer);
      await w.close();
      await closeRedisQueue();
      await disconnectDb();
      process.exit(0);
    };
    process.on('SIGTERM', () => void stop());
    process.on('SIGINT', () => void stop());
    return;
  }

  // MongoDB strict FIFO worker loop
  await recoverStaleJobs().then((n) => { if (n > 0) logger.info({ recovered: n }, 'recovered stale jobs on startup'); }).catch(() => undefined);

  const staleTimer = setInterval(() => {
    if (!shuttingDown) {
      void recoverStaleJobs()
        .then((n) => { if (n > 0) logger.info({ recovered: n }, 'recovered stale jobs'); })
        .catch(() => undefined);
    }
  }, Math.max(30_000, Math.floor(e.STALE_LOCK_MS / 4)));
  staleTimer.unref();

  const runSlot = async (slot: number) => {
    const slotWorkerId = `${workerId}#${slot}`;
    while (!shuttingDown) {
      try {
        const job = await claimNextMongoJob(slotWorkerId);
        if (!job) {
          await recordWorkerHeartbeat(workerId, activeJobIds.size).catch(() => undefined);
          await sleep(e.QUEUE_POLL_MS);
          continue;
        }
        const jobId = String(job._id);
        activeJobIds.add(jobId);
        await recordWorkerHeartbeat(workerId, activeJobIds.size).catch(() => undefined);

        // Renew lock periodically so long legitimate transcriptions never expire mid-flight
        const lockRenew = setInterval(() => {
          void ProcessingJob.updateOne({ _id: job._id, status: 'processing' }, { lockedAt: new Date() }).catch(() => undefined);
        }, 60_000);
        lockRenew.unref();

        try {
          await executeClaimedMongoJob(job);
        } finally {
          clearInterval(lockRenew);
          activeJobIds.delete(jobId);
          await recordWorkerHeartbeat(workerId, activeJobIds.size).catch(() => undefined);
        }
      } catch (err) {
        logger.warn({ err: (err as Error).message, slot }, 'mongo worker loop error');
        await sleep(e.QUEUE_POLL_MS);
      }
    }
  };

  logger.info({ ai: aiProvider().name, driver: 'mongo-fifo', concurrency: e.WORKER_CONCURRENCY, pollMs: e.QUEUE_POLL_MS, workerId }, 'worker started');
  const slots = Array.from({ length: e.WORKER_CONCURRENCY }, (_, i) => runSlot(i + 1));

  const stop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ activeJobs: activeJobIds.size }, 'worker shutting down');
    clearInterval(heartbeatTimer);
    clearInterval(retryTimer);
    clearInterval(cleanupTimer);
    clearInterval(staleTimer);
    while (wakeResolvers.length) wakeResolvers.pop()?.();

    // Wait up to 25s for active jobs to finish gracefully; release remaining locks if timed out
    await Promise.race([
      Promise.allSettled(slots),
      new Promise<void>((r) => setTimeout(r, 25_000)),
    ]);

    if (activeJobIds.size > 0) {
      const ids = [...activeJobIds];
      const recs = await ProcessingJob.find({ _id: { $in: ids }, status: 'processing' }).select('recordingId').lean();
      await ProcessingJob.updateMany(
        { _id: { $in: ids }, status: 'processing' },
        { $set: { status: 'pending', nextRunAt: new Date() }, $unset: { lockedAt: '', workerId: '' } },
      ).catch(() => undefined);
      if (recs.length) {
        await Recording.updateMany(
          { _id: { $in: recs.map((r) => r.recordingId) }, status: 'processing' },
          { status: 'pending' },
        ).catch(() => undefined);
      }
    }
    await disconnectDb();
    process.exit(0);
  };

  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
