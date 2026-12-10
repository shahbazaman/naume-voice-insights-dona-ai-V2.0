import { useEffect, useState } from 'react';
import { Download, Share, PlusSquare, Smartphone } from 'lucide-react';
import { brand } from '@/config/brand';
import { Button } from './ui/button';
import { Modal } from './ui/modal';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
  });
}

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const mql = typeof window.matchMedia === 'function' ? window.matchMedia('(display-mode: standalone)').matches : false;
  return Boolean(mql || (window.navigator as { standalone?: boolean }).standalone);
}

function isIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const ios = /iP(ad|hone|od)/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && !/CriOS|FxiOS|EdgiOS/i.test(ua);
}

function isChromiumInstallableBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|Chrome|Edg/i.test(navigator.userAgent);
}

export function InstallAppButton({ compact = false, sidebar = false, collapsed = false }: { compact?: boolean; sidebar?: boolean; collapsed?: boolean }) {
  const [, setTick] = useState(0);
  const [iosOpen, setIosOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    const fn = () => setTick((n) => n + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);

  if (isStandaloneMode()) return null;

  const canPrompt = Boolean(deferredPrompt);
  const ios = isIosSafari();
  const showFallbackHelp = !canPrompt && !ios && isChromiumInstallableBrowser();

  if (!canPrompt && !ios && !showFallbackHelp) return null;

  const handleClick = async () => {
    if (deferredPrompt) {
      const p = deferredPrompt;
      deferredPrompt = null;
      notify();
      await p.prompt();
      await p.userChoice.catch(() => undefined);
      return;
    }
    if (ios) setIosOpen(true);
    else setHelpOpen(true);
  };

  const label = ios ? 'Add to Home Screen' : 'Install App';

  return (
    <>
      {sidebar ? (
        <button type="button" onClick={() => void handleClick()} title={label}
          className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm text-primary hover:bg-sidebar-accent cursor-pointer">
          <Download className="size-4 shrink-0" aria-hidden />
          {!collapsed && <span className="truncate font-medium">{label}</span>}
        </button>
      ) : (
        <Button type="button" variant="outline" size={compact ? 'sm' : 'default'} onClick={() => void handleClick()} className={compact ? 'h-8 gap-1.5 text-xs' : 'w-full gap-2'}>
          <Smartphone className="size-3.5" aria-hidden />
          <span>{label}</span>
        </Button>
      )}

      <Modal open={iosOpen} onClose={() => setIosOpen(false)} title={`Add ${brand.name} to Home Screen`}
        footer={<Button onClick={() => setIosOpen(false)}>Done</Button>}>
        <ol className="space-y-3 text-sm">
          <li className="flex items-start gap-2.5"><Share className="mt-0.5 size-4 shrink-0 text-primary" /><span>Tap the <strong>Share</strong> button in Safari&apos;s toolbar.</span></li>
          <li className="flex items-start gap-2.5"><PlusSquare className="mt-0.5 size-4 shrink-0 text-primary" /><span>Scroll down and tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</span></li>
        </ol>
      </Modal>

      <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title={`Install ${brand.name} as an App`}
        footer={<Button onClick={() => setHelpOpen(false)}>Got it</Button>}>
        <p className="text-sm text-muted-foreground">
          Open your browser menu (<strong>⋮</strong> on Android Chrome or the install icon in the desktop address bar) and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.
        </p>
      </Modal>
    </>
  );
}
