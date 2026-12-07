import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { fmtDate } from '@/lib/utils';
import { useApiMutation } from '@/hooks/useApiMutation';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardBody, EmptyState, ErrorNote, PageLoader, StatusBadge, Table, Td, Th } from '@/components/ui/primitives';

interface Q {
  counts: Record<'pending' | 'processing' | 'failed' | 'completed', number>;
  config?: { maxPerMin: number; intervalSec: number; maxRetries: number };
  driver?: 'mongo-fifo' | 'redis-bullmq' | 'inline';
  concurrency?: number;
  workerOnline?: boolean;
  redis?: boolean;
  items: { reference: string; status: string; attempts: number; error?: string; createdAt: string }[];
}

export default function QueuePage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['queue'], queryFn: () => api<Q>('/queue'), refetchInterval: 10_000 });
  const retry = useApiMutation<void, { requeued: number }>({
    path: '/queue/reprocess-failed',
    invalidate: ['queue'],
    onSuccess: (d) => import('sonner').then((m) => m.toast.success(`${d.requeued} calls re-queued`)),
  });
  if (isLoading || !data) return <PageLoader />;

  const driver = data.driver ?? (data.redis ? 'redis-bullmq' : 'inline');
  const concurrency = data.concurrency ?? 1;
  const workerOnline = data.workerOnline ?? (driver === 'inline');
  const label =
    driver === 'mongo-fifo'
      ? concurrency === 1
        ? 'MongoDB FIFO Queue (1-by-1)'
        : `MongoDB FIFO Queue (${concurrency} workers)`
      : driver === 'redis-bullmq'
        ? `BullMQ + Redis (${concurrency} workers)`
        : 'In-process queue (development only)';
  const tone = driver === 'inline' ? 'warning' : workerOnline ? 'success' : 'warning';

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <ErrorNote error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Queue</h2>
        <Badge tone={tone}>{label}</Badge>
        {driver !== 'inline' && !workerOnline && (
          <Badge tone="warning">Worker offline (no heartbeat in last 60s)</Badge>
        )}
        <span className="ml-auto text-xs text-muted-foreground">Refreshes every 10 s</span>
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {(['pending', 'processing', 'failed', 'completed'] as const).map((k) => (
          <Card key={k}>
            <CardBody className="pt-4">
              <p className="section-label capitalize">{k}</p>
              <p className="text-2xl font-semibold">{data.counts[k]}</p>
            </CardBody>
          </Card>
        ))}
      </div>
      <Card>
        <CardBody className="flex flex-wrap items-center justify-between gap-3 pt-5 text-sm">
          <span>
            {data.config
              ? `Concurrency ${concurrency} · up to ${data.config.maxRetries} retries`
              : `Concurrency ${concurrency}`}{' '}
            <span className="text-muted-foreground">(edit in Settings)</span>
          </span>
          <Button variant="outline" loading={retry.isPending} disabled={!data.counts.failed} onClick={() => retry.mutate()}>
            <RefreshCw className="size-4" />
            Reprocess Failed
          </Button>
        </CardBody>
      </Card>
      <Card>
        {!data.items.length ? (
          <EmptyState title="Queue is empty" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Reference</Th>
                <Th>Status</Th>
                <Th>Attempts</Th>
                <Th>Error</Th>
                <Th>Created</Th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((i) => (
                <tr key={i.reference + i.createdAt}>
                  <Td className="font-mono text-xs">{i.reference.slice(-8)}</Td>
                  <Td><StatusBadge status={i.status} /></Td>
                  <Td>{i.attempts}</Td>
                  <Td className="max-w-xs truncate text-xs text-destructive">{i.error ?? '—'}</Td>
                  <Td>{fmtDate(i.createdAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
