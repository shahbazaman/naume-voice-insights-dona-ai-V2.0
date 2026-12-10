import { forwardRef, useId, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Inbox, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Card = ({ className, ...p }: HTMLAttributes<HTMLDivElement>) => <div className={cn('glass-neo min-w-0 rounded-2xl text-card-foreground', className)} {...p} />;
export const CardHeader = ({ className, ...p }: HTMLAttributes<HTMLDivElement>) => <div className={cn('flex items-center gap-2 px-5 pt-4', className)} {...p} />;
export const CardTitle = ({ className, ...p }: HTMLAttributes<HTMLHeadingElement>) => <h3 className={cn('text-sm font-semibold', className)} {...p} />;
export const CardBody = ({ className, ...p }: HTMLAttributes<HTMLDivElement>) => <div className={cn('px-5 pb-5 pt-3', className)} {...p} />;

const field = 'neo-inset h-9 w-full rounded-lg border px-3 text-sm placeholder:text-muted-foreground disabled:opacity-50 transition-shadow focus:outline-none';
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, r) => <input ref={r} className={cn(field, className)} {...p} />);
Input.displayName = 'Input';
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...p }, r) => <textarea ref={r} className={cn(field, 'h-auto min-h-24 py-2 font-mono text-xs', className)} {...p} />);
Textarea.displayName = 'Textarea';
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...p }, r) => <select ref={r} className={cn(field, 'pr-8', className)} {...p} />);
Select.displayName = 'Select';

/** Label + control + error, wired with ids for accessibility. */
export function Field({ label, hint, error, children, optional }: { label: string; hint?: string; error?: string; optional?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs font-medium">{label}{optional && <span className="ml-1 text-muted-foreground font-normal">(optional)</span>}</label>
      {children(id)}
      {hint && !error && <p className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

const tone = {
  neutral: 'bg-muted text-foreground', primary: 'bg-primary/10 text-primary border-primary/30', success: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  warning: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30', danger: 'bg-destructive/10 text-destructive border-destructive/30', info: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
};
export const Badge = ({ tone: t = 'neutral', className, ...p }: HTMLAttributes<HTMLSpanElement> & { tone?: keyof typeof tone }) =>
  <span className={cn('inline-flex items-center gap-1 rounded-full border border-transparent px-2 py-0.5 text-[11px] font-medium', tone[t], className)} {...p} />;

export function SentimentBadge({ value }: { value?: string | null }) {
  if (!value) return <span className="text-muted-foreground">—</span>;
  const t = value === 'positive' ? 'success' : value === 'negative' ? 'danger' : 'warning';
  return <Badge tone={t} className="capitalize">{value}</Badge>;
}
export function StatusBadge({ status }: { status: string }) {
  const t = status === 'completed' || status === 'active' ? 'success' : status === 'failed' || status === 'revoked' || status === 'disabled' ? 'danger' : status === 'invited' || status === 'inactive' ? 'neutral' : 'info';
  return <Badge tone={t}>{status.replace(/_/g, ' ')}</Badge>;
}

export const Spinner = ({ className }: { className?: string }) => <Loader2 aria-label="Loading" className={cn('size-5 animate-spin text-muted-foreground', className)} />;
export const PageLoader = () => <div className="flex h-64 items-center justify-center"><Spinner className="size-6" /></div>;
export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 py-12 text-center">
      <Inbox className="size-8 text-muted-foreground" aria-hidden /><p className="font-medium">{title}</p>
      {hint && <p className="max-w-sm text-xs text-muted-foreground">{hint}</p>}{action}
    </div>
  );
}
export const ErrorNote = ({ error }: { error: unknown }) => error ? <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{(error as Error).message}</div> : null;

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className={cn('neo-inset relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 cursor-pointer', checked ? 'bg-primary' : 'bg-muted')}>
      <span className={cn('absolute top-0.5 left-0.5 size-5 rounded-full bg-[#FAF4EC] shadow-md transition-transform', checked && 'translate-x-5')} />
    </button>
  );
}
export const Table = ({ className, ...p }: HTMLAttributes<HTMLTableElement>) => <div className="w-full max-w-full overflow-x-auto"><table className={cn('w-full text-left text-sm', className)} {...p} /></div>;
export const Th = ({ className, ...p }: HTMLAttributes<HTMLTableCellElement>) => <th scope="col" className={cn('section-label whitespace-nowrap border-b px-4 py-2.5 font-medium', className)} {...p} />;
export const Td = ({ className, ...p }: HTMLAttributes<HTMLTableCellElement>) => <td className={cn('border-b px-4 py-3 align-middle', className)} {...p} />;
