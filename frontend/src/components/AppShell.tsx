import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, CreditCard, FileText, Gauge, LayoutDashboard, ListChecks, LogOut, Menu, Moon, Phone, Plug, Settings, ShieldAlert, ShieldCheck, Sun, Upload, UserCog, Users, UsersRound, Building2, Cable } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useTheme } from '@/contexts/ThemeContext';
import { cn } from '@/lib/utils';
import { BrandLogo } from './BrandLogo';
import { InstallAppButton } from './InstallAppButton';
import { NotificationBell } from './NotificationBell';
import { Badge } from './ui/primitives';

const groups = [
  { label: '', items: [{ to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard }, { to: '/calls', label: 'Call Log', icon: Phone }, { to: '/upload', label: 'Upload', icon: Upload }, { to: '/integrations/mcp', label: 'MCP Setup', icon: Cable }] },
  { label: 'Core', items: [{ to: '/admin/core/templates', label: 'Templates', icon: FileText }] },
  { label: 'Admin', admin: true, items: [{ to: '/admin/dashboard', label: 'Admin Dashboard', icon: ShieldAlert }, { to: '/admin/settings', label: 'Settings', icon: Settings }, { to: '/integration', label: 'Integration', icon: Plug }, { to: '/admin/queue', label: 'Queue', icon: ListChecks }] },
  { label: 'Users', admin: true, items: [{ to: '/admin/users', label: 'Users', icon: Users }, { to: '/admin/user-groups', label: 'User Groups', icon: UsersRound }, { to: '/admin/privileges', label: 'Privileges', icon: ShieldCheck }] },
  { label: 'Organization', admin: true, items: [{ to: '/billing', label: 'Billing', icon: CreditCard }, { to: '/org-profile', label: 'Org Profile', icon: Building2 }] },
];
const titles: [string, string][] = [['/dashboard', 'Dashboard'], ['/calls/', 'Call Detail'], ['/calls', 'Call Log'], ['/upload', 'Upload'], ['/integrations/mcp', 'MCP Setup'], ['/admin/dashboard', 'Admin Dashboard'], ['/admin/core/templates', 'Templates'], ['/admin/settings', 'Settings'], ['/integration', 'Integration'], ['/admin/queue', 'Queue'], ['/admin/users', 'Users'], ['/admin/user-groups', 'User Groups'], ['/admin/privileges', 'Privileges'], ['/billing', 'Billing'], ['/org-profile', 'Org Profile'], ['/profile', 'Profile']];

function Nav({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { me } = useAuth();
  return (
    <nav className="flex-1 space-y-4 overflow-y-auto p-3" aria-label="Main">
      {groups.filter((g) => !g.admin || me?.user.role === 'admin').map((g) => (
        <div key={g.label} className="space-y-1">
          {g.label && !collapsed && <p className="section-label px-3 pb-1">{g.label}</p>}
          {g.items.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} onClick={onNavigate} title={label}
              className={({ isActive }) => cn('relative flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition-all hover:bg-sidebar-accent', isActive && 'glass-neo-sm font-medium text-primary before:absolute before:inset-y-2 before:left-0 before:w-1 before:rounded-r before:bg-primary')}>
              <Icon className="size-4 shrink-0" aria-hidden />{!collapsed && label}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}

export function AppShell() {
  const { me, logout } = useAuth(); const { theme, toggle } = useTheme(); const loc = useLocation();
  const qc = useQueryClient();
  const [collapsed, setCollapsed] = useState(false); const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    const syncOnReturn = () => {
      if (document.visibilityState === 'visible') {
        void Promise.all([
          qc.invalidateQueries({ queryKey: ['calls'] }),
          qc.invalidateQueries({ queryKey: ['call'] }),
          qc.invalidateQueries({ queryKey: ['dash'] }),
          qc.invalidateQueries({ queryKey: ['admin-dashboard'] }),
          qc.invalidateQueries({ queryKey: ['queue'] }),
          qc.invalidateQueries({ queryKey: ['notifications'] }),
        ]);
      }
    };
    document.addEventListener('visibilitychange', syncOnReturn);
    return () => document.removeEventListener('visibilitychange', syncOnReturn);
  }, [qc]);
  const title = titles.find(([p]) => loc.pathname.startsWith(p))?.[1] ?? '';
  const initials = (me?.user.name ?? '?').split(' ').map((s) => s[0]).join('').slice(0, 2).toUpperCase();
  const Brand = () => <BrandLogo collapsed={collapsed} size={34} />;

  const sidebar = (
    <>
      <div className="flex h-16 items-center justify-between border-b px-4"><Brand />
        <button aria-label="Collapse sidebar" onClick={() => setCollapsed((c) => !c)} className="hidden rounded-lg p-1 hover:bg-sidebar-accent md:block cursor-pointer"><ChevronLeft className={cn('size-4 transition-transform', collapsed && 'rotate-180')} /></button></div>
      <Nav collapsed={collapsed} onNavigate={() => setDrawer(false)} />
      <div className="space-y-1 border-t p-3">
        <InstallAppButton sidebar collapsed={collapsed} />
        <NavLink to="/profile" onClick={() => setDrawer(false)} className="flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-sidebar-accent">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-[#7B392D] to-[#A5513F] text-xs font-semibold text-[#FAF4EC] shadow-sm">{initials}</span>
          {!collapsed && <span className="min-w-0 text-xs"><span className="block truncate font-medium">{me?.user.name}</span><span className="block capitalize text-muted-foreground">{me?.user.role}</span></span>}
        </NavLink>
        <button onClick={() => void logout()} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm hover:bg-sidebar-accent cursor-pointer"><LogOut className="size-4" aria-hidden />{!collapsed && 'Sign out'}</button>
      </div>
    </>
  );
  return (
    <div className="min-h-dvh overflow-x-hidden">
      <aside className={cn('glass-neo fixed top-0 left-0 z-30 hidden h-dvh flex-col overflow-hidden rounded-none border-y-0 border-l-0 transition-[width] md:flex', collapsed ? 'w-16' : 'w-60')}>{sidebar}</aside>
      {drawer && <div className="fixed inset-0 z-40 md:hidden"><div className="fixed inset-0 bg-[#2E140F]/45 backdrop-blur-xs" onClick={() => setDrawer(false)} /><aside className="glass-neo absolute top-0 left-0 flex h-dvh w-64 flex-col rounded-none border-y-0 border-l-0">{sidebar}</aside></div>}
      <div className={cn('min-w-0 transition-[padding]', collapsed ? 'md:pl-16' : 'md:pl-60')}>
        <header className="glass-neo-sm sticky top-0 z-20 flex h-16 items-center gap-3 rounded-none border-x-0 border-t-0 px-4 md:px-6">
          <button aria-label="Open menu" className="rounded-lg p-2 hover:bg-accent md:hidden cursor-pointer" onClick={() => setDrawer(true)}><Menu className="size-5" /></button>
          <h1 className="text-base font-semibold">{title}</h1>
          <div className="ml-auto flex items-center gap-2">
            <span className="md:hidden"><InstallAppButton compact /></span>
            {me?.organization.trialDaysLeft != null && <Badge tone="primary" className="hidden sm:inline-flex">{(me.organization.plan ?? 'trial')} ({me.organization.trialDaysLeft} days left)</Badge>}
            <NotificationBell />
            <button aria-label="Toggle theme" onClick={toggle} className="glass-neo-sm rounded-lg p-2 hover:bg-accent cursor-pointer">{theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}</button>
            <NavLink to="/profile" aria-label="Profile" className="grid size-8 place-items-center rounded-full bg-gradient-to-br from-[#7B392D] to-[#A5513F] text-xs font-semibold text-[#FAF4EC] shadow-sm">{initials}</NavLink>
          </div>
        </header>
        <main className="p-4 pb-24 md:p-6 md:pb-6">
          {me?.user.mustChangePassword && (
            <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs">
              <span>You signed in with a temporary password. Please set your own password.</span>
              <NavLink to="/profile" className="font-medium text-primary underline">Change password</NavLink>
            </div>
          )}
          <Outlet />
        </main>
      </div>
      <nav aria-label="Mobile" className="glass-neo fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 rounded-none border-x-0 border-b-0 md:hidden">
        {[{ to: '/dashboard', l: 'Dashboard', i: Gauge }, { to: '/calls', l: 'Calls', i: Phone }, { to: '/upload', l: 'Upload', i: Upload }].map(({ to, l, i: I }) => (
          <NavLink key={to} to={to} className={({ isActive }) => cn('flex flex-col items-center gap-0.5 py-2 text-[11px]', isActive ? 'text-primary' : 'text-muted-foreground')}><I className="size-5" />{l}</NavLink>))}
        <button onClick={() => setDrawer(true)} className="flex flex-col items-center gap-0.5 py-2 text-[11px] text-muted-foreground cursor-pointer"><UserCog className="size-5" />More</button>
      </nav>
    </div>
  );
}
