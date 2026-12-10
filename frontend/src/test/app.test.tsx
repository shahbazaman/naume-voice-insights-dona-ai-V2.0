import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '@/App';
import { AuthProvider } from '@/contexts/AuthContext';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { ScoreRing } from '@/components/ScoreRing';
import { api, ApiError, getAccessToken, setAccessToken } from '@/lib/api';
import { fmtDuration, fmtTalk, scoreColor } from '@/lib/utils';

const ME = { user: { id: 'u1', name: 'Asha Rao', email: 'asha@x.co', role: 'member', privileges: [] }, organization: { id: 'o1', name: 'Org', plan: 'trial', trialDaysLeft: 5 }, appName: 'NCall AI' };
type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;
let handler: Handler; let calls: { url: string; init?: RequestInit }[];

beforeEach(() => {
  calls = []; setAccessToken(null);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = handler(url, init) ?? { status: 404, body: { success: false, error: { message: 'nope' } } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ok = (data: unknown) => ({ body: { success: true, data } });
const mount = (path: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ThemeProvider><MemoryRouter initialEntries={[path]}><AuthProvider><App /></AuthProvider></MemoryRouter></ThemeProvider></QueryClientProvider>,
);
const loggedOut: Handler = (u) => (u.includes('/auth/refresh') ? { status: 401, body: { success: false, error: { message: 'No session' } } } : undefined);
const loggedIn: Handler = (u) => {
  if (u.includes('/auth/refresh')) return ok({ accessToken: 'tok', ...ME });
  if (u.includes('/auth/me')) return ok(ME);
  if (u.includes('/dashboard/stats')) return ok({ demo: false, stats: { totalCalls: 7, uniqueContacts: 3, incoming: 2, outgoing: 5, incomingNumbers: 1, outgoingNumbers: 2, talkSeconds: 600, avgDurationSeconds: 85, completed: 6, pending: 1, failed: 0 }, quality: { professional: 88, happiness: 80, service: 70 }, callsOverTime: [], qualityOverTime: [], sentiment: { positive: 4 }, languages: {}, agents: [], agentOptions: [] });
  if (u.includes('/recordings')) return ok({ items: [{ _id: 'r1', agentName: 'Sam', contactName: 'Priya', phoneNumber: '+911', direction: 'in', duration: 83, callDate: '2026-12-01T10:00:00Z', status: 'completed', sentiment: 'positive', scores: { professional: 90, happiness: 85, service: 80 } }], total: 1, page: 1, pageSize: 25 });
  if (u.includes('/notifications')) return ok({ items: [], unreadCount: 0 });
  return undefined;
};

describe('authentication and routing', () => {
  it('redirects unauthenticated visitors to the login page', async () => {
    handler = loggedOut; mount('/calls');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });
  it('validates the login form before calling the API', async () => {
    handler = loggedOut; mount('/login'); await screen.findByRole('heading', { name: 'Sign in' });
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/auth/login'))).toBe(false);
  });
  it('logs in, stores the token only in memory and shows the dashboard', async () => {
    handler = (u, i) => (u.includes('/auth/login') ? ok({ accessToken: 'abc', ...ME }) : loggedOut(u, i)); mount('/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'asha@x.co'); await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-9');
    handler = (u, i) => (u.includes('/auth/login') ? ok({ accessToken: 'abc', ...ME }) : loggedIn(u, i));
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Total Calls', {}, { timeout: 8000 })).toBeInTheDocument(); // first lazy import of the chart bundle is slow
    expect(getAccessToken()).toBe('abc');
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/abc/); expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/abc/);
  }, 15_000);
  it('shows an API error message on bad credentials', async () => {
    handler = (u) => (u.includes('/auth/login') ? { status: 401, body: { success: false, error: { message: 'Invalid email or password' } } } : loggedOut(u)); mount('/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'a@b.co'); await userEvent.type(screen.getByLabelText('Password'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password');
  });
});

describe('navigation and role-based UI', () => {
  it('shows only the non-admin navigation for members and blocks admin routes', async () => {
    handler = loggedIn; mount('/dashboard');
    expect(await screen.findByText('Total Calls')).toBeInTheDocument();
    for (const l of ['Dashboard', 'Call Log', 'Upload', 'Templates']) expect(screen.getAllByText(l).length).toBeGreaterThan(0);
    for (const l of ['Admin Dashboard', 'Users', 'Privileges', 'Billing', 'Queue']) expect(screen.queryByRole('link', { name: l })).toBeNull();
  });
  it('shows an access-denied message for an admin-only URL', async () => {
    handler = loggedIn; mount('/admin/dashboard');
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
  });
  it('hides public organization registration when registration is disabled', async () => {
    handler = (u) => (u.includes('/auth/config') ? ok({ allowRegistration: false }) : loggedOut(u));
    mount('/login');
    expect(await screen.findByText('Invite-only access')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create an organization' })).toBeNull();
  });
  it('shows Admin Dashboard tab and user data only for admin users', async () => {
    const ADMIN_ME = { ...ME, user: { ...ME.user, role: 'admin' as const } };
    handler = (u) => {
      if (u.includes('/auth/refresh')) return ok({ accessToken: 'tok', ...ADMIN_ME });
      if (u.includes('/auth/me')) return ok(ADMIN_ME);
      if (u.includes('/user-groups')) return ok([]);
      if (u.includes('/admin/ai-usage')) return ok({
        inputTokensUsed: 1000, outputTokensUsed: 500, totalTokensUsed: 1500,
        recordingsProcessed: 1, totalAudioSeconds: 60, avgTokensPerCall: 1500,
        avgInputPerMin: 1000, avgOutputPerMin: 500, totalAvailableTokens: 10000, tokensLeft: 8500, percentUsed: 15,
        byStage: { transcribe: { input: 600, output: 300, total: 900 }, summarize: { input: 200, output: 100, total: 300 }, analysis: { input: 200, output: 100, total: 300 }, translation: { input: 0, output: 0, total: 0 } },
      });
      if (u.includes('/settings')) return ok({
        demoMode: false, queue: { maxPerMin: 6, intervalSec: 10, maxRetries: 3 },
        defaultTranslationLanguage: '', retentionDays: 90, notifyOnFailure: true,
        ai: { provider: 'gemini', mock: false, model: 'gemini-3.5-flash' }, storage: 'local',
        limits: { maxUploadMb: 500, maxDurationMin: 240 },
      });
      if (u.includes('/admin/dashboard')) return ok({
        summary: { totalUsers: 1, activeUsers: 1, invitedUsers: 0, disabledUsers: 0, lockedUsers: 0, adminCount: 1, mustChangePasswordCount: 0, totalRecordings: 3, totalDurationSeconds: 180 },
        users: [{ id: 'u1', name: 'Asha Rao', email: 'asha@x.co', role: 'admin', status: 'active', privileges: [], mustChangePassword: false, lastLoginAt: null, isLocked: false, failedLogins: 0, createdAt: '2026-12-01T10:00:00Z', recordingsCount: 3, completedCount: 3, failedCount: 0, totalDurationSeconds: 180, lastUploadAt: null, activeSessions: 1, devicesCount: 0 }],
      });
      return loggedIn(u);
    };
    mount('/admin/dashboard');
    expect(await screen.findByText('Admin User Control', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Test API Key & Health/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Admin Dashboard' })).toBeInTheDocument();
    expect(screen.getByText('asha@x.co')).toBeInTheDocument();
  });
  it('shows AI health & token calculator on Settings for admin users', async () => {
    const ADMIN_ME = { ...ME, user: { ...ME.user, role: 'admin' as const } };
    handler = (u) => {
      if (u.includes('/auth/refresh')) return ok({ accessToken: 'tok', ...ADMIN_ME });
      if (u.includes('/auth/me')) return ok(ADMIN_ME);
      if (u.includes('/settings')) return ok({
        demoMode: false, queue: { maxPerMin: 6, intervalSec: 10, maxRetries: 3 },
        defaultTranslationLanguage: '', retentionDays: 90, notifyOnFailure: true,
        ai: { provider: 'gemini', mock: false, model: 'gemini-3.5-flash' }, storage: 'local',
        limits: { maxUploadMb: 500, maxDurationMin: 240 },
      });
      if (u.includes('/admin/ai-usage')) return ok({
        inputTokensUsed: 1000, outputTokensUsed: 500, totalTokensUsed: 1500,
        recordingsProcessed: 1, totalAudioSeconds: 60, avgTokensPerCall: 1500,
        avgInputPerMin: 1000, avgOutputPerMin: 500, totalAvailableTokens: 10000, tokensLeft: 8500, percentUsed: 15,
        byStage: { transcribe: { input: 600, output: 300, total: 900 }, summarize: { input: 200, output: 100, total: 300 }, analysis: { input: 200, output: 100, total: 300 }, translation: { input: 0, output: 0, total: 0 } },
      });
      return loggedIn(u);
    };
    mount('/admin/settings');
    expect(await screen.findByText('System Settings')).toBeInTheDocument();
    expect(screen.getByLabelText('Minimum call duration for AI (sec)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Test API Key & Health/i })).toBeInTheDocument();
    expect(await screen.findByText('8,500')).toBeInTheDocument();
    expect(screen.getByText('API Token & Cost Calculator')).toBeInTheDocument();
  });
  it('renders MongoDB FIFO Queue status and worker heartbeat badge on QueuePage', async () => {
    const ADMIN_ME = { ...ME, user: { ...ME.user, role: 'admin' as const } };
    handler = (u) => {
      if (u.includes('/auth/refresh')) return ok({ accessToken: 'tok', ...ADMIN_ME });
      if (u.includes('/auth/me')) return ok(ADMIN_ME);
      if (u.includes('/queue')) return ok({
        counts: { pending: 2, processing: 1, failed: 0, completed: 5 },
        config: { maxPerMin: 6, intervalSec: 10, maxRetries: 3 },
        driver: 'mongo-fifo',
        concurrency: 1,
        workerOnline: true,
        items: [],
      });
      return loggedIn(u);
    };
    mount('/admin/queue');
    expect(await screen.findByText('MongoDB FIFO Queue (1-by-1)')).toBeInTheDocument();
  });
  it('renders retention notice when audio was deleted and short-call notice when AI was skipped', async () => {
    handler = (u, init) => {
      if (u.includes('/recordings/r1/audio-url')) {
        return ok({ url: null, audioDeleted: true, message: 'Audio file was removed per retention policy; transcript and AI summary remain available.' });
      }
      if (u.includes('/recordings/r1')) {
        return ok({
          recording: {
            _id: 'r1', agentName: 'Sam', direction: 'in', duration: 8, callDate: '2026-12-01T10:00:00Z',
            status: 'completed', source: 'upload', filename: 'short.mp3',
            audioDeletedAt: '2026-12-05T10:00:00Z',
            processing: { lastStage: 'skipped_short' },
          },
          transcript: null, translations: [], summary: null, analysis: null,
        });
      }
      return loggedIn(u, init);
    };
    mount('/calls/r1');
    expect(await screen.findByText(/Audio file was removed per retention policy; transcript and AI summary remain available\./)).toBeInTheDocument();
    expect(screen.getByText(/Short call: AI transcription and analysis were skipped/)).toBeInTheDocument();
  });
  it('uses native streaming audio player on mobile viewports so recordings play without WaveSurfer WebAudio failure', async () => {
    const prevW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    try {
      handler = (u, init) => {
        if (u.includes('/recordings/r1/audio-url')) return ok({ url: 'https://b2.example/signed-call.wav', expiresInSec: 600 });
        if (u.includes('/recordings/r1')) {
          return ok({
            recording: { _id: 'r1', agentName: 'Sam', direction: 'in', duration: 60, callDate: '2026-12-01T10:00:00Z', status: 'completed', source: 'upload', filename: 'call.wav' },
            transcript: null, translations: [], summary: null, analysis: null,
          });
        }
        return loggedIn(u, init);
      };
      mount('/calls/r1');
      expect(await screen.findByText(/Streaming directly via browser audio player\./)).toBeInTheDocument();
      const audio = document.querySelector('audio');
      expect(audio).toBeTruthy();
      expect(audio?.getAttribute('src')).toBe('https://b2.example/signed-call.wav');
      expect(audio?.hasAttribute('playsinline')).toBe(true);
      expect(screen.getByLabelText('Playback speed')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevW });
    }
  });
  it('lists calls with scores and links to the detail page', async () => {
    handler = loggedIn; mount('/calls');
    const link = await screen.findByRole('link', { name: 'Sam' });
    expect(link).toHaveAttribute('href', '/calls/r1'); expect(screen.getByText('1 calls')).toBeInTheDocument(); expect(screen.getByText('1:23')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Translate Sam to English' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Translate Sam to Malayalam' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync call log' })).toBeInTheDocument();
  });
  it('shows unread notification badge and alert details when retries are exhausted', async () => {
    handler = (u, init) => {
      if (u.includes('/notifications')) return ok({ unreadCount: 1, items: [{ _id: 'n1', recordingId: 'r1', type: 'processing_failed', title: 'Processing failed after 5 retries', message: 'call.mp3: API quota exceeded', createdAt: new Date().toISOString() }] });
      return loggedIn(u, init);
    };
    mount('/dashboard');
    const bell = await screen.findByRole('button', { name: /Notifications \(1 unread\)/i });
    await userEvent.click(bell);
    expect(await screen.findByText('Processing failed after 5 retries')).toBeInTheDocument();
  });
  it('shows Install App button when browser install prompt is available', async () => {
    handler = loggedOut; mount('/login');
    await screen.findByRole('heading', { name: 'Sign in' });
    const ev = Object.assign(new Event('beforeinstallprompt'), { prompt: vi.fn(async () => undefined), userChoice: Promise.resolve({ outcome: 'accepted' as const }) });
    window.dispatchEvent(ev);
    const installBtns = await screen.findAllByRole('button', { name: /Install App/i });
    await userEvent.click(installBtns[0]);
    expect(ev.prompt).toHaveBeenCalledTimes(1);
  });
  it('auto-translates and displays translated transcript when opened with ?lang=', async () => {
    let translated = false;
    handler = (u, init) => {
      if (u.includes('/recordings/r1/translate') && init?.method === 'POST') { translated = true; return ok({ ok: true }); }
      if (u.includes('/recordings/r1')) return ok({
        recording: { _id: 'r1', agentName: 'Sam', direction: 'in', duration: 20, callDate: '2026-12-01T10:00:00Z', status: 'completed', source: 'upload', filename: 'a.mp3' },
        transcript: { originalLanguage: 'ml', speakers: [{ id: 'S1', label: 'Speaker 1' }], segments: [{ speakerId: 'S1', text: 'ഹലോ' }] },
        translations: translated ? [{ targetLanguage: 'en', translatedSegments: [{ speakerId: 'S1', text: 'Hello there' }] }] : [],
        summary: null, analysis: null,
      });
      return loggedIn(u, init);
    };
    mount('/calls/r1?lang=en');
    expect(await screen.findByText('Hello there')).toBeInTheDocument();
  });
});

describe('API client', () => {
  it('refreshes once on 401 and retries the request', async () => {
    let n = 0;
    handler = (u) => { if (u.includes('/auth/refresh')) return ok({ accessToken: 'new' }); if (u.includes('/things')) return ++n === 1 ? { status: 401, body: { success: false, error: { message: 'expired' } } } : ok({ fine: true }); };
    expect(await api('/things')).toEqual({ fine: true }); expect(getAccessToken()).toBe('new'); expect(n).toBe(2);
  });
  it('sends the anti-CSRF header and surfaces server errors', async () => {
    handler = () => ({ status: 409, body: { success: false, error: { code: 'conflict', message: 'Already uploaded' } } });
    await expect(api('/x', { method: 'POST', body: {} })).rejects.toMatchObject({ status: 409, message: 'Already uploaded' });
    expect((calls[0].init?.headers as Record<string, string>)['X-Requested-With']).toBe('XMLHttpRequest');
    expect(new ApiError(1, 'm')).toBeInstanceOf(Error);
  });
});

describe('components and helpers', () => {
  it('renders an accessible score ring and an empty state when no data', () => {
    render(<><ScoreRing value={90} label="Professional" /><ScoreRing label="Service" /></>);
    expect(screen.getByRole('img', { name: 'Professional: 90' })).toBeInTheDocument(); expect(screen.getByRole('img', { name: 'Service: not available' })).toBeInTheDocument();
  });
  it('formats durations and colours', () => {
    expect(fmtDuration(83)).toBe('1:23'); expect(fmtDuration(null)).toBe('—'); expect(fmtTalk(7500)).toBe('2:05');
    expect(scoreColor(90)).toBe('#10b981'); expect(scoreColor(60)).toBe('#f59e0b'); expect(scoreColor(10)).toBe('#ee343b');
  });
});

describe('upload page', () => {
  it('rejects unsupported files and requires consent before upload', async () => {
    handler = loggedIn; mount('/upload'); await screen.findByText('Upload Recording', { selector: 'h2' });
    const input = document.querySelector('input[type=file]') as HTMLInputElement;
    await userEvent.upload(input, new File(['x'], 'virus.exe', { type: 'application/x-msdownload' }), { applyAccept: false });
    expect(screen.queryByText('virus.exe')).toBeNull();
    await userEvent.upload(input, new File(['RIFF'], 'call.wav', { type: 'audio/wav' }));
    expect(await screen.findByText('call.wav')).toBeInTheDocument();
    await userEvent.upload(input, new File(['\x00\x00\x01\xba'], 'recording.mpeg', { type: 'video/mpeg' }), { applyAccept: false });
    expect(await screen.findByText('recording.mpeg')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'Upload Recording' }); expect(btn).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /I confirm I am authorized/ })); await waitFor(() => expect(btn).toBeEnabled());
  });
});

describe('NCall AI brand & theme identity', () => {
  it('renders NCall AI lockup on login (By Naume) and sidebar (Sales Call Intelligence)', async () => {
    handler = loggedOut; mount('/login');
    expect(await screen.findByText('By Naume')).toBeInTheDocument();
    expect(screen.getByText('NCall')).toBeInTheDocument();
    expect(screen.getByText('AI')).toBeInTheDocument();
    cleanup();
    handler = loggedIn; mount('/dashboard');
    expect(await screen.findByText('Sales Call Intelligence')).toBeInTheDocument();
  });
});
