import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { AIAnalysis, Device, DeviceLicence, Recording, Transcript, activeDeviceFilter, unusedLicenceFilter } from '../models/index.js';
import * as rs from '../services/recordingService.js';
import { reprocess as reprocessJob } from '../queue/queue.js';
import { GridFsStorage } from '../services/storage/gridfs.js';
import { LocalStorage } from '../services/storage/local.js';
import { storage } from '../services/storage/index.js';
import { verifyLocal } from '../services/storage/signing.js';
import { audit } from '../services/auditService.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { detectAudioKind, MIME_BY_KIND } from '../utils/audio.js';
import { badRequest, conflict, forbidden, notFound, tooLarge } from '../utils/errors.js';
import { hasPrivilege } from '../middleware/auth.js';
import { hmac, licenceCode, randomToken } from '../utils/crypto.js';
import { env } from '../config/env.js';


const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });
const id = (req: Request) => String(req.params.id);

export const uploadUrl = asyncHandler(async (req, res) => ok(res, await rs.createUpload(req.auth!, req.body, 'upload'), 201));
export const completeUpload = asyncHandler(async (req, res) => ok(res, await rs.completeUpload(req.auth!, req.body.recordingId)));
export const list = asyncHandler(async (req, res) => ok(res, await rs.listRecordings(req.auth!, req.query as never)));
export const detail = asyncHandler(async (req, res) => ok(res, await rs.getDetail(id(req), req.auth!)));
export const remove = asyncHandler(async (req, res) => { await rs.deleteRecording(id(req), req.auth!); await audit(req, 'recording.delete', { type: 'recording', id: id(req) }); ok(res, { deleted: true }); });
export const audioUrl = asyncHandler(async (req, res) => { await audit(req, 'recording.audio_url', { type: 'recording', id: id(req) }); ok(res, await rs.audioUrl(id(req), req.auth!)); });
export const reprocess = asyncHandler(async (req, res) => {
  const rec = await rs.getAccessible(id(req), req.auth!);
  if (rec.status === 'processing') throw conflict('This recording is already being processed');
  const full = req.query.full === 'true';
  if (full && !rec.storageKey) {
    throw conflict('Cannot re-transcribe: audio file was removed per retention policy. Standard reprocess will reuse the saved transcript.');
  }
  ok(res, await reprocessJob(String(rec._id), req.auth!.orgId, req.auth!.userId, { full }), 202);
});
export const translate = asyncHandler(async (req, res) => ok(res, await rs.translateOnDemand(id(req), req.auth!, req.body.targetLanguage, req.body.regenerate)));

const part = (model: 'transcript' | 'summary' | 'insights' | 'translation') => asyncHandler(async (req, res) => {
  const rec = await rs.getAccessible(id(req), req.auth!);
  const d = await rs.getDetail(String(rec._id), req.auth!);
  const map = { transcript: d.transcript, summary: d.summary, insights: d.analysis, translation: d.translations };
  ok(res, map[model] ?? null);
});
export const transcript = part('transcript'); export const summary = part('summary');
export const insights = part('insights'); export const translations = part('translation');

export const editTranscript = asyncHandler(async (req, res) => {
  const rec = await rs.getAccessible(id(req), req.auth!);
  const t = await Transcript.findOne({ recordingId: rec._id });
  if (!t) throw notFound('Transcript not ready');
  if (req.body.segments) t.set('segments', req.body.segments);
  if (req.body.speakers) for (const s of req.body.speakers as { id: string; label: string }[]) { const sp = t.speakers.find((x) => x.id === s.id); if (sp) sp.label = s.label; }
  t.fullText = t.segments.map((s) => `${t.speakers.find((x) => x.id === s.speakerId)?.label ?? s.speakerId}: ${s.text}`).join('\n');
  await t.save(); ok(res, t);
});

/** Admin review of AI scores: overrides are stored beside, never over, the AI output. */
export const reviewScores = asyncHandler(async (req, res) => {
  if (req.auth!.role !== 'admin') throw forbidden('Administrator access required');
  const rec = await rs.getAccessible(id(req), req.auth!);
  const a = await AIAnalysis.findOne({ recordingId: rec._id }); if (!a) throw notFound('No analysis yet');
  a.set('adminOverrides', req.body); a.reviewedBy = req.auth!.userId as never; a.reviewedAt = new Date(); await a.save();
  await Recording.updateOne({ _id: rec._id }, { scores: { ...(rec.scores ?? {}), ...req.body } });
  await audit(req, 'analysis.score_override', { type: 'recording', id: id(req) }); ok(res, a);
});

export const history = asyncHandler(async (req, res) => {
  const rec = await rs.getAccessible(id(req), req.auth!);
  if (!rec.phoneNumber) return ok(res, []);
  const items = await Recording.find({ ...rs.recordingScope(req.auth!), phoneNumber: rec.phoneNumber }).sort({ callDate: -1 }).limit(25).select('callDate duration direction sentiment status agentName').lean();
  ok(res, items);
});

// ---------- local / GridFS signed-URL storage ----------
export const localPut = asyncHandler(async (req, res) => {
  const claims = verifyLocal(String(req.params.token), 'put'); if (!claims) throw forbidden('Upload link is invalid or expired');
  const st = storage();
  if (!(st instanceof LocalStorage) && !(st instanceof GridFsStorage)) throw notFound();
  const declared = Number(req.header('content-length') ?? 0);
  if (!declared || (claims.size && declared !== claims.size) || declared > env().MAX_UPLOAD_MB * 1048576) throw tooLarge('Upload size does not match what was requested');
  const src: Readable = Buffer.isBuffer(req.body) ? Readable.from(req.body) : req;
  if (st instanceof GridFsStorage) {
    await st.writeFromReadable(claims.key, src, declared);
    res.status(200).json({ success: true });
    return;
  }
  await st.ensureDir(claims.key);
  const dest = st.pathFor(claims.key);
  let received = 0;
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(dest, { mode: 0o600 });
    src.on('data', (c: Buffer) => { received += c.length; if (received > declared) { src.destroy(); out.destroy(); reject(tooLarge('Upload larger than declared')); } });
    src.pipe(out); out.on('finish', resolve); out.on('error', reject); src.on('error', reject);
  }).catch(async (e) => { await rm(dest, { force: true }); throw e; });
  res.status(200).json({ success: true });
});
export const localGet = asyncHandler(async (req, res) => {
  const claims = verifyLocal(String(req.params.token), 'get'); if (!claims) throw forbidden('Link is invalid or expired');
  const st = storage();
  if (!(st instanceof LocalStorage) && !(st instanceof GridFsStorage)) throw notFound();
  const meta = await st.head(claims.key); if (!meta) throw notFound();
  const head = await st.readHead(claims.key, 65536).catch(() => null); if (!head) throw notFound();
  const kind = await detectAudioKind(head);
  res.setHeader('Content-Type', kind ? MIME_BY_KIND[kind] : 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${(claims.name ?? 'recording').replace(/["\\\r\n]/g, '_')}"`);
  if (st instanceof GridFsStorage) {
    const rawRange = typeof req.headers.range === 'string' ? req.headers.range : '';
    const m = /^bytes=(\d*)-(\d*)$/.exec(rawRange.trim());
    if (m && meta.size > 0) {
      const start = m[1] ? Number(m[1]) : Math.max(0, meta.size - Number(m[2] || 0));
      const end = m[2] && m[1] ? Math.min(meta.size - 1, Number(m[2])) : meta.size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < meta.size) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${meta.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        const stream = await st.openDownloadStream(claims.key, { start, end: end + 1 });
        await pipeline(stream, res);
        return;
      }
      res.status(416).setHeader('Content-Range', `bytes */${meta.size}`).end();
      return;
    }
    res.setHeader('Content-Length', String(meta.size));
    const stream = await st.openDownloadStream(claims.key);
    await pipeline(stream, res);
    return;
  }
  res.setHeader('Content-Length', String(meta.size));
  res.sendFile(st.pathFor(claims.key), { dotfiles: 'allow' });
});

// ---------- Android devices ----------
async function assertDeviceSlotAvailable(orgId: string, includeUnusedLicences = false) {
  const maxDevices = env().MAX_DEVICES;
  if (maxDevices <= 0) return;
  const activeDevices = await Device.countDocuments(activeDeviceFilter(orgId));
  const unusedLicences = includeUnusedLicences
    ? await DeviceLicence.countDocuments(unusedLicenceFilter(orgId))
    : 0;
  if (activeDevices + unusedLicences >= maxDevices) {
    throw forbidden(`Device limit (${maxDevices}) reached. Disconnect an existing device or contact your administrator/provider to add more.`);
  }
}
export const registerDevice = asyncHandler(async (req, res) => {
  const a = req.auth!; const b = req.body;
  await assertDeviceSlotAvailable(a.orgId, false);
  let licenceId: import('mongoose').Types.ObjectId | undefined;
  if (b.licenceCode) {
    const lic = await DeviceLicence.findOne({ code: String(b.licenceCode).toUpperCase(), organizationId: a.orgId });
    if (!lic || lic.deviceId || (lic.userId && String(lic.userId) !== a.userId)) throw badRequest('Licence code is invalid or already used');
    licenceId = lic._id;
  }
  const token = randomToken(48);
  const dev = await Device.create({ userId: a.userId, organizationId: a.orgId, deviceName: b.deviceName, manufacturer: b.manufacturer, androidVersion: b.androidVersion, deviceTokenHash: hmac(env().ANDROID_SYNC_SECRET, token), licenceId });
  if (licenceId) await DeviceLicence.updateOne({ _id: licenceId }, { deviceId: dev._id, userId: a.userId });
  await audit(req, 'device.register', { type: 'device', id: String(dev._id) });
  ok(res, { deviceId: String(dev._id), deviceToken: token, note: 'Store this token securely. It is shown only once.' }, 201); // token is never stored in plaintext server-side
});
export const listDevices = asyncHandler(async (req, res) => {
  const a = req.auth!; const f = a.role === 'admin' ? { organizationId: a.orgId } : { organizationId: a.orgId, userId: a.userId };
  ok(res, await Device.find(f).select('-deviceTokenHash').sort({ createdAt: -1 }).lean());
});
export const revokeDevice = asyncHandler(async (req, res) => {
  const a = req.auth!; const f = a.role === 'admin' ? { _id: id(req), organizationId: a.orgId } : { _id: id(req), organizationId: a.orgId, userId: a.userId };
  const d = await Device.findOneAndUpdate(f, { revokedAt: new Date(), syncEnabled: false }); if (!d) throw notFound('Device not found');
  await audit(req, 'device.revoke', { type: 'device', id: id(req) }); ok(res, { revoked: true });
});
export const syncInit = asyncHandler(async (req, res) => ok(res, await rs.createUpload(req.auth!, req.body, 'android', req.device!.id), 201));
export const syncComplete = asyncHandler(async (req, res) => {
  const r = await rs.completeUpload(req.auth!, req.body.recordingId, req.device!.id);
  await Device.updateOne({ _id: req.device!.id }, { lastSyncAt: new Date() }); ok(res, r);
});
export const syncHistory = asyncHandler(async (req, res) =>
  ok(res, await Recording.find({ deviceId: req.device!.id, organizationId: req.auth!.orgId }).sort({ createdAt: -1 }).limit(100).select('filename status error fileSize createdAt checksum').lean()));
export const deviceAuthCheck = asyncHandler(async (req, res) => ok(res, { deviceId: req.device!.id, orgId: req.device!.orgId, canDelete: hasPrivilege(req.auth!, 'delete_calls') }));

export const createLicence = asyncHandler(async (req, res) => {
  await assertDeviceSlotAvailable(req.auth!.orgId, true);
  const lic = await DeviceLicence.create({ organizationId: req.auth!.orgId, code: licenceCode('DEV') }); ok(res, lic, 201);
});
export const listLicences = asyncHandler(async (req, res) => ok(res, await DeviceLicence.find({ organizationId: req.auth!.orgId }).sort({ createdAt: -1 }).lean()));
