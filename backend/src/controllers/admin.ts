import type { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { GoogleGenAI } from '@google/genai';
import { AIAnalysis, ApiKey, Device, DeviceLicence, Integration, Organization, ProcessingJob, Recording, Session, Summary, Template, Transcript, Translation, User, UserGroup, WorkerHeartbeat, activeDeviceFilter, unusedLicenceFilter } from '../models/index.js';
import { audit } from '../services/auditService.js';
import { hashPassword, revokeAllSessions } from '../services/authService.js';
import { createResetToken } from '../services/authService.js';
import { enqueueRecording, processDueRetries } from '../queue/queue.js';
import { aiProvider, isMockAi } from '../services/ai/index.js';
import { buildThinkingConfig } from '../services/ai/geminiClient.js';
import { classifyError } from '../services/ai/retry.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../utils/errors.js';
import { PRIVILEGES } from '../utils/privileges.js';
import { randomToken, safeEqual, sha256 } from '../utils/crypto.js';
import { env } from '../config/env.js';

const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });
const org = (req: Request) => req.auth!.orgId;
const pid = (req: Request) => String(req.params.id);

// ---------- Templates ----------
const SAMPLES = [
  { name: 'Sales', description: 'Enhancement layer for outbound/inbound sales calls: pitch, objection handling, closing.', instructions: '# Sales call focus\n- Did the agent identify the customer need before pitching?\n- How were objections handled?\n- Was there a clear next step or commitment?\n- Note pricing, competitors and buying signals.' },
  { name: 'Accounts Receivable', description: 'Enhancement layer for payment collection and follow-up calls.', instructions: '# Collections call focus\n- Was a payment date or amount committed?\n- Was the tone firm but respectful?\n- Capture disputes, promised dates and follow-up actions.' },
];
export const templates = {
  list: asyncHandler(async (req, res) => ok(res, await Template.find({ organizationId: org(req) }).sort({ createdAt: 1 }).lean())),
  create: asyncHandler(async (req, res) => {
    if (req.body.isDefault) await Template.updateMany({ organizationId: org(req) }, { isDefault: false });
    const t = await Template.create({ ...req.body, organizationId: org(req) }); await audit(req, 'template.create', { type: 'template', id: String(t._id) }); ok(res, t, 201);
  }),
  update: asyncHandler(async (req, res) => {
    if (req.body.isDefault) await Template.updateMany({ organizationId: org(req) }, { isDefault: false });
    const t = await Template.findOneAndUpdate({ _id: pid(req), organizationId: org(req) }, req.body, { new: true }); if (!t) throw notFound(); ok(res, t);
  }),
  remove: asyncHandler(async (req, res) => {
    const t = await Template.findOneAndDelete({ _id: pid(req), organizationId: org(req) }); if (!t) throw notFound();
    await UserGroup.updateMany({ organizationId: org(req), templateId: t._id }, { $unset: { templateId: 1 } }); ok(res, { deleted: true });
  }),
  loadSamples: asyncHandler(async (req, res) => {
    const have = new Set((await Template.find({ organizationId: org(req) }).select('name').lean()).map((t) => t.name));
    const made = await Template.insertMany(SAMPLES.filter((s) => !have.has(s.name)).map((s) => ({ ...s, organizationId: org(req) }))); ok(res, made, 201);
  }),
};

// ---------- User groups ----------
export const groups = {
  list: asyncHandler(async (req, res) => {
    const gs = await UserGroup.find({ organizationId: org(req) }).populate('templateId', 'name').lean();
    const counts = await User.aggregate([{ $match: { organizationId: gs[0]?.organizationId ?? org(req), groupId: { $exists: true } } }, { $group: { _id: '$groupId', n: { $sum: 1 } } }]);
    const m = new Map(counts.map((c) => [String(c._id), c.n]));
    ok(res, gs.map((g) => ({ ...g, members: m.get(String(g._id)) ?? 0 })));
  }),
  create: asyncHandler(async (req, res) => {
    if (req.body.templateId && !(await Template.exists({ _id: req.body.templateId, organizationId: org(req) }))) throw badRequest('Unknown template');
    ok(res, await UserGroup.create({ ...req.body, organizationId: org(req) }), 201);
  }),
  update: asyncHandler(async (req, res) => {
    if (req.body.templateId && !(await Template.exists({ _id: req.body.templateId, organizationId: org(req) }))) throw badRequest('Unknown template');
    const g = await UserGroup.findOneAndUpdate({ _id: pid(req), organizationId: org(req) }, req.body, { new: true }); if (!g) throw notFound(); ok(res, g);
  }),
  remove: asyncHandler(async (req, res) => {
    const g = await UserGroup.findOneAndDelete({ _id: pid(req), organizationId: org(req) }); if (!g) throw notFound();
    await User.updateMany({ organizationId: org(req), groupId: g._id }, { $unset: { groupId: 1 } }); ok(res, { deleted: true });
  }),
};

// ---------- Users & privileges ----------
interface PublicUserInput {
  _id: unknown; name: string; email: string; phone?: string | null; role: string; status: string;
  privileges: string[]; agentName?: string | null; groupId?: unknown;
  mustChangePassword?: boolean; lastLoginAt?: Date | null; lockUntil?: Date | null;
  failedLogins?: number; createdAt?: Date;
}
const publicUser = (u: PublicUserInput) => ({
  id: String(u._id), name: u.name, email: u.email, phone: u.phone ?? undefined,
  role: u.role, status: u.status, privileges: u.privileges, agentName: u.agentName,
  groupId: u.groupId ? String(u.groupId) : null,
  mustChangePassword: Boolean(u.mustChangePassword),
  lastLoginAt: u.lastLoginAt ?? null,
  isLocked: Boolean(u.lockUntil && u.lockUntil > new Date()),
  failedLogins: u.failedLogins ?? 0,
  createdAt: u.createdAt ?? null,
});
async function assertNotLastAdmin(orgId: string, userId: string) {
  const admins = await User.countDocuments({ organizationId: orgId, role: 'admin', status: 'active', _id: { $ne: userId } });
  if (admins === 0) throw conflict('At least one active administrator is required');
}
async function assertSeatAvailable(orgId: string) {
  const maxUsers = env().MAX_USERS;
  if (maxUsers <= 0) return;
  const used = await User.countDocuments({ organizationId: orgId, status: { $ne: 'disabled' } });
  if (used >= maxUsers) {
    throw forbidden(`User seat limit (${maxUsers}) reached. Disable an existing user or contact your administrator/provider to increase capacity.`);
  }
}
export const users = {
  list: asyncHandler(async (req, res) => ok(res, (await User.find({ organizationId: org(req) }).sort({ createdAt: 1 }).lean()).map(publicUser))),
  get: asyncHandler(async (req, res) => { const u = await User.findOne({ _id: pid(req), organizationId: org(req) }).lean(); if (!u) throw notFound(); ok(res, publicUser(u)); }),
  create: asyncHandler(async (req, res) => {
    const b = req.body;
    await assertSeatAvailable(org(req));
    if (await User.exists({ email: b.email })) throw conflict('A user with this email already exists');
    if (b.groupId && !(await UserGroup.exists({ _id: b.groupId, organizationId: org(req) }))) throw badRequest('Unknown group');
    const u = await User.create({
      email: b.email, name: b.name || b.email.split('@')[0], role: b.role, organizationId: org(req),
      status: b.mode === 'password' ? 'active' : 'invited',
      passwordHash: b.mode === 'password' ? await hashPassword(b.password) : undefined,
      mustChangePassword: b.mode === 'password' ? (b.mustChangePassword ?? true) : false,
      agentName: b.agentName || b.name || undefined,
      groupId: b.groupId ?? undefined,
    });
    let inviteLink: string | undefined;
    if (b.mode === 'invite') { const t = await createResetToken(b.email); inviteLink = `${env().FRONTEND_URL.split(',')[0]}/reset-password?token=${t}`; }
    await audit(req, 'user.create', { type: 'user', id: String(u._id) }, { role: b.role, mode: b.mode });
    ok(res, { user: publicUser(u), inviteLink, note: inviteLink ? 'Email delivery is not configured. Send this one-time link to the user yourself.' : undefined }, 201);
  }),
  update: asyncHandler(async (req, res) => {
    const u = await User.findOne({ _id: pid(req), organizationId: org(req) }); if (!u) throw notFound();
    const b = req.body;
    if (String(u._id) === req.auth!.userId && (b.role === 'member' || b.status === 'disabled')) throw forbidden('You cannot demote or disable yourself');
    if (u.role === 'admin' && (b.role === 'member' || b.status === 'disabled')) await assertNotLastAdmin(org(req), pid(req));
    if (u.status === 'disabled' && b.status && b.status !== 'disabled') await assertSeatAvailable(org(req));
    if (b.groupId && !(await UserGroup.exists({ _id: b.groupId, organizationId: org(req) }))) throw badRequest('Unknown group');
    Object.assign(u, { ...b, groupId: b.groupId === null ? undefined : b.groupId ?? u.groupId });
    await u.save();
    if (b.status === 'disabled' || b.role) await revokeAllSessions(pid(req));
    await audit(req, 'user.update', { type: 'user', id: pid(req) }, Object.keys(b).reduce((o, k) => ({ ...o, [k]: k === 'name' ? undefined : (b as Record<string, unknown>)[k] }), {}));
    ok(res, publicUser(u));
  }),
  setTemporaryPassword: asyncHandler(async (req, res) => {
    const u = await User.findOne({ _id: pid(req), organizationId: org(req) }); if (!u) throw notFound();
    if (u.status === 'disabled') await assertSeatAvailable(org(req));
    u.passwordHash = await hashPassword(req.body.password);
    u.status = 'active';
    u.mustChangePassword = req.body.mustChangePassword ?? true;
    u.failedLogins = 0; u.lockUntil = undefined;
    u.resetTokenHash = undefined; u.resetExpiresAt = undefined;
    await u.save();
    await revokeAllSessions(pid(req));
    await audit(req, 'user.temp_password', { type: 'user', id: pid(req) }, { mustChangePassword: u.mustChangePassword });
    ok(res, publicUser(u));
  }),
  setPrivileges: asyncHandler(async (req, res) => {
    const u = await User.findOneAndUpdate({ _id: pid(req), organizationId: org(req) }, { privileges: req.body.privileges }, { new: true }); if (!u) throw notFound();
    await audit(req, 'user.privileges', { type: 'user', id: pid(req) }, { privileges: req.body.privileges }); ok(res, publicUser(u));
  }),
  sendReset: asyncHandler(async (req, res) => {
    const u = await User.findOne({ _id: pid(req), organizationId: org(req) }).lean(); if (!u) throw notFound();
    const t = await createResetToken(u.email);
    ok(res, { resetLink: `${env().FRONTEND_URL.split(',')[0]}/reset-password?token=${t}`, note: 'Email delivery is not configured. Send this one-time link yourself.' });
  }),
  remove: asyncHandler(async (req, res) => {
    if (pid(req) === req.auth!.userId) throw forbidden('You cannot delete yourself');
    const u = await User.findOne({ _id: pid(req), organizationId: org(req) }); if (!u) throw notFound();
    if (u.role === 'admin') await assertNotLastAdmin(org(req), pid(req));
    await Promise.all([User.deleteOne({ _id: u._id }), Session.deleteMany({ userId: u._id })]); await audit(req, 'user.delete', { type: 'user', id: pid(req) }); ok(res, { deleted: true });
  }),
};
export const adminDashboard = asyncHandler(async (req, res) => {
  const orgId = new Types.ObjectId(org(req));
  const now = new Date();
  const [userDocs, groupDocs] = await Promise.all([
    User.find({ organizationId: orgId }).sort({ createdAt: -1 }).lean(),
    UserGroup.find({ organizationId: orgId }).select('name').lean(),
  ]);
  const userIds = userDocs.map((u) => u._id);
  const [recAgg, sessAgg, devAgg] = await Promise.all([
    Recording.aggregate<{ _id: Types.ObjectId; recordings: number; completed: number; failed: number; durationSeconds: number; lastUploadAt: Date | null }>([
      { $match: { organizationId: orgId, deletedAt: { $exists: false } } },
      { $group: {
        _id: '$userId',
        recordings: { $sum: 1 },
        completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        durationSeconds: { $sum: { $ifNull: ['$duration', 0] } },
        lastUploadAt: { $max: '$createdAt' },
      } },
    ]),
    userIds.length
      ? Session.aggregate<{ _id: Types.ObjectId; sessions: number }>([
          { $match: { userId: { $in: userIds }, revokedAt: null, expiresAt: { $gt: now } } },
          { $group: { _id: '$userId', sessions: { $sum: 1 } } },
        ])
      : Promise.resolve([]),
    Device.aggregate<{ _id: Types.ObjectId; devices: number }>([
      { $match: activeDeviceFilter(orgId) },
      { $group: { _id: '$userId', devices: { $sum: 1 } } },
    ]),
  ]);
  const groupNames = new Map(groupDocs.map((g) => [String(g._id), g.name]));
  const recs = new Map(recAgg.map((r) => [String(r._id), r]));
  const sessions = new Map(sessAgg.map((s) => [String(s._id), s.sessions]));
  const devices = new Map(devAgg.map((d) => [String(d._id), d.devices]));

  const rows = userDocs.map((u) => {
    const id = String(u._id);
    const r = recs.get(id);
    return {
      ...publicUser(u),
      groupName: u.groupId ? (groupNames.get(String(u.groupId)) ?? null) : null,
      recordingsCount: r?.recordings ?? 0,
      completedCount: r?.completed ?? 0,
      failedCount: r?.failed ?? 0,
      totalDurationSeconds: r?.durationSeconds ?? 0,
      lastUploadAt: r?.lastUploadAt ?? null,
      activeSessions: sessions.get(id) ?? 0,
      devicesCount: devices.get(id) ?? 0,
    };
  });
  const maxUsers = env().MAX_USERS > 0 ? env().MAX_USERS : null;
  const maxDevices = env().MAX_DEVICES > 0 ? env().MAX_DEVICES : null;
  const activeUsers = rows.filter((u) => u.status === 'active').length;
  const invitedUsers = rows.filter((u) => u.status === 'invited').length;
  const activeDevices = rows.reduce((s, u) => s + u.devicesCount, 0);
  const summary = {
    totalUsers: rows.length,
    activeUsers,
    invitedUsers,
    disabledUsers: rows.filter((u) => u.status === 'disabled').length,
    usedSeats: activeUsers + invitedUsers,
    maxUsers,
    activeDevices,
    maxDevices,
    lockedUsers: rows.filter((u) => u.isLocked).length,
    adminCount: rows.filter((u) => u.role === 'admin').length,
    mustChangePasswordCount: rows.filter((u) => u.mustChangePassword).length,
    totalRecordings: rows.reduce((s, u) => s + u.recordingsCount, 0),
    totalDurationSeconds: rows.reduce((s, u) => s + u.totalDurationSeconds, 0),
  };
  ok(res, { summary, users: rows });
});
export const privileges = asyncHandler(async (req, res) =>
  ok(res, { catalog: PRIVILEGES, users: (await User.find({ organizationId: org(req) }).lean()).map(publicUser) }));

// ---------- Integrations (+ public ingestion endpoint) & API keys ----------
const mask = (last4?: string | null) => `••••••${last4 ?? ''}`;
export const integrations = {
  list: asyncHandler(async (req, res) => {
    const o = await Organization.findById(org(req)).lean();
    const items = (await Integration.find({ organizationId: org(req) }).sort({ createdAt: -1 }).lean()).map((i) => ({ id: String(i._id), name: i.name, clientId: i.clientId, description: i.description, header: `${i.headerName}: ${mask(i.keyLast4)}`, mapping: i.mapping, status: i.status, createdAt: (i as unknown as { createdAt: Date }).createdAt }));
    ok(res, { endpoint: `${env().BACKEND_URL}/api/integration/${o?.slug}/call`, items });
  }),
  create: asyncHandler(async (req, res) => {
    const clientId = req.body.clientId ?? req.body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    if (await Integration.exists({ organizationId: org(req), clientId })) throw conflict('Client ID must be unique');
    const key = `ik_${randomToken(32)}`;
    const i = await Integration.create({ organizationId: org(req), name: req.body.name, description: req.body.description, clientId, keyHash: sha256(key), keyLast4: key.slice(-4) });
    await audit(req, 'integration.create', { type: 'integration', id: String(i._id) });
    ok(res, { id: String(i._id), clientId, headerName: i.headerName, apiKey: key, note: 'Copy this key now. It will not be shown again.' }, 201);
  }),
  revoke: asyncHandler(async (req, res) => {
    const i = await Integration.findOneAndUpdate({ _id: pid(req), organizationId: org(req) }, { status: 'revoked' }); if (!i) throw notFound();
    await audit(req, 'integration.revoke', { type: 'integration', id: pid(req) }); ok(res, { revoked: true });
  }),
  /** Public endpoint authenticated only by the per-integration key. Accepts call metadata and an optional transcript text (no audio). */
  ingest: asyncHandler(async (req, res) => {
    const o = await Organization.findOne({ slug: String(req.params.orgSlug).toLowerCase() }).lean();
    const key = String(req.header('x-api-key') ?? req.header('dona-api-key') ?? '');
    const found = o && key ? await Integration.findOne({ organizationId: o._id, keyHash: sha256(key), status: 'active' }).lean() : null;
    if (!o || !found || !safeEqual(found.keyHash, sha256(key))) throw unauthorized('Invalid integration credentials');
    const b = req.body; const owner = await User.findOne({ organizationId: o._id, role: 'admin', status: 'active' }).lean(); if (!owner) throw notFound();
    const rec = await Recording.create({ organizationId: o._id, userId: owner._id, source: 'integration', filename: `integration-${found.clientId}`, status: 'uploaded', agentName: b.agent, contactName: b.contact, phoneNumber: b.phone, direction: b.direction ?? 'in', duration: b.duration, callDate: b.date ?? new Date(), consentConfirmed: true });
    if (b.transcript) await Transcript.create({ recordingId: rec._id, organizationId: o._id, originalLanguage: undefined, fullText: b.transcript, segments: [{ speakerId: 'S1', text: b.transcript.slice(0, 5000) }], speakers: [{ id: 'S1', label: 'Speaker 1', role: 'unknown' }] });
    if (b.transcript) await enqueueRecording(String(rec._id), String(o._id), String(owner._id));
    ok(res, { recordingId: String(rec._id), queued: Boolean(b.transcript), note: b.transcript ? undefined : 'No transcript supplied, so nothing was queued (audio via this endpoint is not supported).' }, 201);
  }),
};
export const apiKeys = {
  list: asyncHandler(async (req, res) => ok(res, (await ApiKey.find({ organizationId: org(req), userId: req.auth!.userId }).sort({ createdAt: -1 }).lean()).map((k) => ({ id: String(k._id), name: k.name, key: `${k.prefix}…`, status: k.status })))),
  create: asyncHandler(async (req, res) => {
    const key = `uk_${randomToken(32)}`;
    const k = await ApiKey.create({ organizationId: org(req), userId: req.auth!.userId, name: req.body.name, keyHash: sha256(key), prefix: key.slice(0, 8) });
    await audit(req, 'apikey.create', { type: 'apikey', id: String(k._id) }); ok(res, { id: String(k._id), apiKey: key, note: 'Copy this key now. It will not be shown again.' }, 201);
  }),
  revoke: asyncHandler(async (req, res) => { const k = await ApiKey.findOneAndUpdate({ _id: pid(req), organizationId: org(req), userId: req.auth!.userId }, { status: 'revoked' }); if (!k) throw notFound(); ok(res, { revoked: true }); }),
};

// ---------- Settings, organization, billing, queue ----------
export const settings = {
  get: asyncHandler(async (req, res) => {
    const o = await Organization.findById(org(req)).lean();
    ok(res, {
      ...o?.settings,
      minAiDurationSec: o?.settings?.minAiDurationSec ?? env().MIN_AI_DURATION_SEC,
      ai: { provider: aiProvider().name, mock: isMockAi(), model: isMockAi() ? 'mock' : env().GEMINI_MODEL },
      storage: env().STORAGE_PROVIDER,
      limits: { maxUploadMb: env().MAX_UPLOAD_MB, maxDurationMin: env().MAX_DURATION_MIN },
    });
  }),
  update: asyncHandler(async (req, res) => {
    const b = req.body; const set: Record<string, unknown> = {}; const unset: Record<string, string> = {};
    for (const k of ['demoMode', 'defaultTranslationLanguage', 'retentionDays', 'minAiDurationSec', 'notifyOnFailure']) if (b[k] !== undefined) set[`settings.${k}`] = b[k];
    if (b.aiTokenBudget === null) unset['settings.aiTokenBudget'] = '';
    else if (b.aiTokenBudget !== undefined) set['settings.aiTokenBudget'] = b.aiTokenBudget;
    if (b.queue) set['settings.queue'] = b.queue;
    const upd: Record<string, unknown> = {};
    if (Object.keys(set).length) upd.$set = set;
    if (Object.keys(unset).length) upd.$unset = unset;
    if (Object.keys(upd).length) await Organization.updateOne({ _id: org(req) }, upd);
    await audit(req, 'settings.update', undefined, Object.keys(b).reduce((o, k) => ({ ...o, [k]: true }), {}));
    ok(res, (await Organization.findById(org(req)).lean())?.settings);
  }),
};
export const orgProfile = {
  get: asyncHandler(async (req, res) => { const o = await Organization.findById(org(req)).lean(); ok(res, { name: o?.name, ...o?.profile }); }),
  update: asyncHandler(async (req, res) => {
    const { name, ...rest } = req.body; const set: Record<string, unknown> = {};
    if (name) set.name = name; for (const [k, v] of Object.entries(rest)) set[`profile.${k}`] = v;
    await Organization.updateOne({ _id: org(req) }, { $set: set }); const o = await Organization.findById(org(req)).lean(); ok(res, { name: o?.name, ...o?.profile });
  }),
};
export const billing = asyncHandler(async (req, res) => {
  const e = env();
  const [o, usedSeats, activeDevices, unusedLicences] = await Promise.all([
    Organization.findById(org(req)).lean(),
    User.countDocuments({ organizationId: org(req), status: { $ne: 'disabled' } }),
    Device.countDocuments(activeDeviceFilter(org(req))),
    DeviceLicence.countDocuments(unusedLicenceFilter(org(req))),
  ]);
  const maxUsers = e.MAX_USERS > 0 ? e.MAX_USERS : null;
  const maxDevices = e.MAX_DEVICES > 0 ? e.MAX_DEVICES : null;
  ok(res, {
    organization: { name: o?.name, slug: o?.slug },
    plan: o?.subscriptionPlan,
    seats: maxUsers ?? o?.seats,
    usedSeats,
    maxUsers,
    activeDevices,
    unusedLicences,
    maxDevices,
    trialEndsAt: o?.trialEndsAt,
    plans: [{ id: 'trial', name: 'Free trial', priceLabel: 'Free' }, { id: 'team', name: 'Team', priceLabel: 'Not configured' }],
    paymentsEnabled: false,
    note: 'No payment processor is connected. Server-enforced seat/device caps are controlled by environment configuration only.',
  });
});
export const queue = {
  status: asyncHandler(async (req, res) => {
    const e = env();
    if (e.ENABLE_INLINE_WORKER) void processDueRetries().catch(() => undefined);
    const o = await Organization.findById(org(req)).lean();
    const driver =
      e.QUEUE_DRIVER === 'redis' && e.REDIS_URL
        ? 'redis-bullmq'
        : e.ENABLE_INLINE_WORKER
          ? 'inline'
          : 'mongo-fifo';
    const concurrency = driver === 'redis-bullmq' ? 2 : e.WORKER_CONCURRENCY;
    const heartbeatCutoff = new Date(Date.now() - 60_000);
    const [agg, items, hb] = await Promise.all([
      ProcessingJob.aggregate([{ $match: { organizationId: o?._id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      ProcessingJob.find({ organizationId: org(req) }).sort({ createdAt: -1 }).limit(50).select('recordingId status attempts error createdAt').lean(),
      driver === 'inline' ? Promise.resolve(true) : WorkerHeartbeat.exists({ lastSeenAt: { $gte: heartbeatCutoff } }).then(Boolean),
    ]);
    const c = Object.fromEntries(agg.map((x: { _id: string; n: number }) => [x._id, x.n]));
    ok(res, {
      counts: { pending: c.pending ?? 0, processing: c.processing ?? 0, failed: c.failed ?? 0, completed: c.completed ?? 0 },
      config: o?.settings?.queue,
      items: items.map((i) => ({ reference: String(i.recordingId), status: i.status, attempts: i.attempts, error: i.error, createdAt: (i as unknown as { createdAt: Date }).createdAt })),
      driver,
      concurrency,
      workerOnline: hb,
      redis: Boolean(e.REDIS_URL),
    });
  }),
  reprocessFailed: asyncHandler(async (req, res) => {
    const failed = await Recording.find({ organizationId: org(req), status: 'failed', deletedAt: { $exists: false } }).limit(100).select('_id userId').lean();
    for (const r of failed) await enqueueRecording(String(r._id), org(req), String(r.userId), { reprocess: true });
    await audit(req, 'queue.reprocess_failed', undefined, { count: failed.length }); ok(res, { requeued: failed.length });
  }),
};

const scrubSecrets = (s: string) => s.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]').replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]').slice(0, 400);
function aiHint(code: string): string | undefined {
  if (code === 'auth') return 'Check GEMINI_API_KEY in backend/.env and ensure the key is active in Google AI Studio.';
  if (code === 'model_unavailable') return 'Update GEMINI_MODEL in backend/.env (e.g. gemini-3.5-flash or gemini-3.5-flash-lite).';
  if (code === 'rate_limited') return 'Your Gemini quota or rate limit was reached. Wait briefly or check limits in Google AI Studio.';
  if (code === 'upstream' || code === 'timeout' || code === 'network') return 'Temporary Gemini service or network issue. Try testing again shortly.';
  return undefined;
}

const sumTokens = async (model: { aggregate: typeof Transcript.aggregate }, orgObjId: Types.ObjectId) => {
  const [r] = await model.aggregate<{ inTok: number; outTok: number }>([
    { $match: { organizationId: orgObjId, model: { $ne: 'mock' } } },
    { $group: { _id: null, inTok: { $sum: { $ifNull: ['$usage.inputTokens', 0] } }, outTok: { $sum: { $ifNull: ['$usage.outputTokens', 0] } } } },
  ]);
  return { input: r?.inTok ?? 0, output: r?.outTok ?? 0, total: (r?.inTok ?? 0) + (r?.outTok ?? 0) };
};

export async function getOrgTokenUsage(orgId: string) {
  const orgObjId = new Types.ObjectId(orgId);
  const [orgDoc, recAgg, transcribe, summarize, analysis, translation] = await Promise.all([
    Organization.findById(orgObjId).select('settings.aiTokenBudget').lean(),
    Recording.aggregate<{ calls: number; durationSeconds: number }>([
      { $match: { organizationId: orgObjId, status: 'completed', deletedAt: { $exists: false } } },
      { $group: { _id: null, calls: { $sum: 1 }, durationSeconds: { $sum: { $ifNull: ['$duration', 0] } } } },
    ]),
    sumTokens(Transcript, orgObjId),
    sumTokens(Summary, orgObjId),
    sumTokens(AIAnalysis, orgObjId),
    sumTokens(Translation, orgObjId),
  ]);
  const inputTokensUsed = transcribe.input + summarize.input + analysis.input + translation.input;
  const outputTokensUsed = transcribe.output + summarize.output + analysis.output + translation.output;
  const totalTokensUsed = inputTokensUsed + outputTokensUsed;
  const recordingsProcessed = recAgg[0]?.calls ?? 0;
  const totalAudioSeconds = recAgg[0]?.durationSeconds ?? 0;
  const totalAudioMinutes = totalAudioSeconds / 60;
  const avgTokensPerCall = recordingsProcessed > 0 ? Math.round(totalTokensUsed / recordingsProcessed) : 0;
  const avgInputPerMin = totalAudioMinutes > 0 && inputTokensUsed > 0 ? Math.round(inputTokensUsed / totalAudioMinutes) : null;
  const avgOutputPerMin = totalAudioMinutes > 0 && outputTokensUsed > 0 ? Math.round(outputTokensUsed / totalAudioMinutes) : null;
  const totalAvailableTokens = typeof orgDoc?.settings?.aiTokenBudget === 'number' ? orgDoc.settings.aiTokenBudget : null;
  const tokensLeft = totalAvailableTokens != null ? Math.max(0, totalAvailableTokens - totalTokensUsed) : null;
  const percentUsed = totalAvailableTokens && totalAvailableTokens > 0 ? Math.min(100, Math.round((totalTokensUsed / totalAvailableTokens) * 1000) / 10) : null;
  return {
    inputTokensUsed, outputTokensUsed, totalTokensUsed,
    recordingsProcessed, totalAudioSeconds, avgTokensPerCall,
    avgInputPerMin, avgOutputPerMin,
    totalAvailableTokens, tokensLeft, percentUsed,
    byStage: { transcribe, summarize, analysis, translation },
  };
}

export const aiUsage = asyncHandler(async (req, res) => ok(res, await getOrgTokenUsage(org(req))));

export const aiHealthCheck = asyncHandler(async (req, res) => {
  const t0 = Date.now();
  const e = env();
  const dbOk = mongoose.connection.readyState === 1;
  const keyConfigured = Boolean(e.GEMINI_API_KEY?.trim());
  const usage = await getOrgTokenUsage(org(req));
  const checks: Record<string, { ok: boolean; skipped?: boolean; latencyMs?: number; message: string }> = {
    database: { ok: dbOk, message: dbOk ? 'MongoDB connected' : 'MongoDB not connected' },
    storage: { ok: true, message: e.STORAGE_PROVIDER === 'local' ? 'Local dev storage active' : e.STORAGE_PROVIDER === 'gridfs' ? 'MongoDB GridFS storage active' : 'S3-compatible storage configured' },
    apiKey: { ok: keyConfigured, message: keyConfigured ? 'GEMINI_API_KEY is configured' : 'GEMINI_API_KEY is missing' },
    modelLookup: { ok: false, skipped: true, message: 'Skipped in mock mode' },
    generateContent: { ok: false, skipped: true, message: 'Skipped in mock mode' },
  };

  if (e.AI_MODE === 'mock') {
    return ok(res, {
      status: 'mock',
      checkedAt: new Date().toISOString(),
      totalLatencyMs: Date.now() - t0,
      config: { mode: e.AI_MODE, model: e.GEMINI_MODEL, keyConfigured, storageProvider: e.STORAGE_PROVIDER },
      checks,
      usage,
      error: null,
      hint: 'AI_MODE is set to mock (fake results). Set AI_MODE=gemini in backend/.env to test and run live Gemini calls.',
    });
  }

  let error: { code: string; statusCode?: number; message: string; detail?: string } | null = null;
  let hint: string | undefined;
  const ai = new GoogleGenAI({ apiKey: e.GEMINI_API_KEY!, httpOptions: { timeout: 20_000 } });

  const t1 = Date.now();
  try {
    const m = await ai.models.get({ model: e.GEMINI_MODEL });
    checks.modelLookup = { ok: true, latencyMs: Date.now() - t1, message: `Model found (${m.name ?? e.GEMINI_MODEL})` };
  } catch (err) {
    const c = classifyError(err);
    const raw = err as { status?: number; message?: string };
    checks.modelLookup = { ok: false, latencyMs: Date.now() - t1, message: c.message };
    error = { code: c.code, statusCode: raw?.status, message: c.message, detail: raw?.message ? scrubSecrets(raw.message) : undefined };
    hint = aiHint(c.code);
  }

  const t2 = Date.now();
  try {
    const thinking = buildThinkingConfig(e.GEMINI_MODEL, e.GEMINI_THINKING_BUDGET);
    const sendCheck = (withThinking: boolean) =>
      ai.models.generateContent({
        model: e.GEMINI_MODEL,
        contents: 'Reply with OK',
        config: {
          maxOutputTokens: 64,
          temperature: 0,
          ...(withThinking && thinking ? { thinkingConfig: thinking } : {}),
        },
      });
    let r;
    try {
      r = await sendCheck(true);
    } catch (err) {
      const ex = err as { status?: number };
      if (thinking && ex?.status === 400) r = await sendCheck(false);
      else throw err;
    }
    const out = (r.text ?? '').trim();
    checks.generateContent = { ok: true, latencyMs: Date.now() - t2, message: out ? `Response received ("${out.slice(0, 30)}")` : 'Response received' };
  } catch (err) {
    const c = classifyError(err);
    const raw = err as { status?: number; message?: string };
    checks.generateContent = { ok: false, latencyMs: Date.now() - t2, message: c.message };
    if (!error) {
      error = { code: c.code, statusCode: raw?.status, message: c.message, detail: raw?.message ? scrubSecrets(raw.message) : undefined };
      hint = aiHint(c.code);
    }
  }

  const healthy = dbOk && keyConfigured && checks.modelLookup.ok && checks.generateContent.ok;
  ok(res, {
    status: healthy ? 'healthy' : 'error',
    checkedAt: new Date().toISOString(),
    totalLatencyMs: Date.now() - t0,
    config: { mode: e.AI_MODE, model: e.GEMINI_MODEL, keyConfigured, storageProvider: e.STORAGE_PROVIDER },
    checks,
    usage,
    error,
    hint,
  });
});
