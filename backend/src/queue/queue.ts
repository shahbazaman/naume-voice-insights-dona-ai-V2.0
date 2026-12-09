import mongoose from 'mongoose';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { AIAnalysis, Organization, ProcessingJob, Recording, Summary, Transcript, Translation, WorkerHeartbeat } from '../models/index.js';
import { storage } from '../services/storage/index.js';
import { notifyProcessingExhausted } from '../services/notificationService.js';
import { processRecording, pruneRecordingAudio } from '../services/pipeline.js';
import { classifyError } from '../services/ai/retry.js';
import { conflict } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export const QUEUE_NAME = 'recordings';
const MAX_ACTIVE_PER_USER = 200;
export interface JobData { jobId: string; recordingId: string; organizationId: string }

let redis: Redis | undefined;
let queue: Queue<JobData> | undefined;
const connection = () => (redis ??= new Redis(env().REDIS_URL!, { maxRetriesPerRequest: null }));
const getQueue = () => (queue ??= new Queue<JobData>(QUEUE_NAME, { connection: connection() }));

// ---- optional in-process execution (dev convenience when ENABLE_INLINE_WORKER=true) ----
const inline: JobData[] = [];
let inlineBusy = false;
const inFlight = new Set<string>();

async function drainInline() {
  if (inlineBusy) return;
  inlineBusy = true;
  try {
    while (inline.length) {
      const d = inline.shift()!;
      try {
        await handleJob(d, 1, 1);
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'inline job failed');
      }
    }
  } finally {
    inlineBusy = false;
  }
}

function dispatchInline(d: JobData, maxAttempts = 1) {
  if (inFlight.has(d.recordingId)) return;
  inFlight.add(d.recordingId);
  void handleJob(d, 1, maxAttempts)
    .catch((e) => logger.warn({ err: (e as Error).message, recordingId: d.recordingId }, 'background job failed'))
    .finally(() => inFlight.delete(d.recordingId));
}

/** Runs one job (BullMQ or inline mode): updates ProcessingJob and delegates to the pipeline. */
export async function handleJob(d: JobData, attemptsMade: number, attemptsMax: number) {
  const last = attemptsMade >= attemptsMax;
  await ProcessingJob.updateOne({ _id: d.jobId }, { status: 'processing', startedAt: new Date(), lockedAt: new Date(), $inc: { attempts: 1 } });
  const t0 = Date.now();
  try {
    await processRecording(d.recordingId, { isLastAttempt: last });
    await ProcessingJob.updateOne(
      { _id: d.jobId },
      { $set: { status: 'completed', completedAt: new Date(), durationMs: Date.now() - t0 }, $unset: { error: '', lockedAt: '', workerId: '' } },
    );
  } catch (e) {
    const transient = (e as { transient?: boolean }).transient;
    await ProcessingJob.updateOne(
      { _id: d.jobId },
      {
        $set: { status: transient && !last ? 'pending' : 'failed', error: (e as Error).message.slice(0, 480), durationMs: Date.now() - t0 },
        $unset: { lockedAt: '', workerId: '' },
      },
    );
    if (transient && !last) throw e; // let BullMQ back off and retry
    if (!transient) {
      const err = new Error((e as Error).message);
      err.name = 'UnrecoverableError';
      throw err;
    }
  }
}

/** Atomically claims the oldest due pending ProcessingJob in strict FIFO order (createdAt, _id). */
export async function claimNextMongoJob(workerId: string, now = new Date()) {
  return ProcessingJob.findOneAndUpdate(
    { status: 'pending', nextRunAt: { $lte: now } },
    { $set: { status: 'processing', startedAt: now, lockedAt: now, workerId }, $inc: { attempts: 1 } },
    { sort: { createdAt: 1, _id: 1 }, returnDocument: 'after' },
  );
}

/** Executes a job already claimed via `claimNextMongoJob` (attempts was already incremented on claim). */
export async function executeClaimedMongoJob(job: { _id: unknown; recordingId: unknown; organizationId: unknown; attempts: number }) {
  const org = await Organization.findById(job.organizationId).select('settings.queue.maxRetries').lean();
  const maxAttempts = (org?.settings?.queue?.maxRetries ?? 3) + 1;
  const last = job.attempts >= maxAttempts;
  const t0 = Date.now();
  try {
    await processRecording(String(job.recordingId), { isLastAttempt: last });
    await ProcessingJob.updateOne(
      { _id: job._id },
      {
        $set: { status: 'completed', completedAt: new Date(), durationMs: Date.now() - t0 },
        $unset: { error: '', lockedAt: '', workerId: '' },
      },
    );
  } catch (e) {
    const err = classifyError(e);
    if (err.transient && !last) {
      const backoffMs = Math.min(300_000, 5000 * 2 ** Math.max(0, job.attempts - 1));
      const nextRunAt = new Date(Date.now() + backoffMs);
      await ProcessingJob.updateOne(
        { _id: job._id },
        {
          $set: { status: 'pending', nextRunAt, error: err.message.slice(0, 480), durationMs: Date.now() - t0 },
          $unset: { lockedAt: '', workerId: '' },
        },
      );
      return;
    }
    await ProcessingJob.updateOne(
      { _id: job._id },
      {
        $set: { status: 'failed', completedAt: new Date(), error: err.message.slice(0, 480), durationMs: Date.now() - t0 },
        $unset: { lockedAt: '', workerId: '' },
      },
    );
  }
}

/** Recovers jobs whose worker lock expired (e.g. container crash/restart) without re-billing completed AI stages. */
export async function recoverStaleJobs(staleLockMs = env().STALE_LOCK_MS, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - staleLockMs);
  const stale = await ProcessingJob.find({
    status: 'processing',
    $or: [{ lockedAt: { $lt: cutoff } }, { lockedAt: { $exists: false }, startedAt: { $lt: cutoff } }],
  })
    .limit(50)
    .lean();

  let recovered = 0;
  for (const j of stale) {
    const org = await Organization.findById(j.organizationId).select('settings.queue settings.notifyOnFailure').lean();
    const maxAttempts = (org?.settings?.queue?.maxRetries ?? 3) + 1;
    const canRetry = (j.attempts ?? 1) < maxAttempts;

    const updated = await ProcessingJob.findOneAndUpdate(
      {
        _id: j._id,
        status: 'processing',
        $or: [{ lockedAt: { $lt: cutoff } }, { lockedAt: { $exists: false }, startedAt: { $lt: cutoff } }],
      },
      canRetry
        ? { $set: { status: 'pending', nextRunAt: now, error: 'Recovered stale worker lock' }, $unset: { lockedAt: '', workerId: '' } }
        : { $set: { status: 'failed', completedAt: now, error: 'Processing lock expired after max attempts' }, $unset: { lockedAt: '', workerId: '' } },
      { returnDocument: 'after' },
    );
    if (!updated) continue;

    if (canRetry) {
      await Recording.updateOne({ _id: j.recordingId, status: 'processing' }, { status: 'pending' });
    } else {
      const rec = await Recording.findById(j.recordingId).lean();
      if (rec && rec.status === 'processing') {
        const maxAutoRetries = org?.settings?.queue?.autoRetryMax ?? 5;
        const retryIntervalSec = org?.settings?.queue?.autoRetryIntervalSec ?? 300;
        const autoRetries = rec.processing?.autoRetries ?? 0;
        if (autoRetries < maxAutoRetries) {
          await Recording.updateOne(
            { _id: rec._id, status: 'processing' },
            {
              status: 'failed',
              error: 'Worker lock expired',
              'processing.retryExhausted': false,
              'processing.nextRetryAt': new Date(now.getTime() + retryIntervalSec * 1000),
            },
          );
        } else {
          await Recording.updateOne(
            { _id: rec._id, status: 'processing' },
            { status: 'failed', error: 'Worker lock expired', 'processing.retryExhausted': true, $unset: { 'processing.nextRetryAt': '' } },
          );
          await notifyProcessingExhausted({
            organizationId: rec.organizationId,
            userId: rec.userId,
            recordingId: rec._id,
            filename: rec.filename,
            contactName: rec.contactName,
            attempts: autoRetries,
            error: 'Worker lock expired',
            notifyAdmins: org?.settings?.notifyOnFailure !== false,
          }).catch(() => undefined);
        }
      }
    }
    recovered++;
  }
  return recovered;
}

export async function recordWorkerHeartbeat(workerId: string, activeJobs: number): Promise<void> {
  const e = env();
  await WorkerHeartbeat.updateOne(
    { _id: workerId },
    {
      $set: {
        workerId,
        driver: e.QUEUE_DRIVER,
        concurrency: e.QUEUE_DRIVER === 'redis' ? 2 : e.WORKER_CONCURRENCY,
        lastSeenAt: new Date(),
        pid: process.pid,
        activeJobs,
      },
    },
    { upsert: true },
  );
}

/** Deletes expired audio objects from storage while permanently preserving DB transcripts and AI results. */
export async function cleanupExpiredAudio(now = new Date()): Promise<number> {
  const fallbackCutoff = new Date(now.getTime() - env().AUDIO_RETENTION_DAYS * 86_400_000);
  const expired = await Recording.find({
    storageKey: { $exists: true, $ne: null },
    audioDeletedAt: { $exists: false },
    deletedAt: { $exists: false },
    status: { $in: ['completed', 'failed'] },
    $or: [
      { retainUntil: { $lte: now } },
      { retainUntil: { $exists: false }, createdAt: { $lte: fallbackCutoff } },
    ],
  })
    .limit(100)
    .select('_id storageKey')
    .lean();

  let cleaned = 0;
  for (const r of expired) {
    if (!r.storageKey) continue;
    await pruneRecordingAudio(r._id, r.storageKey);
    cleaned++;
  }
  return cleaned;
}

async function purgeRecordingBatch(recs: { _id: mongoose.Types.ObjectId | string; storageKey?: string | null }[]): Promise<number> {
  if (!recs.length) return 0;
  for (const r of recs) {
    if (r.storageKey) await storage().delete(r.storageKey).catch(() => undefined);
  }
  const ids = recs.map((r) => r._id);
  await Promise.all([
    Transcript.deleteMany({ recordingId: { $in: ids } }),
    Translation.deleteMany({ recordingId: { $in: ids } }),
    Summary.deleteMany({ recordingId: { $in: ids } }),
    AIAnalysis.deleteMany({ recordingId: { $in: ids } }),
    ProcessingJob.deleteMany({ recordingId: { $in: ids } }),
  ]);
  await Recording.deleteMany({ _id: { $in: ids } });
  return recs.length;
}

async function defaultDbUsedMb(): Promise<number | null> {
  const db = mongoose.connection.db;
  if (!db) return null;
  const stats = await db.stats();
  return (Number(stats.dataSize ?? 0) + Number(stats.indexSize ?? 0)) / (1024 * 1024);
}

/**
 * Protects 512 MB free-tier databases from write-lockouts:
 * 1) Prunes completed ProcessingJob logs (>7d).
 * 2) When dataSize+indexSize >= DB_MAX_MB, first trims heavy oldest Transcript + Translation text while
 *    PRESERVING Recording (Professional/Happiness/Service scores), Summary, and AIAnalysis dashboards.
 * 3) Only falls back to purging oldest full recordings if still over target or DB_RETENTION_DAYS > 0.
 */
export async function cleanupOldDatabaseRecords(
  opts: { now?: Date; getStatsMb?: () => Promise<number | null>; dbMaxMb?: number; dbRetentionDays?: number } = {},
): Promise<{ jobsPruned: number; transcriptsPruned: number; recordingsPruned: number; beforeMb: number | null; afterMb: number | null }> {
  const now = opts.now ?? new Date();
  const cfg = env();
  const maxMb = opts.dbMaxMb ?? cfg.DB_MAX_MB;
  const retentionDays = opts.dbRetentionDays ?? cfg.DB_RETENTION_DAYS;
  let transcriptsPruned = 0;
  let recordingsPruned = 0;

  const jobCutoff = new Date(now.getTime() - 7 * 86_400_000);
  const jobRes = await ProcessingJob.deleteMany({
    status: 'completed',
    $or: [{ completedAt: { $lte: jobCutoff } }, { completedAt: { $exists: false }, createdAt: { $lte: jobCutoff } }],
  });
  const jobsPruned = Number((jobRes as { deletedCount?: number })?.deletedCount ?? 0);

  if (retentionDays > 0) {
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
    for (let batch = 0; batch < 10; batch++) {
      const oldRecs = await Recording.find({
        status: { $in: ['completed', 'failed'] },
        createdAt: { $lte: cutoff },
      })
        .sort({ createdAt: 1, _id: 1 })
        .limit(200)
        .select('_id storageKey')
        .lean();
      if (!oldRecs.length) break;
      recordingsPruned += await purgeRecordingBatch(oldRecs);
    }
  }

  const readUsedMb = opts.getStatsMb ?? defaultDbUsedMb;
  const beforeMb = await readUsedMb().catch(() => null);
  let afterMb = beforeMb;

  if (maxMb > 0 && beforeMb !== null && beforeMb >= maxMb) {
    const targetMb = maxMb * 0.85;
    let currentMb = beforeMb;

    // Stage 1: Trim heavy oldest Transcript/Translation text first, keeping scores + Summary + AIAnalysis intact.
    for (let batch = 0; batch < 20 && currentMb > targetMb; batch++) {
      const oldTx = await Transcript.find({})
        .sort({ createdAt: 1, _id: 1 })
        .limit(100)
        .select('_id recordingId')
        .lean();
      if (!oldTx.length) break;
      const txIds = oldTx.map((t) => t._id);
      const recIds = oldTx.map((t) => t.recordingId);
      await Promise.all([
        Transcript.deleteMany({ _id: { $in: txIds } }),
        Translation.deleteMany({ recordingId: { $in: recIds } }),
        ProcessingJob.deleteMany({ recordingId: { $in: recIds } }),
      ]);
      transcriptsPruned += oldTx.length;
      const nextMb = await readUsedMb().catch(() => null);
      if (nextMb === null) break;
      currentMb = nextMb;
    }

    // Stage 2: Only if still over target after heavy transcript trimming, purge oldest full recordings.
    for (let batch = 0; batch < 20 && currentMb > targetMb; batch++) {
      const oldest = await Recording.find({ status: { $in: ['completed', 'failed'] } })
        .sort({ createdAt: 1, _id: 1 })
        .limit(100)
        .select('_id storageKey')
        .lean();
      if (!oldest.length) break;
      recordingsPruned += await purgeRecordingBatch(oldest);
      const nextMb = await readUsedMb().catch(() => null);
      if (nextMb === null) break;
      currentMb = nextMb;
    }

    afterMb = currentMb;
    if (transcriptsPruned > 0 || recordingsPruned > 0) {
      logger.warn(
        { beforeMb: Math.round(beforeMb), afterMb: Math.round(afterMb ?? beforeMb), transcriptsPruned, recordingsPruned, jobsPruned },
        'auto-pruned oldest DB records to stay under DB_MAX_MB',
      );
    }
  }

  return { jobsPruned, transcriptsPruned, recordingsPruned, beforeMb, afterMb };
}

/** Creates (at most one) active job per recording attempt and pushes it to the configured queue. */
export async function enqueueRecording(recordingId: string, orgId: string, userId: string, opts: { reprocess?: boolean } = {}) {
  const active = await ProcessingJob.findOne({ recordingId, status: { $in: ['pending', 'processing'] } });
  if (active) return active; // duplicate request: reuse, no second AI bill
  const userRecIds = await Recording.find({ userId, organizationId: orgId }).distinct('_id');
  const pendingForUser = await ProcessingJob.countDocuments({
    organizationId: orgId,
    status: { $in: ['pending', 'processing'] },
    recordingId: { $in: userRecIds },
  });
  if (pendingForUser >= MAX_ACTIVE_PER_USER) {
    throw conflict('Too many recordings are waiting to be processed. Please try again shortly.');
  }
  const n = await ProcessingJob.countDocuments({ recordingId });
  const job = await ProcessingJob.create({
    organizationId: orgId,
    recordingId,
    idempotencyKey: `process:${recordingId}:${n}`,
    status: 'pending',
    nextRunAt: new Date(),
  });
  await Recording.updateOne(
    { _id: recordingId },
    {
      status: 'pending',
      $unset: { error: '', 'processing.nextRetryAt': '' },
      ...(opts.reprocess ? { 'processing.autoRetries': 0, 'processing.retryExhausted': false } : {}),
    },
  );
  const e = env();
  const data: JobData = { jobId: String(job._id), recordingId, organizationId: orgId };
  if (e.QUEUE_DRIVER === 'redis' && e.REDIS_URL) {
    const org = await Organization.findById(orgId).select('settings.queue.maxRetries').lean();
    const maxAttempts = (org?.settings?.queue?.maxRetries ?? 3) + 1;
    await getQueue().add('process', data, {
      jobId: job.idempotencyKey.replace(/:/g, '_'),
      attempts: maxAttempts,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 24 * 3600, count: 1000 },
      removeOnFail: false,
    });
  } else if (e.ENABLE_INLINE_WORKER) {
    inline.push(data);
    void drainInline();
  }
  // When QUEUE_DRIVER === 'mongo' and !ENABLE_INLINE_WORKER, the dedicated worker container claims this FIFO job.
  return job;
}

/** Auto-resumes pending or stale-processing jobs only when inline worker mode is explicitly enabled. */
export async function ensureProcessing(recordingId: string) {
  if (process.env.NODE_ENV === 'test' || inFlight.has(recordingId)) return;
  const e = env();
  if (!e.ENABLE_INLINE_WORKER) return;
  if (e.QUEUE_DRIVER === 'redis' && e.REDIS_URL) return;
  const rec = await Recording.findById(recordingId).select('status organizationId processing.startedAt createdAt').lean();
  if (!rec) return;
  const now = Date.now();
  const isPending = rec.status === 'pending' && new Date(rec.createdAt).getTime() < now - 3000;
  const isStaleProcessing = rec.status === 'processing' && (!rec.processing?.startedAt || new Date(rec.processing.startedAt).getTime() < now - 120_000);
  if (!isPending && !isStaleProcessing) return;

  const job = await ProcessingJob.findOneAndUpdate(
    {
      recordingId,
      $or: [
        { status: 'pending', createdAt: { $lt: new Date(now - 3000) } },
        { status: 'processing', startedAt: { $lt: new Date(now - 120_000) } },
      ],
    },
    { status: 'processing', startedAt: new Date(), lockedAt: new Date() },
    { sort: { createdAt: -1 }, returnDocument: 'after' },
  );
  if (job) {
    dispatchInline({ jobId: String(job._id), recordingId, organizationId: String(rec.organizationId) }, 1);
    return;
  }
  const hasAny = await ProcessingJob.exists({ recordingId, status: { $in: ['pending', 'processing'] } });
  if (!hasAny && isPending) {
    const n = await ProcessingJob.countDocuments({ recordingId });
    const created = await ProcessingJob.create({ organizationId: rec.organizationId, recordingId, idempotencyKey: `process:${recordingId}:recover:${n}`, status: 'pending' });
    dispatchInline({ jobId: String(created._id), recordingId, organizationId: String(rec.organizationId) }, 1);
  }
}

/** Re-queues a recording. Keeps the saved Transcript by default to avoid paying to re-transcribe audio. */
export async function reprocess(recordingId: string, orgId: string, userId: string, opts: { full?: boolean } = {}) {
  const m = await import('../models/index.js');
  const ops: Promise<unknown>[] = [
    m.Summary.deleteOne({ recordingId }),
    m.AIAnalysis.deleteOne({ recordingId }),
    m.Translation.deleteMany({ recordingId }),
  ];
  if (opts.full) ops.push(m.Transcript.deleteOne({ recordingId }));
  await Promise.all(ops);
  return enqueueRecording(recordingId, orgId, userId, { reprocess: true });
}

export function startBullMqWorker(): Worker<JobData> {
  const w = new Worker<JobData>(
    QUEUE_NAME,
    async (job: Job<JobData>) => {
      await handleJob(job.data, job.attemptsMade + 1, job.opts.attempts ?? 1);
    },
    { connection: connection(), concurrency: 2, limiter: { max: 6, duration: 60_000 } },
  );
  w.on('failed', (job, err) => logger.warn({ jobId: job?.id, err: err.message }, 'job failed'));
  return w;
}

export async function closeRedisQueue(): Promise<void> {
  await queue?.close().catch(() => undefined);
  await redis?.quit().catch(() => undefined);
  queue = undefined;
  redis = undefined;
}

export async function queueCounts() {
  if (env().QUEUE_DRIVER !== 'redis' || !env().REDIS_URL) return null;
  return getQueue().getJobCounts('waiting', 'active', 'failed', 'completed', 'delayed');
}

let lastRetrySweepAt = 0;
let retrySweepBusy = false;

/** Picks up failed recordings whose retry interval elapsed and re-queues them (up to org's max auto-retries, default 5). */
export async function processDueRetries(opts: { force?: boolean; nowMs?: number } = {}): Promise<number> {
  if (!opts.force && process.env.NODE_ENV === 'test') return 0;
  if (retrySweepBusy) return 0;
  const nowMs = opts.nowMs ?? Date.now();
  if (!opts.force && nowMs - lastRetrySweepAt < 15_000) return 0;
  lastRetrySweepAt = nowMs;
  retrySweepBusy = true;
  let queued = 0;
  try {
    const now = new Date(nowMs);
    const legacyCutoff = new Date(nowMs - 5 * 60_000);
    const recentFloor = new Date(nowMs - 7 * 86_400_000);
    const due = await Recording.find({
      status: 'failed',
      deletedAt: { $exists: false },
      'processing.retryExhausted': { $ne: true },
      $or: [
        { 'processing.nextRetryAt': { $lte: now } },
        { 'processing.nextRetryAt': { $exists: false }, updatedAt: { $lte: legacyCutoff, $gte: recentFloor } },
      ],
    })
      .sort({ 'processing.nextRetryAt': 1, updatedAt: 1 })
      .limit(5)
      .select('_id organizationId userId filename contactName error processing')
      .lean();

    for (const r of due) {
      if (inFlight.has(String(r._id))) continue;
      const org = await Organization.findById(r.organizationId).select('settings.queue settings.notifyOnFailure').lean();
      const maxAutoRetries = org?.settings?.queue?.autoRetryMax ?? 5;
      const currentRetries = r.processing?.autoRetries ?? 0;

      if (currentRetries >= maxAutoRetries) {
        await Recording.updateOne(
          { _id: r._id, status: 'failed' },
          { 'processing.retryExhausted': true, $unset: { 'processing.nextRetryAt': '' } },
        );
        await notifyProcessingExhausted({
          organizationId: r.organizationId,
          userId: r.userId,
          recordingId: r._id,
          filename: r.filename,
          contactName: r.contactName,
          attempts: currentRetries,
          error: r.error ?? 'Processing failed',
          notifyAdmins: org?.settings?.notifyOnFailure !== false,
        }).catch(() => undefined);
        continue;
      }

      const claimed = await Recording.findOneAndUpdate(
        { _id: r._id, status: 'failed', 'processing.retryExhausted': { $ne: true } },
        {
          $set: { status: 'pending', 'processing.lastRetryAt': now },
          $unset: { error: '', 'processing.nextRetryAt': '' },
          $inc: { 'processing.autoRetries': 1 },
        },
        { returnDocument: 'after' },
      );
      if (!claimed) continue;
      await enqueueRecording(String(claimed._id), String(claimed.organizationId), String(claimed.userId));
      queued++;
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'due retry sweep error');
  } finally {
    retrySweepBusy = false;
  }
  return queued;
}
