import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, CheckCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { fmtDate } from '@/lib/utils';
import { Button } from './ui/button';

interface NotifItem {
  _id: string;
  recordingId?: string;
  type: 'processing_failed';
  title: string;
  message: string;
  readAt?: string | null;
  createdAt: string;
}

interface NotifResponse {
  items: NotifItem[];
  unreadCount: number;
}

async function fireBrowserNotification(title: string, body: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (window.Notification.permission !== 'granted') return;
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (reg?.showNotification) {
      await reg.showNotification(title, { body, icon: '/icon-192.png' });
      return;
    }
    new window.Notification(title, { body, icon: '/icon-192.png' });
  } catch { /* ignore notification errors in restricted contexts */ }
}

export function NotificationBell() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const boxRef = useRef<HTMLDivElement>(null);
  const announced = useRef<Set<string>>(new Set());
  const initialized = useRef(false);
  const [open, setOpen] = useState(false);
  const [perm, setPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? window.Notification.permission : 'unsupported',
  );

  const { data } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<NotifResponse>('/notifications'),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });

  const markRead = useMutation({
    mutationFn: (id: string) => api(`/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['notifications'] }),
  });

  const markAllRead = useMutation({
    mutationFn: () => api('/notifications/read-all', { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['notifications'] }),
  });

  useEffect(() => {
    const items = data?.items ?? [];
    if (!initialized.current) {
      initialized.current = true;
      const now = Date.now();
      for (const n of items) {
        announced.current.add(n._id);
        if (!n.readAt && now - new Date(n.createdAt).getTime() < 120_000) {
          toast.error(n.title, { description: n.message, duration: 8000 });
        }
      }
      return;
    }
    for (const n of items) {
      if (announced.current.has(n._id)) continue;
      announced.current.add(n._id);
      if (!n.readAt) {
        toast.error(n.title, { description: n.message, duration: 10_000 });
        void fireBrowserNotification(n.title, n.message);
      }
    }
  }, [data]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const requestPerm = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const next = await window.Notification.requestPermission();
    setPerm(next);
  };

  const unread = data?.unreadCount ?? 0;
  const items = data?.items ?? [];

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        aria-label={unread ? `Notifications (${unread} unread)` : 'Notifications'}
        onClick={() => setOpen((o) => !o)}
        className="relative rounded-md p-2 hover:bg-accent cursor-pointer"
      >
        <Bell className="size-4" />
        {unread > 0 && (
          <span className="absolute -top-0.5 -right-0.5 grid min-w-4 h-4 place-items-center rounded-full bg-destructive px-1 text-[10px] font-semibold text-white">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div role="dialog" aria-label="Notifications" className="glass-neo fixed right-3 top-16 z-50 w-[calc(100vw-1.5rem)] max-w-sm rounded-2xl p-3 sm:absolute sm:right-0 sm:top-full sm:mt-2 sm:w-80">
          <div className="mb-2 flex items-center justify-between gap-2 border-b pb-2">
            <span className="text-sm font-semibold">Notifications</span>
            {unread > 0 && (
              <button type="button" onClick={() => markAllRead.mutate()} className="flex items-center gap-1 text-xs text-primary hover:underline cursor-pointer">
                <CheckCheck className="size-3.5" />Mark all read
              </button>
            )}
          </div>

          {perm === 'default' && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-2.5 py-2 text-xs">
              <span>Enable browser alerts for failed calls</span>
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void requestPerm()}>Enable</Button>
            </div>
          )}

          <div className="max-h-72 space-y-1.5 overflow-y-auto">
            {items.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">No notifications yet.</p>
            ) : (
              items.map((n) => (
                <button
                  key={n._id}
                  type="button"
                  onClick={() => {
                    if (!n.readAt) markRead.mutate(n._id);
                    setOpen(false);
                    if (n.recordingId) nav(`/calls/${n.recordingId}`);
                  }}
                  className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent cursor-pointer ${!n.readAt ? 'bg-destructive/5 border border-destructive/20' : ''}`}
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block font-medium text-foreground">{n.title}</span>
                    <span className="block line-clamp-2 text-muted-foreground">{n.message}</span>
                    <span className="block text-[10px] text-muted-foreground">{fmtDate(n.createdAt)}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
