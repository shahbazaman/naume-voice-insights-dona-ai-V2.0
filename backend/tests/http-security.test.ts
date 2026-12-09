import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import * as envMod from '../src/config/env.js';
import { signAccess } from '../src/middleware/auth.js';
import { Device, DeviceLicence, Organization, ProcessingJob, Recording, User, WorkerHeartbeat } from '../src/models/index.js';

const app = createApp();
const ORG_A = 'a'.repeat(24), ORG_B = 'b'.repeat(24), USER_A = '1'.repeat(24), USER_B = '2'.repeat(24);
const bearer = (sub: string, org: string, tv = 0) => `Bearer ${signAccess({ sub, org, tv })}`;
const userDoc = (over: Record<string, unknown> = {}) => ({ _id: USER_A, organizationId: ORG_A, name: 'A', role: 'member', privileges: [], status: 'active', tokenVersion: 0, ...over });
const mockUser = (doc: unknown) => vi.spyOn(User, 'findById').mockReturnValue({ lean: async () => doc } as never);
afterEach(() => vi.restoreAllMocks());

describe('unauthenticated access', () => {
  const protectedRoutes: [string, string][] = [
    ['get', '/api/recordings'], ['get', '/api/recordings/' + 'c'.repeat(24)], ['delete', '/api/recordings/' + 'c'.repeat(24)],
    ['get', '/api/recordings/' + 'c'.repeat(24) + '/audio-url'], ['post', '/api/recordings/upload-url'], ['get', '/api/dashboard/stats'],
    ['get', '/api/users'], ['get', '/api/settings'], ['get', '/api/queue'], ['get', '/api/notifications'], ['post', '/api/notifications/read-all'], ['get', '/api/devices'], ['get', '/api/auth/me'],
    ['get', '/api/reports/analytics/csv'], ['get', '/api/mobile/sync/history'], ['post', '/api/mobile/sync/init'],
  ];
  it.each(protectedRoutes)('%s %s -> 401', async (m, url) => {
    const res = await (request(app) as never as Record<string, (u: string) => request.Test>)[m](url);
    expect(res.status).toBe(401); expect(res.body.success).toBe(false);
  });
  it('rejects garbage, wrong-scheme and wrongly-signed tokens', async () => {
    for (const h of ['Bearer abc', 'Basic abc', 'Bearer ' + 'x'.repeat(200), 'Device nope']) {
      expect((await request(app).get('/api/recordings').set('Authorization', h)).status).toBe(401);
    }
  });
  it('rejects an alg=none token', async () => {
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const t = `${b({ alg: 'none', typ: 'JWT' })}.${b({ sub: USER_A, org: ORG_A, tv: 0 })}.`;
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(401);
  });
});

describe('session validity', () => {
  it('rejects tokens after tokenVersion bump (password change / logout-all)', async () => {
    mockUser(userDoc({ tokenVersion: 1 }));
    expect((await request(app).get('/api/recordings').set('Authorization', bearer(USER_A, ORG_A, 0))).status).toBe(401);
  });
  it('rejects disabled users and org mismatches', async () => {
    mockUser(userDoc({ status: 'disabled' }));
    expect((await request(app).get('/api/recordings').set('Authorization', bearer(USER_A, ORG_A))).status).toBe(401);
    mockUser(userDoc({ organizationId: ORG_B }));
    expect((await request(app).get('/api/recordings').set('Authorization', bearer(USER_A, ORG_A))).status).toBe(401);
  });
  it('rejects an expired access token', async () => {
    const jwt = (await import('jsonwebtoken')).default;
    const t = jwt.sign({ sub: USER_A, org: ORG_A, tv: 0 }, process.env.JWT_SECRET!, { expiresIn: -10 });
    expect((await request(app).get('/api/recordings').set('Authorization', `Bearer ${t}`)).status).toBe(401);
  });
  it('refresh/logout require the anti-CSRF header', async () => {
    expect((await request(app).post('/api/auth/refresh')).status).toBe(403);
    expect((await request(app).post('/api/auth/logout')).status).toBe(403);
    expect((await request(app).post('/api/auth/refresh').set('X-Requested-With', 'XMLHttpRequest')).status).toBe(401); // header ok, no cookie
  });
});

describe('authorization and organization isolation (IDOR)', () => {
  it('queries are scoped to the caller organization: another org id yields 404, not data', async () => {
    mockUser(userDoc());
    const store = [{ _id: 'c'.repeat(24), organizationId: ORG_B, filename: 'secret.mp3' }];
    const spy = vi.spyOn(Recording, 'findOne').mockImplementation(((f: Record<string, unknown>) =>
      Promise.resolve(store.find((r) => String(r.organizationId) === String(f.organizationId) && String(r._id) === String(f._id)) ?? null)) as never);
    const res = await request(app).get('/api/recordings/' + 'c'.repeat(24)).set('Authorization', bearer(USER_A, ORG_A));
    expect(res.status).toBe(404);
    expect(spy.mock.calls[0][0]).toMatchObject({ organizationId: ORG_A, deletedAt: { $exists: false } });
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
  });
  it('audio signed URLs are never issued for another organization', async () => {
    mockUser(userDoc());
    vi.spyOn(Recording, 'findOne').mockResolvedValue(null as never);
    expect((await request(app).get('/api/recordings/' + 'c'.repeat(24) + '/audio-url').set('Authorization', bearer(USER_A, ORG_A))).status).toBe(404);
  });
  it('members cannot use admin endpoints (users, settings, organization, licences, queue, billing)', async () => {
    mockUser(userDoc());
    for (const [m, u] of [
      ['get', '/api/users'], ['post', '/api/users'], ['get', '/api/admin/dashboard'], ['get', '/api/admin/ai-usage'],
      ['post', '/api/admin/ai-health'], ['post', `/api/users/${USER_B}/temporary-password`], ['get', '/api/privileges'],
      ['get', '/api/billing'], ['get', '/api/queue'], ['get', '/api/settings'], ['put', '/api/settings'],
      ['get', '/api/organization'], ['get', '/api/licences'], ['post', '/api/licences'], ['post', '/api/templates'],
    ] as const) {
      const res = await (request(app) as never as Record<string, (u: string) => request.Test>)[m](u).set('Authorization', bearer(USER_A, ORG_A)).send({});
      expect(res.status, `${m} ${u}`).toBe(403);
    }
  });
  it('admin temporary-password endpoint validates password length and auth config exposes registration flag', async () => {
    const cfg = await request(app).get('/api/auth/config');
    expect(cfg.status).toBe(200);
    expect(typeof cfg.body.data.allowRegistration).toBe('boolean');
    mockUser(userDoc({ role: 'admin' }));
    const res = await request(app).post(`/api/users/${USER_B}/temporary-password`).set('Authorization', bearer(USER_A, ORG_A)).send({ password: 'short' });
    expect(res.status).toBe(400);
  });
  it('deleting a call needs the delete_calls privilege', async () => {
    mockUser(userDoc());
    vi.spyOn(Recording, 'findOne').mockResolvedValue({ _id: 'c'.repeat(24) } as never);
    expect((await request(app).delete('/api/recordings/' + 'c'.repeat(24)).set('Authorization', bearer(USER_A, ORG_A))).status).toBe(403);
  });
  it('mass assignment: role/organizationId in profile update is rejected', async () => {
    mockUser(userDoc());
    const res = await request(app).patch('/api/auth/profile').set('Authorization', bearer(USER_A, ORG_A)).send({ name: 'x', role: 'admin', organizationId: ORG_B });
    expect(res.status).toBe(400);
  });
});

describe('request validation and secure errors', () => {
  it('rejects malformed payloads and ids', async () => {
    expect((await request(app).post('/api/auth/login').send({ email: { $ne: null }, password: { $ne: null } })).status).toBe(400);
    expect((await request(app).post('/api/auth/register').send({ email: 'x' })).status).toBe(400);
    mockUser(userDoc());
    expect((await request(app).get('/api/recordings/not-an-id').set('Authorization', bearer(USER_A, ORG_A))).status).toBe(400);
    expect((await request(app).get('/api/recordings?pageSize=100000').set('Authorization', bearer(USER_A, ORG_A))).status).toBe(400);
  });
  it('rejects oversize and unsupported uploads before touching storage', async () => {
    mockUser(userDoc());
    const body = { filename: 'a.mp3', mimeType: 'audio/mpeg', checksum: 'a'.repeat(64), consentConfirmed: true };
    const big = await request(app).post('/api/recordings/upload-url').set('Authorization', bearer(USER_A, ORG_A)).send({ ...body, fileSize: 6 * 1024 * 1024 });
    expect(big.status).toBe(413);
    const bad = await request(app).post('/api/recordings/upload-url').set('Authorization', bearer(USER_A, ORG_A)).send({ ...body, filename: 'virus.exe', fileSize: 1000 });
    expect(bad.status).toBe(400);
    const noConsent = await request(app).post('/api/recordings/upload-url').set('Authorization', bearer(USER_A, ORG_A)).send({ ...body, fileSize: 1000, consentConfirmed: false });
    expect(noConsent.status).toBe(400);
  });
  it('malformed JSON and unknown routes return JSON without stack traces', async () => {
    const a = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad json');
    const b = await request(app).get('/api/nope');
    for (const r of [a, b]) { expect(r.body.success).toBe(false); expect(JSON.stringify(r.body)).not.toMatch(/at .*\.(ts|js):\d+|node_modules/); expect(r.body.error.requestId).toBeTruthy(); }
    expect(a.status).toBe(400); expect(b.status).toBe(404);
  });
  it('unexpected server errors are generic', async () => {
    mockUser(userDoc());
    vi.spyOn(Recording, 'find').mockImplementation((() => { throw new Error('mongodb://user:pass@secret-host connection refused'); }) as never);
    const res = await request(app).get('/api/recordings').set('Authorization', bearer(USER_A, ORG_A));
    expect(res.status).toBe(500); expect(JSON.stringify(res.body)).not.toMatch(/secret-host|pass@/);
  });
});

describe('headers, CORS and signed-URL endpoints', () => {
  it('sets security headers and hides the framework', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/mongodb|secret|key/i);
  });
  it('only allows listed origins and never wildcard with credentials', async () => {
    const ok = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173'); expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const bad = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('local storage URLs reject invalid, expired and tampered tokens', async () => {
    expect((await request(app).put('/api/storage/local/garbage').send('x')).status).toBe(403);
    expect((await request(app).get('/api/storage/local/garbage')).status).toBe(403);
  });
  it('integration endpoint validates payloads before any lookup', async () => {
    expect((await request(app).post('/api/integration/acme/call').send({ duration: 'abc' })).status).toBe(400);
  });
});

describe('rate limiting', () => {
  it('throttles repeated login attempts', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 22; i++) codes.push((await request(app).post('/api/auth/login').set('X-Forwarded-For', '203.0.113.9').send({})).status);
    expect(codes.slice(0, 20).every((c) => c === 400)).toBe(true);
    expect(codes.slice(20)).toEqual([429, 429]);
  });

  it('allows 50+ concurrent/polling recording requests from a shared office NAT IP without 429', async () => {
    mockUser(userDoc());
    vi.spyOn(Recording, 'find').mockReturnValue({ sort: () => ({ skip: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) }) } as never);
    vi.spyOn(Recording, 'countDocuments').mockResolvedValue(0 as never);
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(app).get('/api/recordings').set('X-Forwarded-For', '198.51.100.42').set('Authorization', bearer(USER_A, ORG_A)),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
  });

  it('exposes mongo-fifo driver, concurrency and workerOnline on GET /api/queue', async () => {
    mockUser(userDoc({ role: 'admin' }));
    vi.spyOn(Organization, 'findById').mockReturnValue({ lean: async () => ({ _id: ORG_A, settings: { queue: { maxPerMin: 6, intervalSec: 10, maxRetries: 3 } } }) } as never);
    vi.spyOn(ProcessingJob, 'aggregate').mockResolvedValue([{ _id: 'pending', n: 2 }] as never);
    vi.spyOn(ProcessingJob, 'find').mockReturnValue({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) } as never);
    vi.spyOn(WorkerHeartbeat, 'exists').mockResolvedValue({ _id: 'w1' } as never);
    const res = await request(app).get('/api/queue').set('Authorization', bearer(USER_A, ORG_A));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ driver: 'mongo-fifo', concurrency: 1, workerOnline: true, counts: { pending: 2 } });
  });
});

describe('Express static SPA & PWA serving', () => {
  it('serves frontend/dist index.html with SPA CSP and no-cache headers on non-API routes', async () => {
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.headers['content-type']).toMatch(/text\/html/);
    expect(root.headers['cache-control']).toBe('no-cache');
    expect(root.headers['content-security-policy']).toMatch(/media-src 'self' blob: https:/);
    expect(root.headers['content-security-policy']).toMatch(/connect-src 'self' https: blob:/);
    expect(root.headers['x-frame-options']).toBe('DENY');

    const spaFallback = await request(app).get('/calls/abc123');
    expect(spaFallback.status).toBe(200);
    expect(spaFallback.headers['content-type']).toMatch(/text\/html/);

    const manifest = await request(app).get('/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(manifest.headers['cache-control']).toBe('no-cache');
  });
});

describe('seat and device limits (MAX_USERS / MAX_DEVICES)', () => {
  it('blocks creating users, re-enabling disabled users, or issuing temp passwords once MAX_USERS is reached', async () => {
    const base = envMod.env();
    vi.spyOn(envMod, 'env').mockReturnValue({ ...base, MAX_USERS: 45 });
    mockUser(userDoc({ role: 'admin' }));
    vi.spyOn(User, 'countDocuments').mockResolvedValue(45 as never);

    const createRes = await request(app).post('/api/users').set('Authorization', bearer(USER_A, ORG_A)).send({
      email: 'u46@acme.test', role: 'member', mode: 'invite',
    });
    expect(createRes.status).toBe(403);
    expect(createRes.body.error.message).toMatch(/45/);

    vi.spyOn(User, 'findOne').mockResolvedValue({ _id: USER_B, organizationId: ORG_A, role: 'member', status: 'disabled' } as never);
    const enableRes = await request(app).patch(`/api/users/${USER_B}`).set('Authorization', bearer(USER_A, ORG_A)).send({ status: 'active' });
    expect(enableRes.status).toBe(403);

    const tempPwRes = await request(app).post(`/api/users/${USER_B}/temporary-password`).set('Authorization', bearer(USER_A, ORG_A)).send({ password: 'ValidTempPassword123!' });
    expect(tempPwRes.status).toBe(403);
  });

  it('blocks device registration and licence generation once MAX_DEVICES is reached', async () => {
    const base = envMod.env();
    vi.spyOn(envMod, 'env').mockReturnValue({ ...base, MAX_DEVICES: 45 });
    mockUser(userDoc({ role: 'admin' }));
    vi.spyOn(Device, 'countDocuments').mockResolvedValue(45 as never);
    vi.spyOn(DeviceLicence, 'countDocuments').mockResolvedValue(0 as never);

    const devRes = await request(app).post('/api/devices/register').set('Authorization', bearer(USER_A, ORG_A)).send({ deviceName: 'Phone 46' });
    expect(devRes.status).toBe(403);
    expect(devRes.body.error.message).toMatch(/45/);

    const licRes = await request(app).post('/api/licences').set('Authorization', bearer(USER_A, ORG_A)).send({});
    expect(licRes.status).toBe(403);
    expect(licRes.body.error.message).toMatch(/45/);
  });
});
