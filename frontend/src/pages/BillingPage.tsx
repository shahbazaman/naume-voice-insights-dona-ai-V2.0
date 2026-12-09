import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Badge, Card, CardBody, EmptyState, ErrorNote, PageLoader } from '@/components/ui/primitives';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface B { organization: { name: string; slug: string }; plan: string; seats: number; usedSeats?: number; maxUsers?: number | null; activeDevices?: number; maxDevices?: number | null; trialEndsAt?: string; plans: { id: string; name: string; priceLabel: string }[]; paymentsEnabled: boolean; note: string }
export default function BillingPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['billing'], queryFn: () => api<B>('/billing') });
  const [tab, setTab] = useState('Plans');
  if (isLoading || !data) return <PageLoader />;
  const days = data.trialEndsAt ? Math.max(0, Math.ceil((+new Date(data.trialEndsAt) - Date.now()) / 86_400_000)) : null;
  return (
    <div className="mx-auto max-w-4xl space-y-4"><ErrorNote error={error} />
      <Card><CardBody className="flex flex-wrap items-center gap-3 pt-5"><div><p className="text-lg font-semibold">{data.organization.name}</p><p className="text-xs text-muted-foreground">{data.organization.slug}</p></div><Badge tone="success">active</Badge></CardBody></Card>
      <Card><CardBody className="space-y-1 pt-5"><p className="font-medium capitalize">{data.plan} plan</p>{days !== null && <p className="text-sm text-muted-foreground">You're on a free trial: {days} days left.</p>}<p className="text-xs text-muted-foreground">{data.maxUsers != null ? `${data.usedSeats ?? 0} / ${data.maxUsers} user seats used` : `${data.seats} seats`}{data.maxDevices != null ? ` · ${data.activeDevices ?? 0} / ${data.maxDevices} active Android devices` : ''}</p></CardBody></Card>
      <div role="tablist" className="inline-flex rounded-lg border p-0.5">{['Plans', 'Invoices', 'Receipts'].map((t) => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={cn('rounded-md px-4 py-1.5 text-xs cursor-pointer', tab === t && 'bg-primary text-primary-foreground')}>{t}</button>)}</div>
      {tab === 'Plans' ? <div className="grid gap-4 sm:grid-cols-2">{data.plans.map((p) => <Card key={p.id}><CardBody className="space-y-2 pt-5"><p className="font-semibold">{p.name}</p><p className="text-sm text-muted-foreground">{p.priceLabel}</p>{p.id === data.plan ? <Badge tone="primary">Current plan</Badge> : <Button variant="outline" disabled>Subscribe</Button>}</CardBody></Card>)}</div> : <Card><EmptyState title={`No ${tab.toLowerCase()} yet`} /></Card>}
      <p className="text-xs text-muted-foreground">{data.note}</p></div>
  );
}
