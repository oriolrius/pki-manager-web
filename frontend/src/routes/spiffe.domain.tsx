import { createFileRoute, Link } from '@tanstack/react-router';
import { Download } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { HealthPill } from '@/components/spiffe/HealthPill';
import { InstallPanel, type InstallCode } from '@/components/spiffe/InstallPanel';
import { SpiffeLocked } from '@/components/spiffe/SpiffeLocked';
import { Callout } from '@/components/ssh/Callout';
import { TrustPath } from '@/components/spiffe/TrustPath';
import { useConfirm, useToast } from '@/components/ui';
import { dateTime, distance, HEALTH, saveBlob } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';
import { useCurrentTime } from '@/lib/use-current-time';

export const Route = createFileRoute('/spiffe/domain')({
  component: DomainPage,
  validateSearch: (search: Record<string, unknown>): { domain: string } => ({ domain: typeof search.domain === 'string' ? search.domain : '' }),
});

const OPERATION: Record<string, string> = {
  'spiffe.domain.create': 'Domain created',
  'spiffe.domain.stop': 'Signing stopped',
  'spiffe.domain.resume': 'Signing started again',
  'spiffe.domain.archive': 'Domain archived',
  'spiffe.token.create': 'Files downloaded, with a new token',
  'spiffe.token.revoke': 'Token revoked',
  'spiffe.intermediate.sign': 'Intermediate signed',
  'spiffe.code.create': 'New install command',
  'spiffe.code.use': 'Install command used',
};
const BUTTON = 'inline-flex min-h-9 items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
const DANGER = `${BUTTON} border-destructive/50 text-destructive hover:bg-destructive/10`;

function Card({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3"><h3 className="font-semibold">{title}</h3>{action}</div>
      <div className="p-4 text-sm">{children}</div>
    </section>
  );
}

function Table({ head, rows, empty }: { head: string[]; rows: { key: string; cells: ReactNode[] }[]; empty: string }) {
  if (rows.length === 0) return <p className="text-muted-foreground">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left">
        <thead className="text-xs text-muted-foreground"><tr>{head.map((h, i) => <th key={i} className="pb-2 pr-4 font-medium">{h}</th>)}</tr></thead>
        <tbody className="divide-y">{rows.map((r) => <tr key={r.key}>{r.cells.map((c, i) => <td key={i} className="py-2 pr-4 align-top">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function DomainPage() {
  const { domain: name } = Route.useSearch();
  const now = useCurrentTime();
  const confirm = useConfirm();
  const toast = useToast();
  const utils = trpc.useUtils();
  // `running` is fixed when the panel opens: a first signature must not change its text.
  const [install, setInstall] = useState<{ code: InstallCode; running: boolean } | null>(null);
  const policy = trpc.spiffe.policy.useQuery();
  const query = trpc.spiffe.get.useQuery({ name }, { enabled: name !== '', refetchInterval: 15_000 });
  const refresh = () => { void utils.spiffe.get.invalidate({ name }); void utils.spiffe.list.invalidate(); };
  const onError = (e: { message: string }) => toast.error(e.message);
  const createCode = trpc.spiffe.createCode.useMutation({ onSuccess: (code) => { setInstall({ code, running: (query.data?.intermediates.length ?? 0) > 0 }); refresh(); }, onError });
  const revokeToken = trpc.spiffe.revokeToken.useMutation({ onSuccess: () => { toast.success('Token revoked'); refresh(); }, onError });
  const setStatus = trpc.spiffe.setStatus.useMutation({ onSuccess: refresh, onError });

  if (!name || query.error?.data?.code === 'NOT_FOUND') {
    return <p className="py-8 text-center text-muted-foreground">This domain does not exist. <Link to="/spiffe" className="text-primary underline">See all domains</Link></p>;
  }
  if (query.isError) return <p role="alert" className="py-8 text-center text-destructive">Cannot read the domain: {query.error.message}</p>;
  if (!query.data) return <p className="py-8 text-center text-muted-foreground">Loading...</p>;

  const d = query.data;
  const locked = policy.data?.changesAllowed === false;
  const end = d.identitiesStopAt ? dateTime(d.identitiesStopAt) : null;
  const isActive = d.status === 'active';

  const stop = async () => {
    const { confirmed } = await confirm({
      title: `Stop signing for ${d.name}?`,
      description: end ? `The programs continue to work until ${end}. After that, no program in this domain has an identity. You can start again at any time.` : 'The identity server cannot start until you start signing again.',
      confirmLabel: 'Stop signing', tone: 'danger',
    });
    if (confirmed) setStatus.mutate({ name: d.name, status: 'stopped' });
  };
  const archive = async () => {
    const { confirmed, reason } = await confirm({
      title: `Archive ${d.name}?`,
      description: `You cannot undo this. PKI Manager revokes the tokens and signs nothing more for this domain${end ? `. The programs stop on ${end}` : ''}. The name stays reserved.`,
      confirmLabel: 'Archive domain', tone: 'danger',
      reason: { label: 'Write the name of the domain', placeholder: d.name, required: true },
    });
    if (!confirmed) return;
    if (reason?.trim() !== d.name) { toast.error('The name is different. The domain was not archived.'); return; }
    setStatus.mutate({ name: d.name, status: 'archived' });
  };
  const revoke = async (id: string, prefix: string) => {
    const { confirmed } = await confirm({
      title: `Revoke the token ${prefix}…?`,
      description: d.tokens.length === 1
        ? `This is the only token. The identity server cannot renew until you give it a new one${end ? `, and the identities stop on ${end}` : ''}.`
        : 'Make sure that the identity server uses the other token.',
      confirmLabel: 'Revoke', tone: 'danger',
    });
    if (confirmed) revokeToken.mutate({ name: d.name, tokenId: id });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3"><h2 className="break-all text-xl font-semibold">{d.name}</h2><HealthPill health={d.health} /></div>
        <button type="button" className={BUTTON} onClick={() => saveBlob(d.rootPem, 'application/x-pem-file', `${d.name}-root.crt`)}><Download className="h-4 w-4" />Download root</button>
      </div>
      {locked && <SpiffeLocked />}
      {d.demo && <Callout title="This is the domain of the demo">Start it and remove it on the <Link to="/spiffe/demo" className="underline">page of the demo</Link>.</Callout>}
      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-lg border bg-card p-4">
          <div className="text-xs text-muted-foreground">Identities stop if not renewed</div>
          <div className="text-2xl font-bold">{d.identitiesStopAt ? distance(d.identitiesStopAt, now) : 'Not started'}</div>
          <div className="text-xs text-muted-foreground">{end ?? 'The identity server did not ask for an intermediate.'}</div>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="text-xs text-muted-foreground">Next renewal</div>
          <div className="text-2xl font-bold">{isActive && d.renewalExpectedAt ? distance(d.renewalExpectedAt, now) : '—'}</div>
          <div className="text-xs text-muted-foreground">{HEALTH[d.health].help}</div>
        </div>
        <div className="rounded-lg border bg-card p-4">
          <div className="text-xs text-muted-foreground">Identity server</div>
          <div className="break-all font-mono text-sm font-semibold">{d.serverAddress}:8081</div>
          <div className="break-all text-xs text-muted-foreground">It gets its intermediate from {d.pkiUrl}</div>
        </div>
      </div>

      {install && <InstallPanel key={install.code.code} domain={d.name} kind="server" initialCode={install.code} running={install.running} disabled={locked} />}

      <Card title="Trust">
        <TrustPath domain={d.name} />
        <p className="mt-3 text-xs text-muted-foreground">
          The root is valid until {dateTime(d.rootNotAfter)}. See the <Link to="/cas/$id" params={{ id: d.caId }} className="text-primary underline">root CA</Link> and the <Link to="/cas/$id" params={{ id: d.nodeCaId }} className="text-primary underline">node CA</Link> of this domain.
        </p>
      </Card>

      <Card title="Signing history">
        <Table empty="PKI Manager has not signed an intermediate for this domain." head={['Signed', 'Valid until', 'Serial number', 'From']}
          rows={d.intermediates.map((i) => ({ key: i.id, cells: [dateTime(i.createdAt), dateTime(i.notAfter), <span className="break-all font-mono text-xs">{i.serialNumber}</span>, i.ipAddress ?? '—'] }))} />
      </Card>

      <Card title="Tokens of the identity server" action={isActive && !d.demo && (
        <button type="button" className={BUTTON} disabled={locked || createCode.isPending || d.tokens.length >= 2} title={d.tokens.length >= 2 ? 'Two tokens is the maximum. Revoke one first.' : undefined} onClick={() => createCode.mutate({ name: d.name })}>{d.intermediates.length > 0 ? 'New token' : 'Start the identity server'}</button>
      )}>
        <Table empty="No token. The identity server cannot renew." head={['Token', 'Created', 'Last use', '']}
          rows={d.tokens.map((t) => ({ key: t.id, cells: [<span className="font-mono text-xs">{t.tokenPrefix}…</span>, dateTime(t.createdAt), t.lastSeen ? dateTime(t.lastSeen) : 'never',
            <button type="button" disabled={locked} className="text-xs text-destructive hover:underline disabled:opacity-50" onClick={() => void revoke(t.id, t.tokenPrefix)}>Revoke</button>] }))} />
      </Card>

      <Card title="Activity">
        <Table empty="No activity." head={['Time', 'What', 'Result']}
          rows={d.activity.map((a) => ({ key: a.id, cells: [dateTime(a.at), OPERATION[a.operation] ?? a.operation, a.status === 'success' ? 'OK' : <span className="text-destructive">Failed. {a.error}</span>] }))} />
      </Card>

      {d.status !== 'archived' && !d.demo && (
        <Card title="Danger zone">
          <div className="flex flex-wrap gap-2">
            {isActive
              ? <button type="button" className={DANGER} disabled={locked || setStatus.isPending} onClick={() => void stop()}>Stop signing</button>
              : <button type="button" className={BUTTON} disabled={locked || setStatus.isPending} onClick={() => setStatus.mutate({ name: d.name, status: 'active' })}>Start signing again</button>}
            <button type="button" className={DANGER} disabled={locked || setStatus.isPending} onClick={() => void archive()}>Archive domain</button>
          </div>
        </Card>
      )}
    </div>
  );
}
