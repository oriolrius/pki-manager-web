import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { actorLabel, operationName } from '@/lib/audit';
import { dateTime } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';
import { Card, Table } from './Card';

type Kind = 'server' | 'people' | undefined;
const KINDS: { value: Kind; label: string }[] = [{ value: undefined, label: 'All' }, { value: 'server', label: 'Identity server' }, { value: 'people', label: 'People' }];
const STEP = 20;
const MAX = 200;

const what = (a: { operation: string; renewal: boolean | null; status: string }): string => {
  if (a.operation === 'external.reject') return 'Use the token';
  if (a.operation !== 'spiffe.intermediate.sign') return operationName(a.operation);
  // A row of an earlier version does not say which one it is.
  if (a.renewal === null) return 'Sign the intermediate';
  return a.renewal ? 'Renew the intermediate' : 'Sign the first intermediate';
};

/** The audit rows of one domain: what people changed, and what the identity server asked for. */
export function DomainActivity({ domain, domainId }: { domain: string; domainId: string }) {
  const [kind, setKind] = useState<Kind>();
  const [failures, setFailures] = useState(false);
  const [limit, setLimit] = useState(STEP);
  const query = trpc.spiffe.activity.useQuery({ name: domain, kind, failures: failures || undefined, limit }, { placeholderData: (previous) => previous, refetchInterval: (q) => (q.state.error?.data?.code === 'FORBIDDEN' ? false : 15_000), retry: (count, e) => e.data?.code !== 'FORBIDDEN' && count < 3 });
  const chip = (on: boolean) => `rounded-md border px-2.5 py-1 text-xs font-medium ${on ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'}`;

  if (query.error?.data?.code === 'FORBIDDEN') return <Card title="Activity"><p className="text-muted-foreground">Only a person with the <code>admin</code> role can see the activity.</p></Card>;

  return (
    <Card title="Activity" action={
      <div role="group" aria-label="Filter the activity" className="flex flex-wrap items-center gap-2">
        {KINDS.map((k) => <button key={k.label} type="button" aria-pressed={kind === k.value} className={chip(kind === k.value)} onClick={() => { setKind(k.value); setLimit(STEP); }}>{k.label}</button>)}
        <button type="button" aria-pressed={failures} className={chip(failures)} onClick={() => { setFailures(!failures); setLimit(STEP); }}>Only failures</button>
      </div>
    }>
      {query.isError ? <p role="alert" className="text-destructive">Cannot read the activity: {query.error.message}</p>
        : !query.data ? <p className="text-muted-foreground">Loading...</p>
        : (
          <>
            <Table empty={kind || failures ? 'Nothing agrees with the filter.' : 'No activity.'} head={['Time', 'What', 'Who', 'From', 'Result']}
              rows={query.data.items.map((a) => ({ key: a.id, cells: [
                <span className="whitespace-nowrap">{dateTime(a.at)}</span>,
                what(a),
                a.operation === 'spiffe.code.use' && !a.actorName ? 'The install command' : actorLabel(a),
                <span className="font-mono text-xs">{a.ipAddress ?? '—'}</span>,
                a.status === 'success' ? 'OK' : <span className="break-words text-destructive">Failed. {a.error}</span>,
              ] }))} />
            <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              {query.data.hasMore && limit < MAX && <button type="button" className="rounded-md border px-3 py-1.5 font-medium text-foreground hover:bg-muted" onClick={() => setLimit(Math.min(limit * 2, MAX))}>Show more</button>}
              <Link to="/audit" search={{ object: domainId }} className="text-primary underline">See the changes and signatures in the audit log</Link>
              <span>Refused tokens are there in the area Integrations.</span>
              <span>The identities that SPIRE gives to your programs are in the log of the SPIRE server, not here.</span>
            </div>
          </>
        )}
    </Card>
  );
}
