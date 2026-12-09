import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Copy, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { useAuth } from '@/contexts/AuthContext';
import { useApiMutation } from '@/hooks/useApiMutation';
import { formatCredentialsText, generateTempPassword } from '@/lib/tempPassword';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Badge, Card, EmptyState, ErrorNote, Field, Input, PageLoader, Select, StatusBadge, Table, Td, Th } from '@/components/ui/primitives';

export interface U { id: string; name: string; email: string; role: 'admin' | 'member'; status: string; privileges: string[]; agentName?: string; groupId?: string | null }
interface Lic { _id: string; code: string; deviceId?: string; userId?: string }
interface Quota { usedSeats?: number; maxUsers?: number | null; activeDevices?: number; unusedLicences?: number; maxDevices?: number | null }

export default function UsersPage() {
  const { me } = useAuth();
  const { data, isLoading, error } = useQuery({ queryKey: ['users'], queryFn: () => api<U[]>('/users') });
  const lic = useQuery({ queryKey: ['licences'], queryFn: () => api<Lic[]>('/licences') });
  const quota = useQuery({ queryKey: ['billing'], queryFn: () => api<Quota>('/billing') });
  const [open, setOpen] = useState(false); const [link, setLink] = useState<string | null>(null);
  const [creds, setCreds] = useState<{ email: string; password: string } | null>(null);
  const [f, setF] = useState({ email: '', name: '', role: 'member', mode: 'password', password: '' });
  const create = useApiMutation<typeof f, { inviteLink?: string }>({ path: '/users', invalidate: ['users', 'admin-dashboard', 'billing'], success: 'User created',
    body: (v) => ({ email: v.email, name: v.name || undefined, role: v.role, mode: v.mode, ...(v.mode === 'password' && { password: v.password, mustChangePassword: true }) }),
    onSuccess: (d, vars) => {
      setOpen(false);
      if (vars.mode === 'password') setCreds({ email: vars.email.trim(), password: vars.password });
      setF({ email: '', name: '', role: 'member', mode: 'password', password: '' });
      if (d.inviteLink) setLink(d.inviteLink);
    } });
  const del = useApiMutation<string>({ path: (id) => `/users/${id}`, method: 'DELETE', invalidate: ['users', 'admin-dashboard', 'billing'], success: 'User deleted' });
  const newLic = useApiMutation({ path: '/licences', invalidate: ['licences', 'billing'], success: 'Device licence created' });
  if (isLoading || !data) return <PageLoader />;
  const free = lic.data?.filter((l) => !l.deviceId) ?? [];
  const usedSeats = quota.data?.usedSeats ?? data.filter((u) => u.status !== 'disabled').length;
  const maxUsers = quota.data?.maxUsers ?? null;
  const seatFull = maxUsers != null && usedSeats >= maxUsers;
  const activeDevices = quota.data?.activeDevices ?? 0;
  const maxDevices = quota.data?.maxDevices ?? null;
  const deviceFull = maxDevices != null && activeDevices + free.length >= maxDevices;
  return (
    <div className="mx-auto max-w-5xl space-y-4"><ErrorNote error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">
          {data.length} users{maxUsers != null ? ` · ${usedSeats} / ${maxUsers} seats used` : ''}
        </span>
        {seatFull && <Badge tone="warning">Seat limit reached</Badge>}
        <Button className="ml-auto" disabled={seatFull} onClick={() => setOpen(true)}><Plus className="size-4" />Add User</Button>
      </div>
      {seatFull && <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">Maximum user limit ({maxUsers}) reached. Disable an inactive user or contact your administrator/provider to expand seats.</p>}
      <Card><Table><thead><tr><Th>Name</Th><Th>Email</Th><Th>Role</Th><Th>Status</Th><Th>Privileges</Th><Th>Actions</Th></tr></thead><tbody>
        {data.map((u) => <tr key={u.id}><Td className="font-medium">{u.name}</Td><Td>{u.email}</Td><Td><Badge tone={u.role === 'admin' ? 'primary' : 'neutral'} className="capitalize">{u.role}</Badge></Td><Td><StatusBadge status={u.status} /></Td>
          <Td className="max-w-xs text-xs text-muted-foreground">{u.role === 'admin' ? 'All' : u.privileges.length ? u.privileges.join(', ') : 'None'}</Td>
          <Td><div className="flex gap-1"><Link to={`/admin/users/${u.id}`} aria-label={`Edit ${u.name}`}><Button size="icon" variant="ghost"><Pencil className="size-4" /></Button></Link>
            {u.id !== me?.user.id && <Button size="icon" variant="ghost" aria-label={`Delete ${u.name}`} onClick={() => confirm(`Delete ${u.name}? Their sessions end immediately.`) && del.mutate(u.id)}><Trash2 className="size-4" /></Button>}</div></Td></tr>)}</tbody></Table>
        {!data.length && <EmptyState title="No users" />}</Card>
      <Card className="space-y-2 p-5"><div className="flex items-center justify-between gap-2"><div><p className="font-medium">Device licences</p><p className="text-xs text-muted-foreground">Codes for registering Android sync devices. {free.length} unused{maxDevices != null ? ` · ${activeDevices} / ${maxDevices} active devices` : ''}.</p></div><Button variant="outline" size="sm" disabled={deviceFull} loading={newLic.isPending} onClick={() => newLic.mutate()}>Generate licence</Button></div>
        {!!free.length && <div className="flex flex-wrap gap-2">{free.map((l) => <button key={l._id} className="rounded-md border px-2 py-1 font-mono text-xs hover:bg-accent cursor-pointer" onClick={() => { void navigator.clipboard.writeText(l.code); toast.success('Copied'); }}>{l.code}</button>)}</div>}</Card>
      <Modal open={open} onClose={() => setOpen(false)} title="Add user" footer={<><Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button loading={create.isPending} disabled={!f.email || (f.mode === 'password' && f.password.length < 10)} onClick={() => create.mutate(f)}>Add user</Button></>}>
        <Field label="Email">{(id) => <Input id={id} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />}</Field>
        <Field label="Name" optional>{(id) => <Input id={id} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
        <div className="grid grid-cols-2 gap-3"><Field label="Role">{(id) => <Select id={id} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option value="member">User</option><option value="admin">Admin</option></Select>}</Field>
          <Field label="Access">{(id) => <Select id={id} value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option value="password">Temporary password</option><option value="invite">Invite link</option></Select>}</Field></div>
        {f.mode === 'password' && <Field label="Temporary password" hint="At least 10 characters">{(id) => <div className="flex gap-1.5"><Input id={id} type="text" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /><Button type="button" variant="outline" size="sm" onClick={() => setF({ ...f, password: generateTempPassword() })}><RefreshCw className="size-3.5" />Generate</Button></div>}</Field>}</Modal>
      <Modal open={!!creds} onClose={() => setCreds(null)} title="Send temporary password privately" footer={<Button onClick={() => setCreds(null)}>Done</Button>}>
        <p className="text-sm">Send these credentials privately to the user. The password will not be shown again.</p>
        {creds && <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs">
          <div><span className="text-muted-foreground">Email:</span> <strong className="font-mono">{creds.email}</strong></div>
          <div><span className="text-muted-foreground">Temporary password:</span> <strong className="font-mono">{creds.password}</strong></div>
          <Button size="sm" variant="outline" className="w-full" onClick={() => { void navigator.clipboard.writeText(formatCredentialsText(creds.email, creds.password)); toast.success('Credentials copied'); }}><Copy className="size-3.5" />Copy sign-in message</Button>
        </div>}</Modal>
      <Modal open={!!link} onClose={() => setLink(null)} title="Send this invite link" footer={<Button onClick={() => setLink(null)}>Done</Button>}>
        <p className="text-sm">Email delivery is not configured, so send this single-use link (valid 30 minutes) yourself.</p><div className="flex gap-2"><code className="flex-1 break-all rounded bg-muted p-2 font-mono text-xs">{link}</code><Button size="icon" variant="outline" aria-label="Copy link" onClick={() => { void navigator.clipboard.writeText(link ?? ''); toast.success('Copied'); }}><Copy className="size-4" /></Button></div></Modal>
    </div>
  );
}
