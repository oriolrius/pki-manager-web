import { createFileRoute, Link, Outlet, useMatchRoute } from '@tanstack/react-router';
import { Fingerprint, LayoutDashboard, Play, Plus } from 'lucide-react';
import { HealthPill } from '@/components/spiffe/HealthPill';
import { TrustPath } from '@/components/spiffe/TrustPath';
import { Callout } from '@/components/ssh/Callout';
import { dateTime, distance } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';
import { useCurrentTime } from '@/lib/use-current-time';

export const Route = createFileRoute('/spiffe')({ component: SpiffeSection });

const TAB = 'flex items-center gap-2 border-r px-4 py-3 text-sm font-medium transition-colors';
const idle = { className: `${TAB} text-foreground/70 hover:bg-accent/50 hover:text-foreground` };
const active = { className: `${TAB} bg-primary/10 text-primary` };

function SpiffeSection() {
  const isIndex = useMatchRoute()({ to: '/spiffe', fuzzy: false });
  return (
    <div className="space-y-6">
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10"><Fingerprint className="h-5 w-5 text-primary" /></div>
        <div>
          <h1 className="text-2xl font-bold">Workload Identity</h1>
          <p className="text-sm text-muted-foreground">Give each program its own short-lived identity, with SPIFFE and SPIRE. No passwords.</p>
        </div>
      </div>
      <nav aria-label="Workload Identity" className="flex border-y bg-muted/30">
        <Link to="/spiffe" activeOptions={{ exact: true }} inactiveProps={idle} activeProps={active}><LayoutDashboard className="h-4 w-4" />Overview</Link>
        <Link to="/spiffe/domains/new" inactiveProps={idle} activeProps={active}><Plus className="h-4 w-4" />New domain</Link>
        <Link to="/spiffe/demo" inactiveProps={idle} activeProps={active}><Play className="h-4 w-4" />Demo</Link>
      </nav>
      {isIndex ? <SpiffeOverview /> : <Outlet />}
    </div>
  );
}

export function SpiffeOverview() {
  const now = useCurrentTime();
  const domains = trpc.spiffe.list.useQuery(undefined, { refetchInterval: 15_000 });

  if (domains.isLoading) return <p className="py-8 text-center text-muted-foreground">Loading...</p>;
  if (domains.isError) return <p role="alert" className="py-8 text-center text-destructive">Cannot read the domains: {domains.error.message}</p>;
  const list = (domains.data ?? []).filter((d) => !d.demo);
  const late = list.filter((d) => d.health === 'expired' || d.health === 'renewal_late');

  return (
    <div className="space-y-6">
      {late.map((d) => (
        <Callout key={d.id} tone="warn" title={d.health === 'expired' ? `The identities of ${d.name} stopped` : `${d.name}: the renewal is late`}>
          {d.health === 'expired'
            ? <>The intermediate ended on {dateTime(d.identitiesStopAt!)}. Start the identity server, and look at its log.</>
            : <>All identities stop on {dateTime(d.identitiesStopAt!)} if the identity server does not renew.</>}{' '}
          <Link to="/spiffe/domain" search={{ domain: d.name }} className="underline">See the domain</Link>
        </Callout>
      ))}

      {list.length === 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <section className="flex flex-col items-start rounded-lg border bg-card p-6">
            <h2 className="text-lg font-semibold">See it work first</h2>
            <p className="mb-4 mt-1 text-sm text-muted-foreground">One command on a machine with Docker. A FastAPI app reads PostgreSQL with no password, and four other clients are refused.</p>
            <Link to="/spiffe/demo" className="mt-auto inline-flex min-h-10 items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">Try the demo</Link>
          </section>
          <section className="flex flex-col items-start rounded-lg border bg-card p-6">
            <h2 className="text-lg font-semibold">Set up your first domain</h2>
            <p className="mb-4 mt-1 text-sm text-muted-foreground">A domain is a group of programs that trust each other. PKI Manager makes a new root for it, and one command starts the identity server (SPIRE).</p>
            <Link to="/spiffe/domains/new" className="mt-auto inline-flex min-h-10 items-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">Create a domain</Link>
          </section>
        </div>
      ) : (
        <section aria-label="Domains" className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/50 text-left">
              <tr><th className="px-4 py-3 font-medium">Domain</th><th className="px-4 py-3 font-medium">State</th><th className="px-4 py-3 font-medium">Identities stop if not renewed</th><th className="px-4 py-3 font-medium">Next renewal</th></tr>
            </thead>
            <tbody className="divide-y">
              {list.map((d) => (
                <tr key={d.id} className="hover:bg-muted/50">
                  <td className="px-4 py-3"><Link to="/spiffe/domain" search={{ domain: d.name }} className="break-all font-medium text-primary hover:underline">{d.name}</Link></td>
                  <td className="px-4 py-3"><HealthPill health={d.health} /></td>
                  <td className="px-4 py-3">{d.identitiesStopAt ? <><div>{distance(d.identitiesStopAt, now)}</div><div className="text-xs text-muted-foreground">{dateTime(d.identitiesStopAt)}</div></> : '—'}</td>
                  <td className="px-4 py-3">{d.renewalExpectedAt && d.status === 'active' ? dateTime(d.renewalExpectedAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="rounded-lg border bg-card p-4">
        <h2 className="mb-3 font-semibold">How the trust works</h2>
        <TrustPath />
        <p className="mt-3 text-xs text-muted-foreground">
          If PKI Manager is off, SPIRE continues to give identities until its intermediate ends. Add hosts and workloads with the commands of SPIRE: PKI Manager signs, and does not manage them.
        </p>
      </section>
    </div>
  );
}
