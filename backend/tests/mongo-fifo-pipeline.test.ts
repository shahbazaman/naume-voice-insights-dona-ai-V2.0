import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AIAnalysis,
  Notification,
  Organization,
  ProcessingJob,
  Recording,
  Summary,
  Template,
  Transcript,
  Translation,
  User,
  UserGroup,
} from '../src/models/index.js';
import {
  claimNextMongoJob,
  cleanupExpiredAudio,
  cleanupOldDatabaseRecords,
  enqueueRecording,
  executeClaimedMongoJob,
  processDueRetries,
  recoverStaleJobs,
  reprocess,
} from '../src/queue/queue.js';
import { processRecording } from '../src/services/pipeline.js';
import { audioUrl } from '../src/services/recordingService.js';
import { setAiProviderForTests } from '../src/services/ai/index.js';
import { MockProvider } from '../src/services/ai/mockProvider.js';
import { AiError, type AiProvider, type GenerateArgs } from '../src/services/ai/provider.js';
import { GeminiProvider } from '../src/services/ai/geminiClient.js';
import { storage, newStorageKey } from '../src/services/storage/index.js';

function makeWav(seconds: number): Buffer {
  const sampleRate = 4000;
  const dataBytes = Math.max(16, Math.round(sampleRate * seconds));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate, 28); // byteRate (8-bit mono)
  h.writeUInt16LE(1, 32); // blockAlign
  h.writeUInt16LE(8, 34); // bitsPerSample
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([h, Buffer.alloc(dataBytes)]);
}

const getPath = (obj: Record<string, unknown>, dotPath: string): unknown => {
  let cur: unknown = obj;
  for (const part of dotPath.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
};

const setPath = (obj: Record<string, unknown>, dotPath: string, val: unknown) => {
  const parts = dotPath.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = val;
};

const unsetPath = (obj: Record<string, unknown>, dotPath: string) => {
  const parts = dotPath.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object') return;
    cur = cur[k] as Record<string, unknown>;
  }
  delete cur[parts[parts.length - 1]];
};

const normVal = (v: unknown): unknown => (v instanceof Types.ObjectId ? String(v) : v);

function matches(doc: Record<string, unknown>, filter: Record<string, unknown> = {}): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or') {
      if (!(cond as Record<string, unknown>[]).some((sub) => matches(doc, sub))) return false;
      continue;
    }
    if (k === '$and') {
      if (!(cond as Record<string, unknown>[]).every((sub) => matches(doc, sub))) return false;
      continue;
    }
    const val = normVal(getPath(doc, k));
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof Types.ObjectId) && !Array.isArray(cond)) {
      const ops = cond as Record<string, unknown>;
      for (const [op, target] of Object.entries(ops)) {
        if (op === '$exists') {
          if (Boolean(target) ? val === undefined : val !== undefined) return false;
        } else if (op === '$ne') {
          if (val === normVal(target)) return false;
        } else if (op === '$in') {
          const arr = (target as unknown[]).map(normVal);
          if (!arr.includes(val)) return false;
        } else if (op === '$lte') {
          if (val === undefined || val === null || (val as number | Date) > (target as number | Date)) return false;
        } else if (op === '$lt') {
          if (val === undefined || val === null || (val as number | Date) >= (target as number | Date)) return false;
        } else if (op === '$gte') {
          if (val === undefined || val === null || (val as number | Date) < (target as number | Date)) return false;
        }
      }
    } else if (val !== normVal(cond)) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>, isInsert = false) {
  for (const [k, v] of Object.entries(update)) {
    if (k.startsWith('$')) continue;
    if (v === undefined) unsetPath(doc, k);
    else setPath(doc, k, v);
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
      if (v === undefined) unsetPath(doc, k);
      else setPath(doc, k, v);
    }
  }
  if (isInsert && update.$setOnInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert as Record<string, unknown>)) {
      setPath(doc, k, v);
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset as Record<string, unknown>)) {
      unsetPath(doc, k);
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
      const cur = Number(getPath(doc, k) ?? 0);
      setPath(doc, k, cur + delta);
    }
  }
  doc.updatedAt = new Date();
}

function makeStore(defaults: Record<string, unknown> = {}) {
  const rows: Record<string, unknown>[] = [];
  const wrapDoc = (d: Record<string, unknown>) => ({
    ...d,
    toObject: () => ({ ...d }),
  });
  const queryOf = (list: Record<string, unknown>[], single = false) => {
    let cur = [...list];
    const q: Record<string, unknown> = {
      sort(s: Record<string, 1 | -1>) {
        const entries = Object.entries(s);
        cur.sort((a, b) => {
          for (const [k, dir] of entries) {
            const av = getPath(a, k);
            const bv = getPath(b, k);
            const cmp = av instanceof Date && bv instanceof Date
              ? av.getTime() - bv.getTime()
              : String(av ?? '').localeCompare(String(bv ?? ''));
            if (cmp !== 0) return cmp * dir;
          }
          return 0;
        });
        return q;
      },
      limit(n: number) { cur = cur.slice(0, n); return q; },
      skip(n: number) { cur = cur.slice(n); return q; },
      select() { return q; },
      lean: async () => (single ? (cur[0] ? { ...cur[0] } : null) : cur.map((x) => ({ ...x }))),
      distinct: async (field: string) => cur.map((x) => getPath(x, field)),
      then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
        Promise.resolve(single ? (cur[0] ? wrapDoc(cur[0]) : null) : cur.map(wrapDoc)).then(res, rej),
    };
    return q;
  };
  return {
    rows,
    attach(model: Record<string, unknown>) {
      vi.spyOn(model as never, 'find' as never).mockImplementation(((f = {}) => queryOf(rows.filter((r) => matches(r, f as Record<string, unknown>)))) as never);
      vi.spyOn(model as never, 'findOne' as never).mockImplementation(((f = {}) => queryOf(rows.filter((r) => matches(r, f as Record<string, unknown>)), true)) as never);
      vi.spyOn(model as never, 'findById' as never).mockImplementation(((id: unknown) => queryOf(rows.filter((r) => String(r._id) === String(id)), true)) as never);
      vi.spyOn(model as never, 'exists' as never).mockImplementation((async (f = {}) => {
        const found = rows.find((r) => matches(r, f as Record<string, unknown>));
        return found ? { _id: found._id } : null;
      }) as never);
      vi.spyOn(model as never, 'countDocuments' as never).mockImplementation((async (f = {}) => rows.filter((r) => matches(r, f as Record<string, unknown>)).length) as never);
      vi.spyOn(model as never, 'create' as never).mockImplementation((async (doc: Record<string, unknown>) => {
        const created: Record<string, unknown> = {
          _id: new Types.ObjectId(),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...structuredClone(defaults),
          ...doc,
        };
        rows.push(created);
        return wrapDoc(created);
      }) as never);
      vi.spyOn(model as never, 'updateOne' as never).mockImplementation((async (f: Record<string, unknown>, u: Record<string, unknown>, opts: { upsert?: boolean } = {}) => {
        const found = rows.find((r) => matches(r, f));
        if (found) {
          applyUpdate(found, u, false);
          return { modifiedCount: 1 };
        }
        if (opts?.upsert) {
          const created: Record<string, unknown> = { _id: new Types.ObjectId(), createdAt: new Date(), updatedAt: new Date(), ...structuredClone(defaults) };
          for (const [k, v] of Object.entries(f)) if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof Types.ObjectId)) setPath(created, k, v);
          applyUpdate(created, u, true);
          rows.push(created);
          return { upsertedCount: 1 };
        }
        return { modifiedCount: 0 };
      }) as never);
      vi.spyOn(model as never, 'updateMany' as never).mockImplementation((async (f: Record<string, unknown>, u: Record<string, unknown>) => {
        let n = 0;
        for (const r of rows) {
          if (matches(r, f)) { applyUpdate(r, u, false); n++; }
        }
        return { modifiedCount: n };
      }) as never);
      vi.spyOn(model as never, 'findOneAndUpdate' as never).mockImplementation((async (
        f: Record<string, unknown>,
        u: Record<string, unknown>,
        opts: { sort?: Record<string, 1 | -1>; new?: boolean; returnDocument?: 'before' | 'after'; upsert?: boolean } = {},
      ) => {
        let matched = rows.filter((r) => matches(r, f));
        if (opts?.sort) {
          const entries = Object.entries(opts.sort);
          matched = [...matched].sort((a, b) => {
            for (const [k, dir] of entries) {
              const av = getPath(a, k);
              const bv = getPath(b, k);
              const cmp = av instanceof Date && bv instanceof Date
                ? av.getTime() - bv.getTime()
                : String(av ?? '').localeCompare(String(bv ?? ''));
              if (cmp !== 0) return cmp * dir;
            }
            return 0;
          });
        }
        const target = matched[0];
        if (target) {
          const before = { ...target };
          applyUpdate(target, u, false);
          return wrapDoc(opts?.new || opts?.returnDocument === 'after' ? target : before);
        }
        if (opts?.upsert) {
          const created: Record<string, unknown> = { _id: new Types.ObjectId(), createdAt: new Date(), updatedAt: new Date(), ...structuredClone(defaults) };
          for (const [k, v] of Object.entries(f)) if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof Types.ObjectId)) setPath(created, k, v);
          applyUpdate(created, u, true);
          rows.push(created);
          return wrapDoc(created);
        }
        return null;
      }) as never);
      vi.spyOn(model as never, 'deleteOne' as never).mockImplementation((async (f: Record<string, unknown>) => {
        const idx = rows.findIndex((r) => matches(r, f));
        if (idx >= 0) { rows.splice(idx, 1); return { deletedCount: 1 }; }
        return { deletedCount: 0 };
      }) as never);
      vi.spyOn(model as never, 'deleteMany' as never).mockImplementation((async (f: Record<string, unknown>) => {
        let n = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], f)) { rows.splice(i, 1); n++; }
        }
        return { deletedCount: n };
      }) as never);
    },
  };
}

describe('MongoDB FIFO queue, worker recovery, and 6 cost optimizations', () => {
  const orgId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  let orgStore: ReturnType<typeof makeStore>;
  let recStore: ReturnType<typeof makeStore>;
  let jobStore: ReturnType<typeof makeStore>;
  let trStore: ReturnType<typeof makeStore>;
  let sumStore: ReturnType<typeof makeStore>;
  let anaStore: ReturnType<typeof makeStore>;
  let transStore: ReturnType<typeof makeStore>;
  let notifStore: ReturnType<typeof makeStore>;
  let tmpStorageFiles: string[] = [];

  beforeEach(() => {
    orgStore = makeStore();
    recStore = makeStore({ processing: { attempts: 0, autoRetries: 0, retryExhausted: false } });
    jobStore = makeStore({ attempts: 0, status: 'pending', nextRunAt: new Date() });
    trStore = makeStore();
    sumStore = makeStore();
    anaStore = makeStore();
    transStore = makeStore();
    notifStore = makeStore();

    orgStore.attach(Organization as never);
    recStore.attach(Recording as never);
    jobStore.attach(ProcessingJob as never);
    trStore.attach(Transcript as never);
    sumStore.attach(Summary as never);
    anaStore.attach(AIAnalysis as never);
    transStore.attach(Translation as never);
    notifStore.attach(Notification as never);

    vi.spyOn(Template, 'findOne').mockReturnValue({ lean: async () => null } as never);
    vi.spyOn(User, 'findById').mockReturnValue({ lean: async () => null } as never);
    vi.spyOn(User, 'find').mockReturnValue({ select: () => ({ lean: async () => [] }) } as never);
    vi.spyOn(UserGroup, 'findOne').mockReturnValue({ lean: async () => null } as never);

    orgStore.rows.push({
      _id: orgId,
      name: 'Test Org',
      settings: {
        queue: { maxPerMin: 6, intervalSec: 10, maxRetries: 2, autoRetryMax: 5, autoRetryIntervalSec: 300 },
        minAiDurationSec: 10,
        retentionDays: 30,
        notifyOnFailure: true,
      },
    });
  });

  afterEach(async () => {
    setAiProviderForTests(undefined);
    vi.restoreAllMocks();
    for (const key of tmpStorageFiles) {
      await storage().delete(key).catch(() => undefined);
    }
    tmpStorageFiles = [];
    await rm('./.test-storage', { recursive: true, force: true }).catch(() => undefined);
  });

  async function saveAudioToStorage(wav: Buffer): Promise<string> {
    const key = newStorageKey(String(orgId));
    const st = storage();
    const { writeFile } = await import('node:fs/promises');
    const dir = await mkdtemp(path.join(tmpdir(), 'test-wav-'));
    try {
      const f = path.join(dir, 'a.wav');
      await writeFile(f, wav);
      const target = await st.createUploadTarget(key, 'audio/wav', wav.length);
      // LocalStorage exposes pathFor; write directly for unit speed
      if ('ensureDir' in st && typeof (st as { ensureDir: (k: string) => Promise<void> }).ensureDir === 'function') {
        await (st as { ensureDir: (k: string) => Promise<void>; pathFor: (k: string) => string }).ensureDir(key);
        await writeFile((st as { pathFor: (k: string) => string }).pathFor(key), wav);
      } else {
        void target;
      }
      tmpStorageFiles.push(key);
      return key;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('queues 10 concurrent calls without blocking and claims strictly in createdAt FIFO order without duplicates', async () => {
    const callsMade: string[] = [];
    const baseMock = new MockProvider();
    setAiProviderForTests({
      name: 'mock',
      async generateJson<T>(args: GenerateArgs<T>) {
        if (args.task === 'transcribe') callsMade.push(args.task);
        return baseMock.generateJson(args);
      },
    });

    const wav = makeWav(32);
    const recIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const key = await saveAudioToStorage(wav);
      const rec = await Recording.create({
        organizationId: orgId,
        userId,
        source: 'upload',
        filename: `call-${i}.wav`,
        mimeType: 'audio/wav',
        fileSize: wav.length,
        storageKey: key,
        status: 'uploaded',
      });
      recIds.push(String(rec._id));
    }

    // 10 simultaneous enqueues must all succeed cleanly without 409 conflict
    const jobs = await Promise.all(recIds.map((id) => enqueueRecording(id, String(orgId), String(userId))));
    expect(jobs).toHaveLength(10);

    // Assign deterministic ascending createdAt timestamps
    const t0 = Date.now() - 10_000;
    jobStore.rows.forEach((j, idx) => { j.createdAt = new Date(t0 + idx * 100); });

    // Competing claims must never claim the same job twice
    const [c1, c2] = await Promise.all([claimNextMongoJob('worker-1'), claimNextMongoJob('worker-2')]);
    expect(c1).toBeTruthy();
    expect(c2).toBeTruthy();
    expect(String(c1!._id)).not.toBe(String(c2!._id));
    expect([String(c1!.recordingId), String(c2!.recordingId)]).toEqual([recIds[0], recIds[1]]);

    await executeClaimedMongoJob(c1!);
    await executeClaimedMongoJob(c2!);

    // Remaining 8 claimed strictly in FIFO order (WORKER_CONCURRENCY=1)
    const claimedOrder: string[] = [];
    while (true) {
      const next = await claimNextMongoJob('worker-1');
      if (!next) break;
      claimedOrder.push(String(next.recordingId));
      await executeClaimedMongoJob(next);
    }
    expect(claimedOrder).toEqual(recIds.slice(2));
    expect(recStore.rows.every((r) => r.status === 'completed')).toBe(true);
    expect(callsMade).toHaveLength(10);
  });

  it('recovers stale locks safely, backs off transient failures via nextRunAt, and runs processDueRetries without Redis', async () => {
    const now = new Date();
    const rec1 = await Recording.create({ organizationId: orgId, userId, source: 'upload', filename: 'stale.wav', status: 'processing' });
    const staleJob = await ProcessingJob.create({
      organizationId: orgId,
      recordingId: rec1._id,
      idempotencyKey: `process:${rec1._id}:0`,
      status: 'processing',
      attempts: 1,
      lockedAt: new Date(now.getTime() - 700_000),
      workerId: 'dead-worker',
    });

    const recovered = await recoverStaleJobs(600_000, now);
    expect(recovered).toBe(1);
    expect(jobStore.rows[0].status).toBe('pending');
    expect(jobStore.rows[0].lockedAt).toBeUndefined();
    expect(recStore.rows[0].status).toBe('pending');

    // Transient AI failure moves job back to pending with future nextRunAt backoff
    const wav = makeWav(32);
    const key = await saveAudioToStorage(wav);
    await Recording.updateOne({ _id: rec1._id }, { storageKey: key });
    setAiProviderForTests({
      name: 'failing-mock',
      async generateJson() {
        throw new AiError('Temporary 429 rate limit', true, 'rate_limited');
      },
    });
    const claimed = await claimNextMongoJob('worker-1', now);
    expect(String(claimed!._id)).toBe(String(staleJob._id));
    await executeClaimedMongoJob(claimed!);
    expect(jobStore.rows[0].status).toBe('pending');
    expect((jobStore.rows[0].nextRunAt as Date).getTime()).toBeGreaterThan(Date.now());
    // Must not claim before nextRunAt
    expect(await claimNextMongoJob('worker-1', now)).toBeNull();

    // Due retry sweep re-queues failed recording without Redis, and stops + notifies after autoRetryMax
    const recFailed = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'retry-me.wav',
      status: 'failed',
      error: 'Upstream timeout',
      processing: { autoRetries: 1, nextRetryAt: new Date(now.getTime() - 1000), retryExhausted: false },
    });
    const queued = await processDueRetries({ force: true, nowMs: now.getTime() });
    expect(queued).toBe(1);
    const updatedRec = recStore.rows.find((r) => String(r._id) === String(recFailed._id))!;
    expect(updatedRec.status).toBe('pending');
    expect((updatedRec.processing as { autoRetries: number }).autoRetries).toBe(2);

    // Exhausted auto-retries marks retryExhausted and creates Notification
    const recExhausted = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'exhausted.wav',
      status: 'failed',
      error: 'Quota exceeded',
      processing: { autoRetries: 5, nextRetryAt: new Date(now.getTime() - 1000), retryExhausted: false },
    });
    await processDueRetries({ force: true, nowMs: now.getTime() });
    const exRec = recStore.rows.find((r) => String(r._id) === String(recExhausted._id))!;
    expect((exRec.processing as { retryExhausted: boolean }).retryExhausted).toBe(true);
    expect(notifStore.rows).toHaveLength(1);
  });

  it('uses combined 2-call AI pipeline (transcribe + analyze) and verifies evidence', async () => {
    const tasks: string[] = [];
    const baseMock = new MockProvider();
    setAiProviderForTests({
      name: 'mock',
      async generateJson<T>(args: GenerateArgs<T>) {
        tasks.push(args.task);
        return baseMock.generateJson(args);
      },
    });

    const wav = makeWav(35);
    const key = await saveAudioToStorage(wav);
    const rec = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'long.wav',
      mimeType: 'audio/wav',
      fileSize: wav.length,
      storageKey: key,
      status: 'pending',
    });

    const res = await processRecording(String(rec._id));
    expect(res).toBe('done');
    expect(tasks).toEqual(['transcribe', 'analyze']);
    expect(trStore.rows).toHaveLength(1);
    expect(sumStore.rows).toHaveLength(1);
    expect(anaStore.rows).toHaveLength(1);
    expect(recStore.rows[0].status).toBe('completed');
    expect(recStore.rows[0].sentiment).toBe('positive');
    expect((anaStore.rows[0].performanceScores as { score: number | null }[])[0].score).toBe(85);
  });

  it('skips Gemini AI (0 calls) under MIN_AI_DURATION_SEC and preserves Transcript on default reprocess()', async () => {
    const tasks: string[] = [];
    const baseMock = new MockProvider();
    setAiProviderForTests({
      name: 'mock',
      async generateJson<T>(args: GenerateArgs<T>) {
        tasks.push(args.task);
        return baseMock.generateJson(args);
      },
    });

    // 1) Short 5s call (< 10s) -> 0 AI calls
    const shortWav = makeWav(5);
    const shortKey = await saveAudioToStorage(shortWav);
    const shortRec = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'short.wav',
      mimeType: 'audio/wav',
      fileSize: shortWav.length,
      storageKey: shortKey,
      status: 'pending',
    });
    await processRecording(String(shortRec._id));
    expect(tasks).toEqual([]);
    expect(recStore.rows[0].status).toBe('completed');
    expect((recStore.rows[0].processing as { lastStage: string }).lastStage).toBe('skipped_short');
    expect(trStore.rows).toHaveLength(0);

    // 2) Normal 15s call (>= 10s) -> reprocess() keeps Transcript (1 AI call), reprocess(full=true) deletes Transcript (2 AI calls)
    const longWav = makeWav(15);
    const longKey = await saveAudioToStorage(longWav);
    const longRec = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'normal.wav',
      mimeType: 'audio/wav',
      fileSize: longWav.length,
      storageKey: longKey,
      status: 'pending',
    });
    await processRecording(String(longRec._id));
    expect(tasks).toEqual(['transcribe', 'analyze']);

    tasks.length = 0;
    await reprocess(String(longRec._id), String(orgId), String(userId));
    expect(trStore.rows).toHaveLength(1); // Transcript preserved!
    expect(sumStore.rows).toHaveLength(0);
    expect(anaStore.rows).toHaveLength(0);

    const job1 = await claimNextMongoJob('worker-1');
    expect(job1).toBeTruthy();
    await executeClaimedMongoJob(job1!);
    expect(tasks).toEqual(['analyze']); // No second transcribe call!

    tasks.length = 0;
    await reprocess(String(longRec._id), String(orgId), String(userId), { full: true });
    expect(trStore.rows).toHaveLength(0); // Full reprocess deleted Transcript
    const job2 = await claimNextMongoJob('worker-1');
    expect(job2).toBeTruthy();
    await executeClaimedMongoJob(job2!);
    expect(tasks).toEqual(['transcribe', 'analyze']);
  });

  it('cleans up expired audio while preserving DB records and returns retention message on audioUrl()', async () => {
    const wav = makeWav(35);
    const key = await saveAudioToStorage(wav);
    const rec = await Recording.create({
      organizationId: orgId,
      userId,
      source: 'upload',
      filename: 'old.wav',
      mimeType: 'audio/wav',
      fileSize: wav.length,
      storageKey: key,
      status: 'completed',
      retainUntil: new Date(Date.now() - 86_400_000),
    });
    await Transcript.create({ recordingId: rec._id, organizationId: orgId, fullText: 'Speaker 1: Hi', segments: [], speakers: [] });
    await Summary.create({ recordingId: rec._id, organizationId: orgId, overview: 'Saved summary' });
    await AIAnalysis.create({ recordingId: rec._id, organizationId: orgId, sentiment: 'positive' });

    const cleaned = await cleanupExpiredAudio();
    expect(cleaned).toBe(1);
    expect(await storage().head(key)).toBeNull();
    expect(recStore.rows[0].storageKey).toBeUndefined();
    expect(recStore.rows[0].audioDeletedAt).toBeInstanceOf(Date);
    expect(trStore.rows).toHaveLength(1);
    expect(sumStore.rows).toHaveLength(1);
    expect(anaStore.rows).toHaveLength(1);

    const info = await audioUrl(String(rec._id), {
      userId: String(userId),
      orgId: String(orgId),
      role: 'admin',
      privileges: [],
      name: 'Admin',
    });
    expect(info).toMatchObject({
      url: null,
      audioDeleted: true,
      message: 'Audio file was removed per retention policy; transcript and AI summary remain available.',
    });
  });

  it('GeminiProvider enforces MINIMAL/zero thinking on ALL tasks when budget=0, routes GEMINI_ANALYSIS_MODEL, verifies unique models, and falls back cleanly on 400', async () => {
    const gp = new GeminiProvider();
    const calls: unknown[] = [];
    const fakeClient = {
      models: {
        generateContent: vi.fn(async (req: { config?: { thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string }; audioTimestamp?: boolean } }) => {
          calls.push({ thinkingConfig: req.config?.thinkingConfig, audioTimestamp: req.config?.audioTimestamp });
          if (req.config?.thinkingConfig !== undefined) {
            throw Object.assign(new Error('Request contains an invalid argument.'), { status: 400 });
          }
          return {
            text: JSON.stringify({ segments: [{ index: 0, text: 'hola' }] }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          };
        }),
      },
    };
    (gp as unknown as { ai: unknown }).ai = fakeClient;
    const { TranslationSchema } = await import('../src/services/ai/schemas.js');
    const out = await gp.generateJson({ task: 'translate', system: 's', prompt: 'p', schema: TranslationSchema });
    expect(calls).toEqual([{ thinkingConfig: { thinkingLevel: 'MINIMAL' }, audioTimestamp: undefined }, { thinkingConfig: undefined, audioTimestamp: undefined }]);
    expect(out.data.segments[0].text).toBe('hola');
    expect(out.usage).toEqual({ inputTokens: 10, outputTokens: 5 });

    const { buildThinkingConfig } = await import('../src/services/ai/geminiClient.js');
    expect(buildThinkingConfig('gemini-3.5-flash-lite', 0)).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(buildThinkingConfig('gemini-3.5-flash-lite', 0, 'transcribe')).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(buildThinkingConfig('gemini-2.5-flash-lite', 0)).toEqual({ thinkingBudget: 0 });
    expect(buildThinkingConfig('gemini-2.5-flash-lite', 0, 'transcribe')).toEqual({ thinkingBudget: 0 });

    // Verify transcribe generateText sends MINIMAL thinking (never HIGH bloat), plain text mode, and falls back on 400.
    const gpTranscribe = new GeminiProvider();
    const tCalls: unknown[] = [];
    (gpTranscribe as unknown as { ai: unknown }).ai = {
      models: {
        generateContent: vi.fn(async (req: { config?: { thinkingConfig?: { thinkingLevel?: string }; audioTimestamp?: unknown; responseMimeType?: string; temperature?: number; maxOutputTokens?: number } }) => {
          tCalls.push({ thinkingConfig: req.config?.thinkingConfig, audioTimestamp: req.config?.audioTimestamp, responseMimeType: req.config?.responseMimeType, temperature: req.config?.temperature, maxOutputTokens: req.config?.maxOutputTokens });
          if (req.config?.thinkingConfig !== undefined) {
            throw Object.assign(new Error('thinking not supported'), { status: 400 });
          }
          return {
            text: 'LANG: ml\nSPEAKERS: S1=agent\nTRANSCRIPT:\nS1: ഹലോ നമസ്കാരം',
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 12 },
          };
        }),
      },
    };
    const tOut = await gpTranscribe.generateText({ task: 'transcribe', system: 's', prompt: 'p' });
    expect(tCalls).toEqual([
      { thinkingConfig: { thinkingLevel: 'MINIMAL' }, audioTimestamp: undefined, responseMimeType: 'text/plain', temperature: 0, maxOutputTokens: 65536 },
      { thinkingConfig: undefined, audioTimestamp: undefined, responseMimeType: 'text/plain', temperature: 0, maxOutputTokens: 65536 },
    ]);
    expect(tOut.data).toContain('ഹലോ നമസ്കാരം');

    // Verify GEMINI_TRANSCRIBE_MODEL / GEMINI_ANALYSIS_MODEL routing and deduplicated verifyModel().
    const verifiedModels: string[] = [];
    const routedModels: string[] = [];
    const gpSplit = new GeminiProvider();
    (gpSplit as unknown as { transcribeModel: string; analysisModel: string; ai: unknown }).transcribeModel = 'gemini-2.5-flash';
    (gpSplit as unknown as { transcribeModel: string; analysisModel: string; ai: unknown }).analysisModel = 'gemini-2.5-flash-lite';
    (gpSplit as unknown as { ai: unknown }).ai = {
      models: {
        get: vi.fn(async ({ model }: { model: string }) => { verifiedModels.push(model); return { name: model }; }),
        generateContent: vi.fn(async (req: { model: string }) => {
          routedModels.push(req.model);
          return { text: JSON.stringify({ segments: [{ index: 0, text: 'ok' }] }), usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } };
        }),
      },
    };
    await gpSplit.verifyModel();
    expect(verifiedModels).toEqual([expect.any(String), 'gemini-2.5-flash', 'gemini-2.5-flash-lite']);
    await gpSplit.generateJson({ task: 'analyze', system: 's', prompt: 'p', schema: TranslationSchema });
    expect(routedModels).toEqual(['gemini-2.5-flash-lite']);
  });

  it('auto-prunes oldest DB records by DB_RETENTION_DAYS and DB_MAX_MB (dataSize+indexSize) while preserving newest calls', async () => {
    const { parseEnv } = await import('../src/config/env.js');
    const parsed = parseEnv({ MONGODB_URI: 'mongodb://x', JWT_SECRET: 'a'.repeat(32), ANDROID_SYNC_SECRET: 'b'.repeat(16) });
    expect(parsed.DB_MAX_MB).toBe(420);
    expect(parsed.DB_RETENTION_DAYS).toBe(0);

    // 1. Test DB_RETENTION_DAYS age pruning + completed ProcessingJob (>7d) cleanup.
    const tOld = new Date('2026-10-01T00:00:00Z');
    const tNew = new Date('2026-12-08T00:00:00Z');
    const rOld = await Recording.create({ organizationId: orgId, userId, source: 'upload', filename: 'old.wav', status: 'completed', createdAt: tOld });
    const rNew = await Recording.create({ organizationId: orgId, userId, source: 'upload', filename: 'new.wav', status: 'completed', createdAt: tNew });
    await Transcript.create({ recordingId: rOld._id, organizationId: orgId, originalLanguage: 'ml', fullText: 'old text' });
    await Transcript.create({ recordingId: rNew._id, organizationId: orgId, originalLanguage: 'ml', fullText: 'new text' });
    await Summary.create({ recordingId: rOld._id, organizationId: orgId, overview: 'old sum' });
    await AIAnalysis.create({ recordingId: rOld._id, organizationId: orgId, sentiment: 'neutral', customerIntent: 'x', urgency: 'low', resolutionStatus: 'resolved' });
    await ProcessingJob.create({ organizationId: orgId, recordingId: rOld._id, idempotencyKey: 'k-old', status: 'completed', completedAt: tOld });
    await ProcessingJob.create({ organizationId: orgId, recordingId: rNew._id, idempotencyKey: 'k-new', status: 'completed', completedAt: tNew });

    const ageRes = await cleanupOldDatabaseRecords({
      now: new Date('2026-12-09T00:00:00Z'),
      dbMaxMb: 0,
      dbRetentionDays: 30,
      getStatsMb: async () => 120,
    });
    expect(ageRes.jobsPruned).toBe(1);
    expect(ageRes.recordingsPruned).toBe(1);
    expect(recStore.rows.map((x) => x.filename)).toEqual(['new.wav']);
    expect(trStore.rows.map((x) => x.fullText)).toEqual(['new text']);
    expect(sumStore.rows).toHaveLength(0);
    expect(anaStore.rows).toHaveLength(0);

    // 2. Test DB_MAX_MB Stage 1 trims oldest 100 Transcripts while PRESERVING Recording scores, Summary, AIAnalysis, and newest Transcript.
    const rScoreKeep = await Recording.create({
      organizationId: orgId, userId, source: 'upload', filename: 'scored-old.wav', status: 'completed',
      scores: { professional: 88, happiness: 82, service: 90 },
      createdAt: new Date('2026-11-20T00:00:00Z'),
    });
    for (let i = 0; i < 100; i++) {
      await Transcript.create({
        recordingId: rScoreKeep._id, organizationId: orgId, originalLanguage: 'ml', fullText: `heavy-${i}`,
        createdAt: new Date(Date.UTC(2026, 10, 20, 0, i)),
      });
    }
    await Summary.create({ recordingId: rScoreKeep._id, organizationId: orgId, overview: 'kept summary' });
    await AIAnalysis.create({ recordingId: rScoreKeep._id, organizationId: orgId, sentiment: 'positive', customerIntent: 'buy', urgency: 'low', resolutionStatus: 'resolved' });

    const stage1Res = await cleanupOldDatabaseRecords({
      now: new Date('2026-12-09T00:00:00Z'),
      dbMaxMb: 420,
      dbRetentionDays: 0,
      getStatsMb: async () => (trStore.rows.length <= 1 ? 320 : 445),
    });
    expect(stage1Res.transcriptsPruned).toBe(100);
    expect(stage1Res.recordingsPruned).toBe(0);
    expect(recStore.rows.some((x) => x.filename === 'scored-old.wav')).toBe(true);
    expect(sumStore.rows.some((x) => x.overview === 'kept summary')).toBe(true);
    expect(anaStore.rows).toHaveLength(1);
    expect(trStore.rows.map((x) => x.fullText)).toEqual(['new text']);

    // 3. Test DB_MAX_MB Stage 2 falls back to purging oldest full recordings only if still above target after Stage 1.
    trStore.rows.length = 0;
    for (let i = 0; i < 100; i++) {
      await Recording.create({
        organizationId: orgId, userId, source: 'upload', filename: `batch-${i}.wav`, status: 'completed',
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)),
      });
    }
    const sizeRes = await cleanupOldDatabaseRecords({
      now: new Date('2026-12-09T00:00:00Z'),
      dbMaxMb: 420,
      dbRetentionDays: 0,
      getStatsMb: async () => (recStore.rows.length <= 2 ? 320 : 445),
    });
    expect(sizeRes.recordingsPruned).toBe(100);
    expect(sizeRes.beforeMb).toBe(445);
    expect(sizeRes.afterMb).toBe(320);
    expect(recStore.rows.map((x) => x.filename)).toEqual(['new.wav', 'scored-old.wav']);
  });
});
