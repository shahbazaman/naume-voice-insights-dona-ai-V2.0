import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useApiMutation } from '@/hooks/useApiMutation';
import { AiHealthCard } from '@/components/AiHealthCard';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle, ErrorNote, Field, Input, PageLoader, Select, Switch } from '@/components/ui/primitives';

interface S { demoMode: boolean; queue: { maxPerMin: number; intervalSec: number; maxRetries: number; autoRetryMax?: number; autoRetryIntervalSec?: number }; defaultTranslationLanguage: string; retentionDays: number; minAiDurationSec?: number; notifyOnFailure: boolean; ai: { provider: string; mock: boolean; model: string }; storage: string; limits: { maxUploadMb: number; maxDurationMin: number } }
const LANGS = [['', 'Same as spoken audio (default — no auto-translation)'], ['en', 'English'], ['ml', 'Malayalam'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['ar', 'Arabic']];

export default function SettingsPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['settings'], queryFn: () => api<S>('/settings') });
  const [f, setF] = useState<S | null>(null);
  useEffect(() => { if (data) setF(data); }, [data]);
  const save = useApiMutation<S>({ path: '/settings', method: 'PUT', invalidate: ['settings', 'dash'], success: 'Settings saved',
    body: (s) => ({ demoMode: s.demoMode, queue: s.queue, defaultTranslationLanguage: s.defaultTranslationLanguage, retentionDays: s.retentionDays, minAiDurationSec: s.minAiDurationSec ?? 10, notifyOnFailure: s.notifyOnFailure }) });
  if (isLoading || !f) return <PageLoader />;
  const num = (k: keyof S['queue']) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, queue: { ...f.queue, [k]: Number(e.target.value) } });
  return (
    <div className="mx-auto max-w-2xl space-y-4"><ErrorNote error={error} /><h2 className="text-lg font-semibold">System Settings</h2>
      <Card><CardBody className="flex items-center justify-between gap-4 pt-5"><div><p className="font-medium">Demo Mode</p><p className="text-xs text-muted-foreground">Show clearly-labelled sample data on the dashboard instead of your calls.</p></div><Switch label="Demo mode" checked={f.demoMode} onChange={(v) => setF({ ...f, demoMode: v })} /></CardBody></Card>
      <Card><CardHeader><CardTitle>Queue &amp; Auto-Retry Configuration</CardTitle></CardHeader><CardBody className="grid gap-3 sm:grid-cols-3">
        <Field label="Max calls / min">{(id) => <Input id={id} type="number" min={1} max={120} value={f.queue.maxPerMin} onChange={num('maxPerMin')} />}</Field>
        <Field label="Interval (s)">{(id) => <Input id={id} type="number" min={1} max={3600} value={f.queue.intervalSec} onChange={num('intervalSec')} />}</Field>
        <Field label="Immediate retries">{(id) => <Input id={id} type="number" min={0} max={10} value={f.queue.maxRetries} onChange={num('maxRetries')} />}</Field>
        <Field label="Failed call auto-retries" hint="Default: 5 attempts">{(id) => <Input id={id} type="number" min={0} max={20} value={f.queue.autoRetryMax ?? 5} onChange={num('autoRetryMax')} />}</Field>
        <Field label="Auto-retry interval (s)" hint="Default: 300s (5 minutes)">{(id) => <Input id={id} type="number" min={30} max={86400} value={f.queue.autoRetryIntervalSec ?? 300} onChange={num('autoRetryIntervalSec')} />}</Field>
        <p className="text-[11px] text-muted-foreground sm:col-span-3">Failed calls retry automatically at this interval up to the configured limit before sending an alert.</p></CardBody></Card>
      <Card><CardHeader><CardTitle>Language & retention</CardTitle></CardHeader><CardBody className="grid gap-3 sm:grid-cols-2">
        <Field label="Default translation language">{(id) => <Select id={id} value={f.defaultTranslationLanguage} onChange={(e) => setF({ ...f, defaultTranslationLanguage: e.target.value })}>{LANGS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select>}</Field>
        <Field label="Keep recordings for (days)" hint="Default retention applied to new uploads">{(id) => <Input id={id} type="number" min={1} max={3650} value={f.retentionDays} onChange={(e) => setF({ ...f, retentionDays: Number(e.target.value) })} />}</Field>
        <Field label="Minimum call duration for AI (sec)" hint="Skip AI on calls shorter than this (0 = analyze all)">{(id) => <Input id={id} type="number" min={0} max={600} value={f.minAiDurationSec ?? 10} onChange={(e) => setF({ ...f, minAiDurationSec: Number(e.target.value) })} />}</Field>
        <label className="flex items-center gap-2 text-xs sm:col-span-2"><input type="checkbox" checked={f.notifyOnFailure} onChange={(e) => setF({ ...f, notifyOnFailure: e.target.checked })} />Notify administrators in the bell alerts &amp; browser notifications when processing fails after all retries</label></CardBody></Card>
      <AiHealthCard initialAi={{ ...f.ai, storage: f.storage }} />
      <p className="text-xs text-muted-foreground">Limits: max upload {f.limits.maxUploadMb} MB · max duration {f.limits.maxDurationMin} min. API keys and storage credentials are server environment variables and are never editable from the browser.</p>
      <Button loading={save.isPending} onClick={() => save.mutate(f)}>Save</Button></div>
  );
}
