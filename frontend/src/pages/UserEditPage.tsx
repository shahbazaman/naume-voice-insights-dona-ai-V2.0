import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { api } from '@/lib/api';
import { useApiMutation } from '@/hooks/useApiMutation';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle, ErrorNote, Field, Input, PageLoader, Select } from '@/components/ui/primitives';
import type { U } from './UsersPage';

interface Grp { _id: string; name: string }
export default function UserEditPage() {
  const { id = '' } = useParams();
  const user = useQuery({ queryKey: ['user', id], queryFn: () => api<U>(`/users/${id}`) });
  const groups = useQuery({ queryKey: ['groups'], queryFn: () => api<Grp[]>('/user-groups') });
  const [f, setF] = useState<{ name: string; role: string; status: string; agentName: string; groupId: string } | null>(null); const [link, setLink] = useState('');
  useEffect(() => { const u = user.data; if (u) setF({ name: u.name, role: u.role, status: u.status === 'invited' ? 'active' : u.status, agentName: u.agentName ?? '', groupId: u.groupId ?? '' }); }, [user.data]);
  const save = useApiMutation<NonNullable<typeof f>>({ path: `/users/${id}`, method: 'PATCH', invalidate: ['users', 'user', 'admin-dashboard', 'billing'], success: 'User saved', body: (v) => ({ name: v.name, role: v.role, status: v.status, agentName: v.agentName || undefined, groupId: v.groupId || null }) });
  const reset = useApiMutation<void, { resetLink: string }>({ path: `/users/${id}/send-reset`, onSuccess: (d) => setLink(d.resetLink) });
  if (user.isLoading || !f) return <PageLoader />;
  return (
    <div className="mx-auto max-w-2xl space-y-4"><ErrorNote error={user.error} /><Link to="/admin/users"><Button variant="ghost" size="sm"><ArrowLeft className="size-4" />Users</Button></Link>
      <Card><CardHeader><CardTitle>Basic info</CardTitle></CardHeader><CardBody className="grid gap-3 sm:grid-cols-2">
        <Field label="Name">{(i) => <Input id={i} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
        <Field label="Email">{(i) => <Input id={i} value={user.data?.email} disabled />}</Field>
        <Field label="Agent name" hint="Calls with this agent name are mapped to this user" optional>{(i) => <Input id={i} value={f.agentName} onChange={(e) => setF({ ...f, agentName: e.target.value })} />}</Field>
        <Field label="Group">{(i) => <Select id={i} value={f.groupId} onChange={(e) => setF({ ...f, groupId: e.target.value })}><option value="">No group</option>{groups.data?.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</Select>}</Field>
        <Field label="Role">{(i) => <Select id={i} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option value="member">User</option><option value="admin">Admin</option></Select>}</Field>
        <Field label="Status">{(i) => <Select id={i} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="active">Active</option><option value="disabled">Disabled</option></Select>}</Field>
        <div className="flex gap-2 sm:col-span-2"><Button loading={save.isPending} onClick={() => save.mutate(f)}>Save</Button><Button variant="outline" loading={reset.isPending} onClick={() => reset.mutate()}>Create password reset link</Button></div>
        {link && <p className="break-all rounded bg-muted p-2 text-xs sm:col-span-2">Single-use link (send it yourself): {link}</p>}</CardBody></Card>
      <p className="text-xs text-muted-foreground">Privileges are edited on the <Link className="text-primary underline" to={`/admin/privileges/${id}`}>Privileges page</Link>. Changing role or disabling a user signs them out everywhere.</p></div>
  );
}
