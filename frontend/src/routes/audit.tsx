import { createFileRoute, Link } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, ScrollText } from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { actorKind, actorLabel, AUDIT_AREAS, AUDIT_PAGE_SIZE, AUDIT_RESULTS, auditListInput, FIRST_DAY, operationName, reasonOf, validateAuditSearch, type AuditSearch } from '@/lib/audit';
import { trpc } from '@/lib/trpc';

export const Route = createFileRoute('/audit')({ component: AuditPage, validateSearch: validateAuditSearch });

const INPUT = 'h-9 w-full rounded-md border bg-background px-2 text-sm';
const PAGE_BUTTON = 'inline-flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:opacity-50';
const time = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function Filter({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="min-w-0"><label htmlFor={id} className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>{children}</div>;
}

/** Types in the field, and changes the URL when the typing stops. */
function DraftFilter({ id, label, value, onChange, ...input }: { id: string; label: string; value: string; type?: 'date'; min?: string; max?: string; placeholder?: string; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  const [seen, setSeen] = useState(value);
  const [sent, setSent] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setSent(value);
    // A value that this field sent must not remove the keys typed after it.
    if (value !== sent) setDraft(value);
  }
  useEffect(() => {
    // While a person types the year 2026, the browser gives 0002, 0020 and 0202.
    if (draft === sent || (input.type === 'date' && draft !== '' && draft < FIRST_DAY)) return;
    const timer = setTimeout(() => { setSent(draft); onChange(draft); }, 300);
    return () => clearTimeout(timer);
  });
  return <Filter id={id} label={label}><input id={id} className={INPUT} maxLength={200} autoComplete="off" {...input} value={draft} onChange={(e) => setDraft(e.target.value)} /></Filter>;
}

function ObjectLink({ operation, status, type, id, name, onFilter }: { operation: string; status: string; type: string; id: string | null; name: unknown; onFilter: (id: string) => void }) {
  if (!id) return <>{type}</>;
  const className = 'text-primary underline';
  // The rows of the key store can have the ID of a different object, and a deleted object has no page.
  const page = operation.startsWith('kms.') || (status === 'success' && /\.(delete|bulkDelete|remove)$/.test(operation)) ? undefined : type;
  return (
    <>
      {type} <span className="break-all font-mono text-xs">{id}</span>{' '}
      {page === 'ca' && <Link to="/cas/$id" params={{ id }} className={className}>Open</Link>}
      {page === 'certificate' && <Link to="/certificates/$id" params={{ id }} className={className}>Open</Link>}
      {page === 'spiffe_domain' && typeof name === 'string' && <Link to="/spiffe/domain" search={{ domain: name }} className={className}>Open</Link>}
      {page === 'ssh_ca' && <Link to="/ssh/cas/$id" params={{ id }} className={className}>Open</Link>}
      {page === 'ssh_host' && <Link to="/ssh/hosts/$id" params={{ id }} className={className}>Open</Link>}{' '}
      <button type="button" className={className} onClick={() => onFilter(id)}>Only this object</button>
    </>
  );
}

function AuditPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [open, setOpen] = useState<string | null>(null);
  // A new key makes the fields again, without the text that is not in the URL yet.
  const [resets, setResets] = useState(0);
  // Each read writes a row in the same log, so the page does not refresh by itself.
  const query = trpc.audit.list.useQuery(auditListInput(search), { placeholderData: (previous) => previous, refetchOnWindowFocus: false, retry: (count, e) => e.data?.code !== 'FORBIDDEN' && count < 3 });
  const set = (change: Partial<AuditSearch>) => void navigate({ search: (s) => validateAuditSearch({ ...s, page: undefined, after: undefined, before: undefined, ...change }), replace: !('page' in change) });
  const rows = query.data?.items ?? [];
  const hasMore = query.data?.hasMore ?? false;
  const total = query.data?.totalCount ?? 0;
  const page = search.page ?? 1;
  const pages = Math.max(page + (hasMore ? 1 : 0), Math.ceil(total / AUDIT_PAGE_SIZE));
  // Each page starts next to a row of this one, also page 1. Refresh gives the newest rows.
  const previous = () => set(rows.length === 0 ? { page: Math.min(page - 1, Math.ceil(total / AUDIT_PAGE_SIZE)) || 1 } : { page: page - 1, before: rows[0].id });
  const filtered = Object.entries(search).some(([key, value]) => !['page', 'after', 'before'].includes(key) && value !== undefined);

  if (query.error?.data?.code === 'FORBIDDEN') return <p role="alert" className="py-8 text-center text-muted-foreground">Only a person with the <code>admin</code> role can read the audit log.</p>;

  return (
    <div className="space-y-4">
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10"><ScrollText className="h-5 w-5 text-primary" /></div>
        <div>
          <h1 className="text-2xl font-bold">Audit log</h1>
          <p className="text-sm text-muted-foreground">Who did what, when, from where, and the result. Nobody can change it here.</p>
        </div>
      </div>

      <form role="search" aria-label="Filters" className="grid grid-cols-2 gap-3 rounded-lg border bg-card p-4 md:grid-cols-3 lg:grid-cols-6" onSubmit={(e) => e.preventDefault()}>
        <Filter id="audit-area" label="Area">
          <select id="audit-area" className={INPUT} value={search.area ?? ''} onChange={(e) => set({ area: (e.target.value || undefined) as AuditSearch['area'] })}>
            <option value="">All</option>
            {Object.entries(AUDIT_AREAS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Filter>
        <Filter id="audit-result" label="Result">
          <select id="audit-result" className={INPUT} value={search.result ?? ''} onChange={(e) => set({ result: (e.target.value || undefined) as AuditSearch['result'] })}>
            <option value="">All</option>
            {Object.entries(AUDIT_RESULTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Filter>
        <DraftFilter key={`who${resets}`} id="audit-who" label="Who" value={search.who ?? ''} placeholder="Part of the name" onChange={(who) => set({ who })} />
        <DraftFilter key={`object${resets}`} id="audit-object" label="Object ID" value={search.object ?? ''} placeholder="Full ID" onChange={(object) => set({ object })} />
        <DraftFilter key={`from${resets}`} id="audit-from" label="From" type="date" max={search.to} value={search.from ?? ''} onChange={(from) => set({ from })} />
        <DraftFilter key={`to${resets}`} id="audit-to" label="To" type="date" min={search.from} value={search.to ?? ''} onChange={(to) => set({ to })} />
        <p className="col-span-full text-xs text-muted-foreground">
          {!search.area && 'The internal steps of the key store and the reads of this log are not in this list. Select their area to see them. '}
          {filtered && <Link to="/audit" className="text-primary underline" onClick={() => setResets((n) => n + 1)}>Remove the filters</Link>}
        </p>
      </form>

      {query.isError ? <p role="alert" className="py-8 text-center text-destructive">Cannot read the audit log: {query.error.message}</p>
        : query.isLoading ? <p className="py-8 text-center text-muted-foreground">Loading...</p>
        : rows.length === 0 ? <p className="rounded-lg border py-8 text-center text-muted-foreground">{total > 0 ? 'This page is empty.' : filtered ? 'No row agrees with the filters.' : 'The log is empty.'}</p>
        : (
          <div className={`overflow-x-auto rounded-lg border ${query.isPlaceholderData ? 'opacity-60' : ''}`}>
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-muted/50"><tr>{['Time', 'What', 'Who', 'From', 'Result', ''].map((h, i) => <th key={i} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y">
                {rows.map((row) => (
                  <Fragment key={row.id}>
                    <tr className="align-top hover:bg-muted/50">
                      <td className="whitespace-nowrap px-4 py-2">{time(row.timestamp)}</td>
                      <td className="px-4 py-2">{operationName(row.operation)}{operationName(row.operation) !== row.operation && <div className="font-mono text-xs text-muted-foreground">{row.operation}</div>}</td>
                      <td className="px-4 py-2"><div className="break-words">{actorLabel(row)}</div>{row.actorName && row.actorType !== 'anonymous' && <div className="text-xs text-muted-foreground">{actorKind(row.actorType)}</div>}</td>
                      <td className="px-4 py-2 font-mono text-xs">{row.ipAddress ?? '—'}</td>
                      <td className="max-w-xs px-4 py-2">
                        <span className={row.status === 'failure' ? 'font-medium text-destructive' : row.status === 'partial' ? 'font-medium text-amber-700 dark:text-amber-400' : ''}>{AUDIT_RESULTS[row.status]}</span>
                        {row.status !== 'success' && reasonOf(row.details) && <div className="line-clamp-2 break-words text-xs">{reasonOf(row.details)}</div>}
                      </td>
                      <td className="px-4 py-2 text-right"><button type="button" aria-expanded={open === row.id} className="text-xs text-primary underline" onClick={() => setOpen(open === row.id ? null : row.id)}>{open === row.id ? 'Hide' : 'Details'}</button></td>
                    </tr>
                    {open === row.id && (
                      <tr><td colSpan={6} className="space-y-2 bg-muted/30 px-4 py-3">
                        <p>Object: <ObjectLink operation={row.operation} status={row.status} type={row.entityType} id={row.entityId} name={row.details?.name} onFilter={(object) => set({ object })} /></p>
                        {row.actorId && <p>ID of the caller: <span className="break-all font-mono text-xs">{row.actorId}</span></p>}
                        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-background p-3 text-xs">{JSON.stringify(row.details ?? {}, null, 2)}</pre>
                      </td></tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

      {query.data && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          <button type="button" className="underline" disabled={query.isFetching} onClick={() => (page > 1 || search.before || search.after ? set({}) : void query.refetch())}>Refresh</button>
          <div className="flex items-center gap-2">
            <span>{total} {total === 1 ? 'row' : 'rows'}. Page {page} of {pages}</span>
            <button type="button" aria-label="Previous page" className={PAGE_BUTTON} disabled={page <= 1 || query.isPlaceholderData} onClick={previous}><ChevronLeft className="h-4 w-4" /></button>
            <button type="button" aria-label="Next page" className={PAGE_BUTTON} disabled={!hasMore || query.isPlaceholderData} onClick={() => set({ page: page + 1, after: rows.at(-1)?.id })}><ChevronRight className="h-4 w-4" /></button>
          </div>
        </div>
      )}
    </div>
  );
}
