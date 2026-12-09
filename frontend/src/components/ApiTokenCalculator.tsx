import { useMemo, useState } from 'react';
import { Calculator } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, Field, Input, Select } from '@/components/ui/primitives';

export interface AiUsageData {
  inputTokensUsed: number;
  outputTokensUsed: number;
  totalTokensUsed: number;
  recordingsProcessed: number;
  totalAudioSeconds: number;
  avgTokensPerCall: number;
  avgInputPerMin: number | null;
  avgOutputPerMin: number | null;
  totalAvailableTokens: number | null;
  tokensLeft: number | null;
  percentUsed: number | null;
  byStage: Record<'transcribe' | 'summarize' | 'analysis' | 'translation', { input: number; output: number; total: number }>;
}

const MODELS: { id: string; label: string; inPerM: number; outPerM: number }[] = [
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite ($0.25 / $1.50)', inPerM: 0.25, outPerM: 1.50 },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite ($0.30 / $2.50)', inPerM: 0.30, outPerM: 2.50 },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Legacy key only: $0.30 / $0.40)', inPerM: 0.30, outPerM: 0.40 },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Legacy key only: $1.00 / $2.50)', inPerM: 1.00, outPerM: 2.50 },
  { id: 'custom', label: 'Custom rates', inPerM: 0.30, outPerM: 2.50 },
];

const CURRENCIES: Record<string, { symbol: string; label: string; rateFromUsd: number }> = {
  INR: { symbol: '₹', label: 'INR (₹)', rateFromUsd: 92.75 },
  USD: { symbol: '$', label: 'USD ($)', rateFromUsd: 1 },
  EUR: { symbol: '€', label: 'EUR (€)', rateFromUsd: 0.92 },
  GBP: { symbol: '£', label: 'GBP (£)', rateFromUsd: 0.79 },
  AED: { symbol: 'AED ', label: 'AED', rateFromUsd: 3.67 },
};

const BASELINE_IN_PER_MIN = 2000;
const BASELINE_OUT_PER_MIN = 290;

const fmtNum = (n: number) => Math.round(n).toLocaleString();
const fmtMoney = (amt: number, symbol: string) =>
  `${symbol}${amt < 0.01 && amt > 0 ? amt.toFixed(4) : amt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function ApiTokenCalculator({ usage, defaultModel }: { usage?: AiUsageData; defaultModel?: string }) {
  const hasObserved = Boolean(usage?.avgInputPerMin && usage?.avgOutputPerMin);
  const initialModel = MODELS.find((m) => m.id === defaultModel) ?? MODELS[0];

  const [source, setSource] = useState<'observed' | 'baseline'>(hasObserved ? 'observed' : 'baseline');
  const [hours, setHours] = useState(0);
  const [minutes, setMinutes] = useState(10);
  const [seconds, setSeconds] = useState(0);
  const [calls, setCalls] = useState(1);
  const [modelId, setModelId] = useState(initialModel.id);
  const [inRate, setInRate] = useState(initialModel.inPerM);
  const [outRate, setOutRate] = useState(initialModel.outPerM);
  const [includeTranslation, setIncludeTranslation] = useState(false);
  const [includeTemplate, setIncludeTemplate] = useState(false);
  const [currency, setCurrency] = useState<string>('INR');
  const [fxRate, setFxRate] = useState<number>(CURRENCIES.INR.rateFromUsd);

  const onModelChange = (id: string) => {
    setModelId(id);
    const m = MODELS.find((x) => x.id === id);
    if (m && id !== 'custom') { setInRate(m.inPerM); setOutRate(m.outPerM); }
  };
  const onCurrencyChange = (c: string) => {
    setCurrency(c);
    setFxRate(CURRENCIES[c]?.rateFromUsd ?? 1);
  };
  const applyPreset = (h: number, m: number, s: number, n: number) => { setHours(h); setMinutes(m); setSeconds(s); setCalls(n); };

  const calc = useMemo(() => {
    const durMin = Math.max(0, hours * 60 + minutes + seconds / 60);
    const useObserved = source === 'observed' && hasObserved;
    const baseInPerMin = useObserved ? (usage!.avgInputPerMin ?? BASELINE_IN_PER_MIN) : BASELINE_IN_PER_MIN;
    const baseOutPerMin = useObserved ? (usage!.avgOutputPerMin ?? BASELINE_OUT_PER_MIN) : BASELINE_OUT_PER_MIN;

    let perCallIn = durMin * baseInPerMin + (includeTemplate ? 300 : 0);
    let perCallOut = durMin * baseOutPerMin;
    if (includeTranslation) {
      perCallIn += durMin * 450;
      perCallOut += durMin * 300;
    }
    const perCallTotal = perCallIn + perCallOut;
    const totalIn = perCallIn * Math.max(1, calls);
    const totalOut = perCallOut * Math.max(1, calls);
    const totalTokens = totalIn + totalOut;
    const usd = (totalIn * inRate + totalOut * outRate) / 1_000_000;
    const selectedCost = usd * fxRate;
    const inr = usd * CURRENCIES.INR.rateFromUsd;
    const eur = usd * CURRENCIES.EUR.rateFromUsd;
    const callsFit = usage?.tokensLeft != null && perCallTotal > 0 ? Math.floor(usage.tokensLeft / perCallTotal) : null;
    const exceedsBudget = usage?.tokensLeft != null ? totalTokens > usage.tokensLeft : false;
    return { durMin, useObserved, baseInPerMin, baseOutPerMin, perCallIn, perCallOut, perCallTotal, totalIn, totalOut, totalTokens, usd, selectedCost, inr, eur, callsFit, exceedsBudget };
  }, [hours, minutes, seconds, calls, source, hasObserved, usage, includeTranslation, includeTemplate, inRate, outRate, fxRate]);

  const curMeta = CURRENCIES[currency] ?? CURRENCIES.USD;

  return (
    <div className="space-y-4 rounded-lg border bg-muted/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Calculator className="size-4 text-primary" aria-hidden />
          <h4 className="text-sm font-semibold">API Token &amp; Cost Calculator</h4>
          <Badge tone={calc.useObserved ? 'success' : 'info'}>
            {calc.useObserved ? 'Org consumption rate' : 'Standard baseline'}
          </Badge>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" onClick={() => applyPreset(0, 5, 0, 1)}>5m × 1</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => applyPreset(0, 15, 0, 1)}>15m × 1</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => applyPreset(1, 0, 0, 1)}>1h × 1</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => applyPreset(0, 10, 0, 100)}>10m × 100</Button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Hours">{(id) => <Input id={id} type="number" min={0} max={999} value={hours} onChange={(e) => setHours(Math.max(0, Number(e.target.value)))} />}</Field>
        <Field label="Minutes">{(id) => <Input id={id} type="number" min={0} max={59} value={minutes} onChange={(e) => setMinutes(Math.max(0, Number(e.target.value)))} />}</Field>
        <Field label="Seconds">{(id) => <Input id={id} type="number" min={0} max={59} value={seconds} onChange={(e) => setSeconds(Math.max(0, Number(e.target.value)))} />}</Field>
        <Field label="Number of calls">{(id) => <Input id={id} type="number" min={1} max={100000} value={calls} onChange={(e) => setCalls(Math.max(1, Number(e.target.value)))} />}</Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="AI Model">
          {(id) => (
            <Select id={id} value={modelId} onChange={(e) => onModelChange(e.target.value)}>
              {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Input rate ($ / 1M tok)">
          {(id) => <Input id={id} type="number" min={0} step="0.01" value={inRate} onChange={(e) => { setModelId('custom'); setInRate(Math.max(0, Number(e.target.value))); }} />}
        </Field>
        <Field label="Output rate ($ / 1M tok)">
          {(id) => <Input id={id} type="number" min={0} step="0.01" value={outRate} onChange={(e) => { setModelId('custom'); setOutRate(Math.max(0, Number(e.target.value))); }} />}
        </Field>
        <Field label="Consumption basis">
          {(id) => (
            <Select id={id} value={source} onChange={(e) => setSource(e.target.value as 'observed' | 'baseline')}>
              <option value="observed" disabled={!hasObserved}>
                {hasObserved ? `Your org avg (${usage!.avgInputPerMin}/${usage!.avgOutputPerMin} tok/min)` : 'Your org avg (no calls yet)'}
              </option>
              <option value="baseline">Standard baseline ({BASELINE_IN_PER_MIN}/{BASELINE_OUT_PER_MIN} tok/min)</option>
            </Select>
          )}
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Currency">
          {(id) => (
            <Select id={id} value={currency} onChange={(e) => onCurrencyChange(e.target.value)}>
              {Object.entries(CURRENCIES).map(([code, meta]) => <option key={code} value={code}>{meta.label}</option>)}
            </Select>
          )}
        </Field>
        <Field label={`FX rate (1 USD = ${currency})`}>
          {(id) => <Input id={id} type="number" min={0.01} step="0.01" value={fxRate} onChange={(e) => setFxRate(Math.max(0.0001, Number(e.target.value)))} />}
        </Field>
        <div className="flex flex-col justify-end gap-1.5 text-xs sm:col-span-2">
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeTranslation} onChange={(e) => setIncludeTranslation(e.target.checked)} />Include auto-translation (+750 tok/min est.)</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={includeTemplate} onChange={(e) => setIncludeTemplate(e.target.checked)} />Include enhancement template (+300 input tok/call)</label>
        </div>
      </div>

      <div className="grid gap-3 rounded-lg border bg-card p-3 sm:grid-cols-3">
        <div>
          <p className="text-[11px] text-muted-foreground">Estimated Tokens ({calls} {calls === 1 ? 'call' : 'calls'})</p>
          <p className="mt-0.5 text-lg font-semibold">{fmtNum(calc.totalTokens)}</p>
          <p className="text-[11px] text-muted-foreground">In: {fmtNum(calc.totalIn)} · Out: {fmtNum(calc.totalOut)}</p>
          {calls > 1 && <p className="text-[11px] text-muted-foreground">Per call: {fmtNum(calc.perCallTotal)} tok</p>}
        </div>
        <div>
          <p className="text-[11px] text-muted-foreground">Estimated Price ({currency})</p>
          <p className="mt-0.5 text-lg font-semibold text-primary">{fmtMoney(calc.selectedCost, curMeta.symbol)}</p>
          <p className="text-[11px] text-muted-foreground">
            USD: {fmtMoney(calc.usd, '$')} · INR: {fmtMoney(calc.inr, '₹')} · EUR: {fmtMoney(calc.eur, '€')}
          </p>
        </div>
        <div>
          <p className="text-[11px] text-muted-foreground">Per Call &amp; Budget Impact</p>
          <p className="mt-0.5 text-sm font-medium">{fmtMoney(calc.selectedCost / Math.max(1, calls), curMeta.symbol)} / call</p>
          {calc.callsFit != null ? (
            <p className={`text-[11px] ${calc.exceedsBudget ? 'text-destructive font-medium' : 'text-muted-foreground'}`}>
              {calc.exceedsBudget ? 'Exceeds remaining token budget' : `~${calc.callsFit.toLocaleString()} similar calls fit in tokens left`}
            </p>
          ) : (
            <p className="text-[11px] text-muted-foreground">Set a token budget above to see remaining call capacity.</p>
          )}
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Reference model prices and FX rates are editable estimates; check Google AI Studio pricing for your exact plan/tier.
      </p>
    </div>
  );
}
