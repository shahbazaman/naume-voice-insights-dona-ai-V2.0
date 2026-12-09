import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Ban, CheckCircle2, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, Users } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { useAuth } from '@/contexts/AuthContext';
import { useApiMutation } from '@/hooks/useApiMutation';
import { formatCredentialsText, generateTempPassword } from '@/lib/tempPassword';
import { fmtDate, fmtTalk } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Badge, Card, CardBody, EmptyState, ErrorNote, Field, Input, PageLoader, Select, StatusBadge, Table, Td, Th } from '@/components/ui/primitives';

interface DashboardUser {
  id: string; name: string; email: string; phone?: string; role: 'admin' | 'member';
  status: 'active' | 'invited' | 'disabled'; privileges: string[];
  agentName?: string | null; groupId?: string | null; groupName?: string | null;
  mustChangePassword: boolean; lastLoginAt: string | null; isLocked: boolean;
  failedLogins: number; createdAt: string | null;
  recordingsCount: number; completedCount: number; failedCount: number;
  totalDurationSeconds: number; lastUploadAt: string | null;
  activeSessions: number; devicesCount: number;
}
interface AdminDashboardData {
  summary: {
    totalUsers: number; activeUsers: number; invitedUsers: number; disabledUsers: number;
    usedSeats?: number; maxUsers?: number | null; activeDevices?: number; maxDevices?: number | null;
    lockedUsers: number; adminCount: number; mustChangePasswordCount: number;
    totalRecordings: number; totalDurationSeconds: number;
  };
  users: DashboardUser[];
}
interface GroupItem { _id: string; name: string }

const EMPTY_FORM = () => ({ email: '', name: '', role: 'member' as 'admin' | 'member', agentName: '', groupId: '', password: generateTempPassword(), mustChangePassword: true });

export default function AdminDashboardPage() {
  const { me } = useAuth();
  const { data, isLoading, error } = useQuery({
    queryKey: ['admin-dashboard'],
    queryFn: () => api<AdminDashboardData>('/admin/dashboard'),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });
  const groups = useQuery({ queryKey: ['groups'], queryFn: () => api<GroupItem[]>('/user-groups') });

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'disabled' | 'temp'>('all');
  const [addOpen, setAddOpen] = useState(false);
  const [showPw, setShowPw] = useState(true);
  const [form, setForm] = useState(EMPTY_FORM);
  const [tempTarget, setTempTarget] = useState<DashboardUser | null>(null);
  const [tempPw, setTempPw] = useState('');
  const [tempMustChange, setTempMustChange] = useState(true);
  const [credentials, setCredentials] = useState<{ email: string; password: string } | null>(null);

  const createUser = useApiMutation<typeof form>({
    path: '/users',
    invalidate: ['admin-dashboard', 'users'],
    success: 'User added with temporary password',
    body: (v) => ({
      email: v.email, name: v.name || undefined, role: v.role, mode: 'password', password: v.password,
      mustChangePassword: v.mustChangePassword, agentName: v.agentName || undefined, groupId: v.groupId || null,
    }),
    onSuccess: (_res, vars) => {
      setCredentials({ email: vars.email.trim(), password: vars.password });
      setAddOpen(false);
      setForm(EMPTY_FORM());
    },
  });

  const assignTempPw = useApiMutation<{ id: string; password: string; mustChangePassword: boolean }>({
    path: (v) => `/users/${v.id}/temporary-password`,
    invalidate: ['admin-dashboard', 'users'],
    success: 'Temporary password assigned',
    body: (v) => ({ password: v.password, mustChangePassword: v.mustChangePassword }),
    onSuccess: (_res, vars) => {
      if (tempTarget) setCredentials({ email: tempTarget.email, password: vars.password });
      setTempTarget(null);
      setTempPw('');
    },
  });

  const toggleStatus = useApiMutation<{ id: string; status: 'active' | 'disabled' }>({
    path: (v) => `/users/${v.id}`,
    method: 'PATCH',
    invalidate: ['admin-dashboard', 'users'],
    success: 'User status updated',
    body: (v) => ({ status: v.status }),
  });

  const delUser = useApiMutation<string>({
    path: (id) => `/users/${id}`,
    method: 'DELETE',
    invalidate: ['admin-dashboard', 'users'],
    success: 'User deleted',
  });

  const filtered = useMemo(() => {
    const list = data?.users ?? [];
    const q = search.trim().toLowerCase();
    return list.filter((u) => {
      if (filter === 'active' && u.status !== 'active') return false;
      if (filter === 'disabled' && u.status !== 'disabled') return false;
      if (filter === 'temp' && !u.mustChangePassword) return false;
      if (!q) return true;
      return [u.name, u.email, u.agentName ?? '', u.groupName ?? ''].some((s) => s.toLowerCase().includes(q));
    });
  }, [data?.users, search, filter]);

  if (isLoading || !data) return <PageLoader />;
  const s = data.summary;
  const maxUsers = s.maxUsers ?? null;
  const usedSeats = s.usedSeats ?? s.activeUsers + s.invitedUsers;
  const seatFull = maxUsers != null && usedSeats >= maxUsers;
  const copy = (text: string, label = 'Copied') => { void navigator.clipboard.writeText(text); toast.success(label); };

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <ErrorNote error={error} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Admin User Control</h2>
          <p className="text-xs text-muted-foreground">Private workspace user directory. Only admins can add users and issue temporary passwords.</p>
        </div>
        <Button disabled={seatFull} onClick={() => { setForm(EMPTY_FORM()); setShowPw(true); setAddOpen(true); }}>
          <Plus className="size-4" />{seatFull ? `Seat Limit Reached (${usedSeats}/${maxUsers})` : 'Add User & Temp Password'}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card><CardBody className="pt-4"><p className="text-xs text-muted-foreground">Total Users</p><p className="mt-1 text-2xl font-semibold">{s.totalUsers}</p><p className="mt-1 text-xs text-muted-foreground">{s.activeUsers} active · {s.disabledUsers} disabled{maxUsers != null ? ` · ${usedSeats}/${maxUsers} seats` : ''}</p></CardBody></Card>
        <Card><CardBody className="pt-4"><p className="text-xs text-muted-foreground">Admins &amp; Security</p><p className="mt-1 text-2xl font-semibold">{s.adminCount}</p><p className="mt-1 text-xs text-muted-foreground">{s.lockedUsers} locked · {s.invitedUsers} invited</p></CardBody></Card>
        <Card><CardBody className="pt-4"><p className="text-xs text-muted-foreground">Temp Passwords Pending</p><p className="mt-1 text-2xl font-semibold">{s.mustChangePasswordCount}</p><p className="mt-1 text-xs text-muted-foreground">Waiting for user password update</p></CardBody></Card>
        <Card><CardBody className="pt-4"><p className="text-xs text-muted-foreground">Org Recordings</p><p className="mt-1 text-2xl font-semibold">{s.totalRecordings}</p><p className="mt-1 text-xs text-muted-foreground">{fmtTalk(s.totalDurationSeconds)} total call time</p></CardBody></Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-56 max-w-sm">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input placeholder="Search name, email, agent, group..." className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Select className="w-44" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Filter users">
          <option value="all">All users ({s.totalUsers})</option>
          <option value="active">Active ({s.activeUsers})</option>
          <option value="disabled">Disabled ({s.disabledUsers})</option>
          <option value="temp">Temp password ({s.mustChangePasswordCount})</option>
        </Select>
      </div>

      <Card>
        <Table>
          <thead>
            <tr>
              <Th>User</Th><Th>Role &amp; Group</Th><Th>Status</Th><Th>Recordings</Th>
              <Th>Talk Time</Th><Th>Sessions / Devices</Th><Th>Last Login</Th><Th>Actions</Th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((u) => (
              <tr key={u.id}>
                <Td>
                  <div className="font-medium">{u.name}</div>
                  <div className="text-xs text-muted-foreground">{u.email}</div>
                  {u.agentName && u.agentName !== u.name && <div className="text-[11px] text-muted-foreground">Agent: {u.agentName}</div>}
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={u.role === 'admin' ? 'primary' : 'neutral'} className="capitalize">
                      {u.role === 'admin' ? <><ShieldCheck className="size-3" />admin</> : <><Users className="size-3" />user</>}
                    </Badge>
                    {u.groupName && <Badge tone="info">{u.groupName}</Badge>}
                  </div>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    {u.role === 'admin' ? 'All privileges' : u.privileges.length ? `${u.privileges.length} privileges` : 'Standard access'}
                  </div>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1">
                    <StatusBadge status={u.status} />
                    {u.mustChangePassword && <Badge tone="warning">Temp PW</Badge>}
                    {u.isLocked && <Badge tone="danger">Locked</Badge>}
                  </div>
                </Td>
                <Td>
                  <div className="font-medium">{u.recordingsCount}</div>
                  {u.recordingsCount > 0 && <div className="text-[11px] text-muted-foreground">{u.completedCount} done · {u.failedCount} failed</div>}
                </Td>
                <Td>{fmtTalk(u.totalDurationSeconds)}</Td>
                <Td>
                  <div className="text-xs">{u.activeSessions} sessions</div>
                  <div className="text-[11px] text-muted-foreground">{u.devicesCount} devices</div>
                </Td>
                <Td>
                  <div className="text-xs">{fmtDate(u.lastLoginAt)}</div>
                  <div className="text-[11px] text-muted-foreground">Joined {fmtDate(u.createdAt)}</div>
                </Td>
                <Td>
                  <div className="flex items-center gap-1">
                    <Button size="icon" variant="ghost" title="Assign temporary password" aria-label={`Assign temporary password for ${u.name}`}
                      onClick={() => { setTempTarget(u); setTempPw(generateTempPassword()); setTempMustChange(true); }}>
                      <KeyRound className="size-4" />
                    </Button>
                    <Link to={`/admin/users/${u.id}`} aria-label={`Edit ${u.name}`} title="Edit user">
                      <Button size="icon" variant="ghost"><Pencil className="size-4" /></Button>
                    </Link>
                    {u.id !== me?.user.id && (
                      <>
                        <Button size="icon" variant="ghost"
                          title={u.status === 'disabled' ? 'Enable user' : 'Disable user'}
                          aria-label={u.status === 'disabled' ? `Enable ${u.name}` : `Disable ${u.name}`}
                          onClick={() => toggleStatus.mutate({ id: u.id, status: u.status === 'disabled' ? 'active' : 'disabled' })}>
                          {u.status === 'disabled' ? <CheckCircle2 className="size-4 text-emerald-600" /> : <Ban className="size-4 text-amber-600" />}
                        </Button>
                        <Button size="icon" variant="ghost" title="Delete user" aria-label={`Delete ${u.name}`}
                          onClick={() => confirm(`Delete ${u.name}? Their sessions end immediately.`) && delUser.mutate(u.id)}>
                          <Trash2 className="size-4" />
                        </Button>
                      </>
                    )}
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
        {!filtered.length && <EmptyState title="No matching users" hint="Adjust your search or add a new user with a temporary password." />}
      </Card>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add user & assign temporary password"
        footer={<><Button variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button><Button loading={createUser.isPending} disabled={!form.email.trim() || form.password.length < 10} onClick={() => createUser.mutate(form)}>Create user</Button></>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Email">{(id) => <Input id={id} type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}</Field>
          <Field label="Full name" optional>{(id) => <Input id={id} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
          <Field label="Role">{(id) => <Select id={id} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as 'admin' | 'member' })}><option value="member">User</option><option value="admin">Admin</option></Select>}</Field>
          <Field label="Group" optional>{(id) => <Select id={id} value={form.groupId} onChange={(e) => setForm({ ...form, groupId: e.target.value })}><option value="">No group</option>{groups.data?.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</Select>}</Field>
        </div>
        <Field label="Agent name" optional hint="Calls matching this agent name are mapped to this user">
          {(id) => <Input id={id} value={form.agentName} onChange={(e) => setForm({ ...form, agentName: e.target.value })} />}
        </Field>
        <Field label="Temporary password" hint="At least 10 characters. Share this privately with the user.">
          {(id) => (
            <div className="flex gap-1.5">
              <Input id={id} type={showPw ? 'text' : 'password'} autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              <Button type="button" size="icon" variant="outline" aria-label={showPw ? 'Hide password' : 'Show password'} onClick={() => setShowPw((v) => !v)}>
                {showPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setForm({ ...form, password: generateTempPassword() })}>
                <RefreshCw className="size-3.5" />Generate
              </Button>
            </div>
          )}
        </Field>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={form.mustChangePassword} onChange={(e) => setForm({ ...form, mustChangePassword: e.target.checked })} />
          <span>Remind user to change this temporary password after signing in</span>
        </label>
      </Modal>

      <Modal open={!!tempTarget} onClose={() => setTempTarget(null)} title={`Assign temporary password${tempTarget ? ` — ${tempTarget.name}` : ''}`}
        footer={<><Button variant="outline" onClick={() => setTempTarget(null)}>Cancel</Button><Button loading={assignTempPw.isPending} disabled={tempPw.length < 10 || !tempTarget} onClick={() => tempTarget && assignTempPw.mutate({ id: tempTarget.id, password: tempPw, mustChangePassword: tempMustChange })}>Save temporary password</Button></>}>
        <p className="text-xs text-muted-foreground">Setting a temporary password activates the account, clears any login lock, and signs the user out of existing sessions.</p>
        <Field label="Temporary password" hint="At least 10 characters">
          {(id) => (
            <div className="flex gap-1.5">
              <Input id={id} type="text" autoComplete="new-password" value={tempPw} onChange={(e) => setTempPw(e.target.value)} />
              <Button type="button" variant="outline" size="sm" onClick={() => setTempPw(generateTempPassword())}>
                <RefreshCw className="size-3.5" />Generate
              </Button>
            </div>
          )}
        </Field>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={tempMustChange} onChange={(e) => setTempMustChange(e.target.checked)} />
          <span>Remind user to change this temporary password after signing in</span>
        </label>
      </Modal>

      <Modal open={!!credentials} onClose={() => setCredentials(null)} title="Send temporary password privately"
        footer={<Button onClick={() => setCredentials(null)}>Done</Button>}>
        <p className="text-sm">Copy these credentials and send them privately to the user. The password is hashed on the server and will not be shown again.</p>
        {credentials && (
          <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span><span className="text-muted-foreground">Email:</span> <strong className="font-mono">{credentials.email}</strong></span>
              <Button size="sm" variant="ghost" onClick={() => copy(credentials.email, 'Email copied')}><Copy className="size-3.5" /></Button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span><span className="text-muted-foreground">Temporary password:</span> <strong className="font-mono">{credentials.password}</strong></span>
              <Button size="sm" variant="ghost" onClick={() => copy(credentials.password, 'Password copied')}><Copy className="size-3.5" /></Button>
            </div>
            <Button className="w-full" variant="outline" size="sm" onClick={() => copy(formatCredentialsText(credentials.email, credentials.password), 'Credentials copied')}>
              <Copy className="size-3.5" />Copy full sign-in message
            </Button>
          </div>
        )}
      </Modal>
    </div>
  );
}
