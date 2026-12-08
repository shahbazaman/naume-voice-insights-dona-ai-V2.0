import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Download, FileText, Hash, History, Info, RefreshCw, Star, Trash2, Volume2, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, download } from '@/lib/api';
import { useAuth } from '@/contexts/AuthContext';
import { fmtDate, fmtDuration } from '@/lib/utils';
import { AudioPlayer } from '@/components/AudioPlayer';
import { ScoreRing } from '@/components/ScoreRing';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Badge, Card, CardBody, CardHeader, CardTitle, EmptyState, ErrorNote, PageLoader, Select, SentimentBadge, StatusBadge } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

interface Seg { start?: number; end?: number; speakerId?: string; text: string }
interface Detail {
  recording: { _id: string; agentName?: string; contactName?: string; phoneNumber?: string; direction: 'in' | 'out'; duration?: number; callDate: string; status: string; error?: string; callStatus?: string; source: string; language?: string; filename: string; audioDeletedAt?: string; processing?: { autoRetries?: number; nextRetryAt?: string; retryExhausted?: boolean; lastStage?: string } };
  transcript?: { segments: Seg[]; speakers: { id: string; label: string; role?: string }[]; originalLanguage?: string; timestampsAvailable?: boolean } | null;
  translations: { targetLanguage: string; translatedSegments: Seg[] }[];
  summary?: { overview?: string; actionItems: string[]; keyHighlights: string[]; keywords: string[]; keyPoints: string[]; outcome?: string; decisions: string[]; customerRequirements: string[]; followUpSuggestions: string[] } | null;
  analysis?: { sentiment?: string; customerIntent?: string; topics: string[]; customerConcerns: string[]; urgency?: string; resolutionStatus?: string; recommendations: string[]; riskIndicators: string[]; callType?: string; mock?: boolean; headline?: { professional?: number; happiness?: number; service?: number }; performanceScores: { dimension: string; score: number | null; reason: string; evidence: { quote: string; at?: number }[] }[] } | null;
}
const LANGS: [string, string][] = [['en', 'English'], ['ml', 'Malayalam'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['te', 'Telugu'], ['kn', 'Kannada'], ['ar', 'Arabic']];
const langName = (code?: string) => LANGS.find(([c]) => c === code)?.[1] ?? code;
const Row = ({ k, v }: { k: string; v: React.ReactNode }) => <div className="flex items-center justify-between border-b py-2.5 last:border-0"><span className="section-label">{k}</span><span className="text-sm">{v ?? '—'}</span></div>;
const Chips = ({ items }: { items: string[] }) => <div className="flex flex-wrap gap-1.5">{items.map((x) => <Badge key={x} tone="primary" className="border">{x}</Badge>)}</div>;
const H = ({ icon: I, children }: { icon: typeof Info; children: React.ReactNode }) => <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold"><I className="size-4 text-primary" aria-hidden />{children}</h4>;

export default function CallDetailPage() {
  const { id = '' } = useParams(); const nav = useNavigate(); const qc = useQueryClient(); const { can, me } = useAuth();
  const [sp, setSp] = useSearchParams(); const urlLang = sp.get('lang') ?? '';
  const [lang, setLang] = useState(urlLang); const [sync, setSync] = useState(true); const [t, setT] = useState(0); const [hist, setHist] = useState(false); const [del, setDel] = useState(false); const [dl, setDl] = useState('');
  const transcriptRef = useRef<HTMLDivElement>(null); const autoLangRef = useRef('');
  const { data, isLoading, error } = useQuery({ queryKey: ['call', id], queryFn: () => api<Detail>(`/recordings/${id}`), refetchInterval: (q) => (['completed', 'failed'].includes(q.state.data?.recording.status ?? '') ? false : 3000) });
  const list = useQuery({ queryKey: ['call-ids'], queryFn: () => api<{ items: { _id: string }[] }>('/recordings', { query: { pageSize: 100 } }) });
  const history = useQuery({ queryKey: ['call-history', id], enabled: hist, queryFn: () => api<{ _id: string; callDate: string; duration?: number; sentiment?: string }[]>(`/recordings/${id}/history`) });
  const translate = useMutation({ mutationFn: (target: string) => api(`/recordings/${id}/translate`, { method: 'POST', body: { targetLanguage: target } }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['call', id] }); toast.success('Translation ready'); }, onError: (e) => toast.error((e as Error).message) });
  const reprocess = useMutation({ mutationFn: (full: boolean = false) => api(`/recordings/${id}/reprocess${full ? '?full=true' : ''}`, { method: 'POST' }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['call', id] }); toast.success('Reprocessing started'); }, onError: (e) => toast.error((e as Error).message) });
  const remove = useMutation({ mutationFn: () => api(`/recordings/${id}`, { method: 'DELETE' }), onSuccess: () => { toast.success('Call deleted'); void qc.invalidateQueries({ queryKey: ['calls'] }); nav('/calls'); }, onError: (e) => toast.error((e as Error).message) });
  useEffect(() => { setLang(urlLang); }, [urlLang]);
  useEffect(() => {
    if (!urlLang || !data?.transcript) return;
    const key = `${id}:${urlLang}`;
    if (autoLangRef.current !== key) {
      autoLangRef.current = key;
      transcriptRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      const isOrig = data.transcript.originalLanguage === urlLang;
      const exists = data.translations.some((x) => x.targetLanguage === urlLang);
      if (!isOrig && !exists && !translate.isPending) translate.mutate(urlLang);
    }
  }, [id, urlLang, data, translate]);
  const ids = list.data?.items.map((i) => i._id) ?? []; const idx = ids.indexOf(id);
  const view = useMemo(() => {
    if (!data?.transcript) return [] as Seg[];
    const tr = data.translations.find((x) => x.targetLanguage === lang);
    return tr?.translatedSegments ?? data.transcript.segments;
  }, [data, lang]);
  if (isLoading) return <PageLoader />;
  if (error || !data) return <ErrorNote error={error ?? new Error('Call not found')} />;
  const { recording: r, transcript, summary, analysis } = data;
  const speaker = (sid?: string) => transcript?.speakers.find((s) => s.id === sid)?.label ?? sid ?? 'Speaker';
  const plain = view.map((s) => `${speaker(s.speakerId)}: ${s.text}`).join('\n');
  const busy = !['completed', 'failed'].includes(r.status);
  const sides = ['S1', 'S2'];
  const hasHeadline = Boolean(analysis?.headline && (analysis.headline.professional != null || analysis.headline.happiness != null || analysis.headline.service != null));
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/calls"><Button variant="ghost" size="sm"><ArrowLeft className="size-4" />Back</Button></Link>
        <div className="ml-auto flex items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-md border bg-card text-xs">
            <button className="px-3 py-1.5 hover:bg-accent disabled:opacity-40 cursor-pointer" disabled={idx <= 0} onClick={() => nav(`/calls/${ids[idx - 1]}`)}><ChevronLeft className="inline size-3" /> Prev</button>
            <button className="border-l px-3 py-1.5 hover:bg-accent disabled:opacity-40 cursor-pointer" disabled={idx < 0 || idx >= ids.length - 1} onClick={() => nav(`/calls/${ids[idx + 1]}`)}>Next <ChevronRight className="inline size-3" /></button>
          </div>
          <Button variant="outline" size="sm" onClick={() => setHist(true)}><History className="size-4" />History</Button>
          {can('delete_calls') && <Button variant="ghost" size="icon" aria-label="Delete call" onClick={() => setDel(true)}><Trash2 className="size-4" /></Button>}
        </div>
      </div>
      {busy && <div role="status" className="flex items-center justify-between gap-3 rounded-md border bg-card px-4 py-3 text-sm"><span><StatusBadge status={r.status} /> This call is being processed. The page updates automatically.</span>{r.status === 'pending' && <Button size="sm" variant="outline" loading={reprocess.isPending} onClick={() => reprocess.mutate(false)}><RefreshCw className="size-4" />Run now</Button>}</div>}
      {r.status === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <span>
            Processing failed: {r.error ?? 'unknown error'}
            {r.processing?.retryExhausted
              ? ` · Stopped after ${r.processing.autoRetries ?? 5} automatic retries.`
              : r.processing?.nextRetryAt
                ? ` · Auto-retry ${(r.processing.autoRetries ?? 0) + 1} scheduled (${fmtDate(r.processing.nextRetryAt)}).`
                : ''}
          </span>
          <Button size="sm" variant="outline" loading={reprocess.isPending} onClick={() => reprocess.mutate(false)}><RefreshCw className="size-4" />Retry</Button>
        </div>
      )}
      {r.status === 'completed' && r.processing?.lastStage === 'skipped_short' && (
        <div role="note" className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
          <span>Short call: AI transcription and analysis were skipped because the recording is under the minimum duration threshold (0 AI tokens used).</span>
        </div>
      )}
      {analysis?.mock && <Badge tone="warning">Mock AI: these results are fake test data.</Badge>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><CardHeader><Info className="size-4 text-primary" /><CardTitle>Call Information</CardTitle></CardHeader><CardBody>
          <Row k="Agent" v={r.agentName} /><Row k="Contact" v={r.contactName} /><Row k="Phone" v={r.phoneNumber} /><Row k="Type" v={<Badge tone="info">{r.direction === 'in' ? 'In' : 'Out'}</Badge>} />
          <Row k="Duration" v={fmtDuration(r.duration)} /><Row k="Date" v={fmtDate(r.callDate)} /><Row k="Call status" v={r.callStatus ?? <StatusBadge status={r.status} />} /></CardBody></Card>
        <div className="min-w-0 space-y-4">
          <Card><CardHeader><Hash className="size-4 text-primary" /><CardTitle>Analysis</CardTitle></CardHeader><CardBody>
            <div className="flex justify-around"><ScoreRing size={64} value={analysis?.headline?.professional} label="Professional" /><ScoreRing size={64} value={analysis?.headline?.happiness} label="Happiness" /><ScoreRing size={64} value={analysis?.headline?.service} label="Service" /></div>
            {analysis && !hasHeadline && (
              <p className="mt-3 rounded-md border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                No headline scores were assigned because this recording has too little substantive agent-customer dialogue to score with verifiable quotes (see Performance reasoning below).
              </p>
            )}
            <p className="mt-3 text-[11px] text-muted-foreground">AI-generated assessment, not verified fact. A score is empty when the call gave too little evidence.</p></CardBody></Card>
          <Card><CardHeader><Volume2 className="size-4 text-primary" /><CardTitle>Recording</CardTitle></CardHeader><CardBody>{r.source === 'integration' ? <p className="text-xs text-muted-foreground">This call has no audio.</p> : <AudioPlayer recordingId={id} audioDeletedAt={r.audioDeletedAt} onTime={setT} />}</CardBody></Card>
        </div>
        <Card><CardBody className="space-y-5 pt-5">
          {analysis || summary ? (<>
            <div className="space-y-2"><div className="flex items-center gap-2"><span className="section-label">Sentiment</span><SentimentBadge value={analysis?.sentiment} /></div><p className="border-l-2 border-primary/40 pl-3 text-sm leading-relaxed">{summary?.overview ?? '—'}</p></div>
            {!!summary?.actionItems.length && <div><H icon={FileText}>Action Items</H><ul className="space-y-1 text-sm">{summary.actionItems.map((a) => <li key={a} className="flex gap-2"><span className="mt-1 size-3.5 shrink-0 rounded-full border-2 border-emerald-500" />{a}</li>)}</ul></div>}
            {!!summary?.keyHighlights.length && <div><H icon={Star}>Key Highlights</H><ul className="space-y-1 text-sm">{summary.keyHighlights.map((a) => <li key={a} className="flex gap-2"><Star className="mt-0.5 size-3.5 shrink-0 text-amber-400" aria-hidden />{a}</li>)}</ul></div>}
            {!!summary?.keywords.length && <div><H icon={Hash}>Keywords</H><Chips items={summary.keywords} /></div>}
            {!!analysis?.topics.length && <div><H icon={Hash}>Topics</H><Chips items={analysis.topics} /></div>}
            {analysis && <div className="grid grid-cols-2 gap-2 text-xs"><div><span className="section-label block">Intent</span>{analysis.customerIntent ?? '—'}</div><div><span className="section-label block">Resolution</span>{analysis.resolutionStatus?.replace(/_/g, ' ') ?? '—'}</div><div><span className="section-label block">Urgency</span>{analysis.urgency ?? '—'}</div><div><span className="section-label block">Call type</span>{analysis.callType ?? '—'}</div></div>}
            {!!analysis?.performanceScores.length && <details open={!hasHeadline} className="text-xs"><summary className="cursor-pointer font-medium">Performance reasoning (AI-generated)</summary><ul className="mt-2 space-y-2">{analysis.performanceScores.map((p) => <li key={p.dimension}><b className="capitalize">{p.dimension.replace(/_/g, ' ')}</b>: {p.score ?? 'insufficient evidence'}<br /><span className="text-muted-foreground">{p.reason}</span>{p.evidence.map((e) => <blockquote key={e.quote} className="mt-1 border-l-2 pl-2 italic text-muted-foreground">“{e.quote}”</blockquote>)}</li>)}</ul></details>}
          </>) : <EmptyState title={busy ? 'Analysis in progress' : 'No analysis available'} />}
        </CardBody></Card>
        <div ref={transcriptRef} className="flex min-w-0 flex-col"><Card className="flex flex-1 flex-col"><CardHeader className="flex-wrap justify-between"><div className="flex items-center gap-2"><FileText className="size-4 text-primary" /><CardTitle>Transcript</CardTitle>{transcript?.originalLanguage && <Badge tone="primary">{langName(transcript.originalLanguage)}</Badge>}</div>
          <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} />Sync</label></CardHeader>
          <CardBody className="flex-1 space-y-3">
            {transcript && <div className="flex flex-wrap items-center gap-2">
              <Select aria-label="Language" className="h-8 w-52 text-xs" value={lang} onChange={(e) => { const v = e.target.value; setLang(v); setSp(v ? { lang: v } : {}, { replace: true }); if (v && v !== transcript.originalLanguage && !data.translations.some((x) => x.targetLanguage === v)) translate.mutate(v); }}>
                <option value="">Spoken language{transcript.originalLanguage ? ` (${langName(transcript.originalLanguage)})` : ''} — Default</option>{LANGS.map(([c, n]) => <option key={c} value={c}>{n}{data.translations.some((x) => x.targetLanguage === c) ? ' ✓' : ''}</option>)}</Select>
              {translate.isPending && <span className="text-xs text-muted-foreground">Translating…</span>}
              {lang && lang !== transcript.originalLanguage && <Button size="sm" variant="ghost" loading={translate.isPending} onClick={() => translate.mutate(lang)}><Wand2 className="size-3.5" />Regenerate</Button>}
              <Button size="sm" variant="ghost" onClick={() => { void navigator.clipboard.writeText(plain); toast.success('Copied'); }}><Copy className="size-3.5" />Copy</Button>
              {r.status === 'completed' && !r.audioDeletedAt && r.source !== 'integration' && (
                <Button size="sm" variant="ghost" loading={reprocess.isPending} onClick={() => reprocess.mutate(true)}><RefreshCw className="size-3.5" />Re-transcribe</Button>
              )}
              <div className="ml-auto flex flex-wrap gap-1">{(['txt', 'pdf', 'docx'] as const).map((f) => <Button key={f} size="sm" variant="outline" loading={dl === f} onClick={() => { setDl(f); void download(`/reports/recordings/${id}/${f}${lang ? `?lang=${encodeURIComponent(lang)}` : ''}`, `report.${f}`).catch((e) => toast.error(e.message)).finally(() => setDl('')); }}><Download className="size-3.5" />{f.toUpperCase()}</Button>)}</div>
            </div>}
            {transcript ? <div className="max-h-[32rem] space-y-3 overflow-y-auto pr-1" aria-label="Transcript">
              {view.map((s, i) => { const right = sides.indexOf(s.speakerId ?? '') !== 0; const active = sync && transcript.timestampsAvailable && s.start !== undefined && s.end !== undefined && t >= s.start && t < s.end;
                return <div key={i} className={cn('flex flex-col', right ? 'items-end' : 'items-start')}><span className="mb-0.5 text-[10px] text-muted-foreground">{speaker(s.speakerId)}{s.start !== undefined && ` · ${fmtDuration(s.start)}`}</span>
                  <p className={cn('max-w-[85%] rounded-2xl px-3 py-2 text-sm text-white', right ? 'bg-primary' : 'bg-primary/80', active && 'ring-2 ring-amber-400')}>{s.text}</p></div>; })}
            </div> : <EmptyState title={busy ? 'Transcript in progress' : 'No transcript'} />}
          </CardBody></Card></div>
      </div>
      <Modal open={hist} onClose={() => setHist(false)} title="Call history for this number">
        {history.isLoading ? <PageLoader /> : history.data?.length ? <ul className="space-y-2 text-sm">{history.data.map((h) => <li key={h._id} className="flex items-center justify-between border-b pb-2"><Link className="text-primary hover:underline" onClick={() => setHist(false)} to={`/calls/${h._id}`}>{fmtDate(h.callDate)}</Link><span>{fmtDuration(h.duration)}</span><SentimentBadge value={h.sentiment} /></li>)}</ul> : <EmptyState title="No other calls" hint={r.phoneNumber ? undefined : 'This call has no phone number.'} />}
      </Modal>
      <Modal open={del} onClose={() => setDel(false)} title="Delete this call?" footer={<><Button variant="outline" onClick={() => setDel(false)}>Cancel</Button><Button variant="destructive" loading={remove.isPending} onClick={() => remove.mutate()}>Delete permanently</Button></>}>
        <p className="text-sm">The audio, transcript, translations, summary and analysis will be permanently deleted. Backups may keep copies until their retention window passes.</p>
      </Modal>
      {me?.user.role === 'admin' && <p className="text-[11px] text-muted-foreground">Report downloads are AI-assisted drafts. Review before sharing.</p>}
    </div>
  );
}
