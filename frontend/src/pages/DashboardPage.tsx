import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis, Area, AreaChart } from 'recharts';
import { api } from '@/lib/api';
import { fmtDuration, fmtTalk } from '@/lib/utils';
import { Card, CardBody, CardHeader, CardTitle, EmptyState, ErrorNote, PageLoader, Select, Table, Td, Th, Badge } from '@/components/ui/primitives';
import { ScoreRing } from '@/components/ScoreRing';
import { cn } from '@/lib/utils';

const PERIODS = [['all', 'All time'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']] as const;
interface Dash {
  demo: boolean;
  stats: { totalCalls: number; uniqueContacts: number; incoming: number; outgoing: number; incomingNumbers: number; outgoingNumbers: number; talkSeconds: number; avgDurationSeconds: number; completed: number; pending: number; failed: number };
  quality: { professional: number | null; happiness: number | null; service: number | null };
  callsOverTime: { date: string; calls: number }[]; qualityOverTime: { date: string; professional: number | null; happiness: number | null; service: number | null }[];
  sentiment: Record<string, number>; languages: Record<string, number>; agentOptions: string[];
  agents: { agent: string; calls: number; durationSeconds: number; professional: number | null; happiness: number | null; service: number | null }[];
}
const useDash = (period: string, agent: string) => useQuery({
  queryKey: ['dash', period, agent],
  queryFn: () => api<Dash>('/dashboard/stats', { query: { period, agent } }),
  refetchInterval: 10_000,
  refetchIntervalInBackground: false,
});

function PeriodTabs({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div role="group" aria-label="Period" className="glass-neo-sm inline-flex w-full max-w-full flex-nowrap items-center overflow-x-auto rounded-xl p-1 sm:w-auto">
      {PERIODS.map(([k, l]) => (
        <button key={k} aria-pressed={value === k} onClick={() => onChange(k)}
          className={cn('shrink-0 whitespace-nowrap rounded-lg px-2 py-1.5 text-[11px] transition-all cursor-pointer sm:px-3 sm:text-xs', value === k ? 'bg-gradient-to-br from-[#7B392D] to-[#A5513F] text-primary-foreground shadow-sm' : 'hover:bg-accent')}>
          {l}
        </button>
      ))}
    </div>
  );
}
const Stat = ({ label, value, sub }: { label: string; value: string | number; sub?: string }) => (
  <Card><CardBody className="space-y-1 pt-4"><p className="section-label">{label}</p><p className="text-2xl font-semibold">{value}</p>{sub && <p className="text-xs text-muted-foreground">{sub}</p>}</CardBody></Card>
);
function QualityCard({ title, agent, initial }: { title: string; agent: string; initial: string }) {
  const [p, setP] = useState(initial); const { data } = useDash(p, agent);
  return (
    <Card><CardHeader className="justify-between"><CardTitle>{title}</CardTitle>
      <Select aria-label={`${title} period`} className="h-8 w-36 text-xs" value={p} onChange={(e) => setP(e.target.value)}>{PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></CardHeader>
      <CardBody className="flex justify-around"><ScoreRing size={72} value={data?.quality.professional} label="Professional Quality" /><ScoreRing size={72} value={data?.quality.happiness} label="Customer Happiness" /><ScoreRing size={72} value={data?.quality.service} label="Service Quality" /></CardBody></Card>
  );
}

export default function DashboardPage() {
  const [period, setPeriod] = useState('all'); const [agent, setAgent] = useState('');
  const { data, isLoading, error } = useDash(period, agent);
  if (isLoading) return <PageLoader />;
  if (error || !data) return <ErrorNote error={error ?? new Error('Could not load the dashboard')} />;
  const s = data.stats; const sent = Object.entries(data.sentiment); const sentTotal = sent.reduce((a, [, n]) => a + n, 0);
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      {data.demo && <Badge tone="warning">Demo mode: the numbers below are sample data, not your calls.</Badge>}
      <div className="flex flex-wrap items-center gap-3">
        <PeriodTabs value={period} onChange={setPeriod} />
        <Select aria-label="Agent" className="w-48" value={agent} onChange={(e) => setAgent(e.target.value)}><option value="">All agents</option>{data.agentOptions.map((a) => <option key={a}>{a}</option>)}</Select>
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Total Calls" value={s.totalCalls} sub={`${s.completed} analysed`} /><Stat label="Unique Contacts" value={s.uniqueContacts} sub="distinct phone numbers" />
        <Stat label="Incoming" value={s.incoming} sub={`${s.incomingNumbers} unique numbers`} /><Stat label="Outgoing" value={s.outgoing} sub={`${s.outgoingNumbers} unique numbers`} />
        <Stat label="Talk Time" value={fmtTalk(s.talkSeconds)} sub={`hours:minutes · avg ${fmtDuration(s.avgDurationSeconds)}`} />
      </div>
      {(s.pending > 0 || s.failed > 0) && <p className="text-xs text-muted-foreground">{s.pending} waiting or processing · {s.failed} failed</p>}
      <p className="section-label">Average Quality Scores</p>
      <div className="grid gap-4 md:grid-cols-2"><QualityCard title="Last 30 Days" agent={agent} initial="30d" /><QualityCard title="Last 7 Days" agent={agent} initial="7d" /></div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><CardHeader><CardTitle>Calls Over Time</CardTitle></CardHeader><CardBody className="h-64">
          {data.callsOverTime.length ? <ResponsiveContainer><AreaChart data={data.callsOverTime}><CartesianGrid strokeDasharray="3 3" stroke="var(--border)" /><XAxis dataKey="date" fontSize={11} /><YAxis allowDecimals={false} fontSize={11} /><Tooltip /><Area dataKey="calls" stroke="var(--primary)" fill="var(--primary)" fillOpacity={0.15} /></AreaChart></ResponsiveContainer> : <EmptyState title="No calls in this period" />}</CardBody></Card>
        <Card><CardHeader><CardTitle>Quality Scores Over Time</CardTitle></CardHeader><CardBody className="h-64">
          {data.qualityOverTime.length ? <ResponsiveContainer><LineChart data={data.qualityOverTime}><CartesianGrid strokeDasharray="3 3" stroke="var(--border)" /><XAxis dataKey="date" fontSize={11} /><YAxis domain={[0, 100]} fontSize={11} /><Tooltip /><Legend />
            <Line dataKey="happiness" name="Happiness" stroke="#10b981" strokeWidth={2} dot={false} /><Line dataKey="professional" name="Professional" stroke="#7B392D" strokeWidth={2} dot={false} /><Line dataKey="service" name="Service" stroke="#A5513F" strokeWidth={2} dot={false} /></LineChart></ResponsiveContainer> : <EmptyState title="No scored calls yet" />}</CardBody></Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="min-w-0"><CardHeader><CardTitle>Sentiment Distribution</CardTitle></CardHeader><CardBody className="space-y-3">
          {sentTotal ? sent.map(([k, n]) => <div key={k} className="space-y-1"><div className="flex justify-between text-xs capitalize"><span>{k}</span><span>{n}</span></div><div className="h-2 rounded-full bg-muted"><div className={cn('h-2 rounded-full', k === 'positive' ? 'bg-emerald-500' : k === 'negative' ? 'bg-destructive' : 'bg-amber-400')} style={{ width: `${(n / sentTotal) * 100}%` }} /></div></div>) : <EmptyState title="No analysed calls yet" />}</CardBody></Card>
        <Card className="min-w-0 overflow-hidden lg:col-span-2"><CardHeader><CardTitle>Agent Performance</CardTitle><span className="ml-auto text-xs text-muted-foreground">{data.agents.length} agents</span></CardHeader><CardBody className="px-0 pb-0">
          {data.agents.length ? <Table><thead><tr><Th className="px-3 py-2 sm:px-4">Agent</Th><Th className="px-2 py-2 sm:px-4">Calls</Th><Th className="px-2 py-2 sm:px-4">Duration</Th><Th className="px-2 py-2 sm:px-4">Prof.</Th><Th className="px-2 py-2 sm:px-4">Happiness</Th><Th className="px-2 py-2 sm:px-4">Service</Th></tr></thead><tbody>
            {data.agents.map((a) => <tr key={a.agent}><Td className="px-3 py-2.5 font-medium whitespace-nowrap sm:px-4">{a.agent}</Td><Td className="px-2 py-2.5 sm:px-4">{a.calls}</Td><Td className="px-2 py-2.5 whitespace-nowrap sm:px-4">{fmtDuration(a.durationSeconds)}</Td><Td className="px-2 py-2.5 sm:px-4">{a.professional ?? '—'}</Td><Td className="px-2 py-2.5 sm:px-4">{a.happiness ?? '—'}</Td><Td className="px-2 py-2.5 sm:px-4">{a.service ?? '—'}</Td></tr>)}</tbody></Table> : <EmptyState title="No agent data" />}</CardBody></Card>
      </div>
      <p className="text-xs text-muted-foreground">Scores are AI-generated from transcripts and should be reviewed by a person.</p>
    </div>
  );
}
