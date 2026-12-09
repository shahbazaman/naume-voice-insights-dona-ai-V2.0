import type { QueryFilter } from 'mongoose';
import { AIAnalysis, ProcessingJob, Recording, Summary, Transcript, Translation, Organization } from '../models/index.js';
import type { RecordingDoc } from '../models/Recording.js';
import { hasPrivilege, type AuthCtx } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { storage, newStorageKey } from './storage/index.js';
import { enqueueRecording, ensureProcessing, processDueRetries } from '../queue/queue.js';
import { ALLOWED_EXT, MIME_BY_KIND, detectAudioKind, extOf, isAllowedClientMime, safeDisplayName } from '../utils/audio.js';
import { badRequest, conflict, forbidden, notFound, tooLarge } from '../utils/errors.js';
import { translateSegments } from './ai/translationService.js';
import { logger } from '../utils/logger.js';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Organization isolation + "view all calls" privilege. Every recording query goes through this. */
export function recordingScope(a: AuthCtx): QueryFilter<RecordingDoc> {
  const base: QueryFilter<RecordingDoc> = { organizationId: a.orgId, deletedAt: { $exists: false } };
  if (hasPrivilege(a, 'view_all_calls')) return base;
  const own: QueryFilter<RecordingDoc>[] = [{ userId: a.userId }];
  if (a.agentName) own.push({ agentName: a.agentName });
  return { ...base, $or: own };
}

/** Returns 404 (not 403) for other organizations' ids so existence is not leaked (IDOR protection). */
export async function getAccessible(id: string, a: AuthCtx) {
  const rec = await Recording.findOne({ _id: id, ...recordingScope(a) });
  if (!rec) throw notFound('Recording not found');
  return rec;
}

export interface UploadInput {
  filename: string; mimeType: string; fileSize: number; checksum: string; duration?: number;
  agentName?: string; contactName?: string; phoneNumber?: string; direction?: 'in' | 'out'; callDate?: Date;
}

export async function createUpload(a: AuthCtx, input: UploadInput, source: 'upload' | 'android', deviceId?: string) {
  const maxBytes = env().MAX_UPLOAD_MB * 1024 * 1024;
  if (input.fileSize > maxBytes) throw tooLarge(`File is larger than the ${env().MAX_UPLOAD_MB} MB limit`);
  const name = safeDisplayName(input.filename);
  if (!ALLOWED_EXT.includes(extOf(name))) throw badRequest('Unsupported audio file type.');
  if (!isAllowedClientMime(input.mimeType, extOf(name))) throw badRequest('Only audio files are accepted');
  if (input.duration && input.duration > env().MAX_DURATION_MIN * 60) throw badRequest(`Recording is longer than the ${env().MAX_DURATION_MIN} minute limit`);

  const dup = await Recording.findOne({ organizationId: a.orgId, checksum: input.checksum, deletedAt: { $exists: false } }).lean();
  if (dup && dup.status === 'uploaded' && String(dup.userId) === a.userId && dup.storageKey) {
    // An earlier upload of this exact file never finished (network drop, app killed): hand out a fresh signed URL for the same record.
    return { recordingId: String(dup._id), upload: await storage().createUploadTarget(dup.storageKey, dup.mimeType ?? input.mimeType, dup.fileSize ?? input.fileSize), resumed: true };
  }
  if (dup) throw Object.assign(conflict('This recording was already uploaded'), { details: { recordingId: String(dup._id) } });

  const org = await Organization.findById(a.orgId).lean();
  const key = newStorageKey(a.orgId);
  const rec = await Recording.create({
    organizationId: a.orgId, userId: a.userId, deviceId, source, filename: name, mimeType: input.mimeType, fileSize: input.fileSize,
    duration: input.duration, storageKey: key, checksum: input.checksum, status: 'uploaded', consentConfirmed: true,
    agentName: input.agentName || a.agentName || a.name, contactName: input.contactName, phoneNumber: input.phoneNumber,
    direction: input.direction ?? 'out', callDate: input.callDate ?? new Date(),
    retainUntil: new Date(Date.now() + (org?.settings?.retentionDays ?? env().AUDIO_RETENTION_DAYS) * 86_400_000),
  });
  const target = await storage().createUploadTarget(key, input.mimeType, input.fileSize);
  return { recordingId: String(rec._id), upload: target };
}

/** Verifies what was actually stored (size + magic bytes) before any processing is queued. */
export async function completeUpload(a: AuthCtx, recordingId: string, deviceId?: string) {
  const rec = await Recording.findOne({ _id: recordingId, organizationId: a.orgId, userId: a.userId, deletedAt: { $exists: false } });
  if (!rec || !rec.storageKey) throw notFound('Recording not found');
  if (deviceId && String(rec.deviceId) !== deviceId) throw notFound('Recording not found');
  if (rec.status !== 'uploaded') return { recordingId, status: rec.status }; // idempotent: repeated calls never enqueue twice
  const head = await storage().head(rec.storageKey);
  const reject = async (msg: string) => {
    await storage().delete(rec.storageKey!).catch(() => undefined);
    await Recording.deleteOne({ _id: rec._id });
    throw badRequest(msg);
  };
  if (!head) throw badRequest('The file was not uploaded yet');
  if (head.size !== rec.fileSize) return reject('Uploaded file size does not match what was declared');
  const kind = await detectAudioKind(await storage().readHead(rec.storageKey, 65536), rec.mimeType ?? undefined);
  if (!kind) return reject('The uploaded file is not a valid audio file');
  rec.mimeType = MIME_BY_KIND[kind]; await rec.save();
  await enqueueRecording(String(rec._id), a.orgId, a.userId);
  return { recordingId, status: 'pending' };
}

export interface ListQuery {
  page: number; pageSize: number; q?: string; agent?: string; status?: string; sentiment?: string; direction?: string;
  language?: string; from?: Date; to?: Date; sort: 'callDate' | 'duration' | 'createdAt'; order: 'asc' | 'desc';
}
export async function listRecordings(a: AuthCtx, q: ListQuery) {
  if (env().ENABLE_INLINE_WORKER) void processDueRetries().catch(() => undefined);
  const f: QueryFilter<RecordingDoc> = recordingScope(a);
  const and: QueryFilter<RecordingDoc>[] = [];
  if (q.q) { const re = new RegExp(escapeRe(q.q), 'i'); and.push({ $or: [{ agentName: re }, { contactName: re }, { phoneNumber: re }, { filename: re }] }); }
  if (q.agent) f.agentName = q.agent;
  if (q.status) f.status = q.status as RecordingDoc['status'];
  if (q.sentiment) f.sentiment = q.sentiment as 'positive';
  if (q.direction) f.direction = q.direction as 'in';
  if (q.language) f.language = q.language;
  if (q.from || q.to) f.callDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  const filter = and.length ? { $and: [f, ...and] } : f;
  const [items, total] = await Promise.all([
    Recording.find(filter).sort({ [q.sort]: q.order === 'asc' ? 1 : -1, _id: -1 }).skip((q.page - 1) * q.pageSize).limit(q.pageSize).select('-storageKey -deletedAt').lean(),
    Recording.countDocuments(filter),
  ]);
  if (env().ENABLE_INLINE_WORKER) {
    for (const it of items.filter((r) => r.status === 'pending' || r.status === 'processing').slice(0, 3)) {
      void ensureProcessing(String(it._id)).catch(() => undefined);
    }
  }
  return { items, total, page: q.page, pageSize: q.pageSize };
}

export async function getDetail(id: string, a: AuthCtx) {
  const rec = await getAccessible(id, a);
  if (env().ENABLE_INLINE_WORKER && (rec.status === 'pending' || rec.status === 'processing')) {
    void ensureProcessing(String(rec._id)).catch(() => undefined);
  }
  const [transcript, translations, summary, analysis] = await Promise.all([
    Transcript.findOne({ recordingId: rec._id }).lean(), Translation.find({ recordingId: rec._id }).lean(),
    Summary.findOne({ recordingId: rec._id }).lean(), AIAnalysis.findOne({ recordingId: rec._id }).lean(),
  ]);
  const { storageKey: _k, ...safe } = rec.toObject();
  return { recording: safe, transcript, translations, summary, analysis };
}

export async function deleteRecording(id: string, a: AuthCtx) {
  if (!hasPrivilege(a, 'delete_calls')) throw forbidden('Missing privilege: delete_calls');
  const rec = await getAccessible(id, a);
  if (rec.storageKey) await storage().delete(rec.storageKey).catch((e) => logger.warn({ err: (e as Error).message }, 'storage delete failed'));
  await Promise.all([
    Transcript.deleteMany({ recordingId: rec._id }), Translation.deleteMany({ recordingId: rec._id }), Summary.deleteMany({ recordingId: rec._id }),
    AIAnalysis.deleteMany({ recordingId: rec._id }), ProcessingJob.deleteMany({ recordingId: rec._id }),
  ]);
  await Recording.deleteOne({ _id: rec._id });
}

export async function audioUrl(id: string, a: AuthCtx) {
  const rec = await getAccessible(id, a);
  if (rec.audioDeletedAt) {
    return {
      url: null,
      audioDeleted: true,
      audioDeletedAt: rec.audioDeletedAt,
      message: 'Audio file was removed per retention policy; transcript and AI summary remain available.',
    };
  }
  if (!rec.storageKey) throw notFound('This call has no audio');
  return { url: await storage().createDownloadUrl(rec.storageKey, rec.filename, rec.mimeType ?? undefined), expiresInSec: env().SIGNED_URL_TTL_SEC };
}

export async function translateOnDemand(id: string, a: AuthCtx, target: string, regenerate = false) {
  const rec = await getAccessible(id, a);
  const t = await Transcript.findOne({ recordingId: rec._id });
  if (!t) throw conflict('Transcript is not ready yet');
  const existing = await Translation.findOne({ recordingId: rec._id, targetLanguage: target }).lean();
  if (existing && !regenerate) return existing; // no repeated AI cost
  const r = await translateSegments(t.segments.map((s) => ({ start: s.start ?? undefined, end: s.end ?? undefined, speakerId: s.speakerId ?? undefined, text: s.text })), t.originalLanguage ?? '', target);
  return Translation.findOneAndUpdate({ recordingId: rec._id, targetLanguage: target }, { organizationId: a.orgId, sourceLanguage: t.originalLanguage, translatedText: r.translatedText, translatedSegments: r.translatedSegments, model: r.model }, { upsert: true, new: true }).lean();
}

