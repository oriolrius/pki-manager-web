import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowRight, Check, Trash2, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { AddressFields } from '@/components/spiffe/AddressFields';
import { InstallPanel, type InstallCode } from '@/components/spiffe/InstallPanel';
import { SpiffeLocked } from '@/components/spiffe/SpiffeLocked';
import { useConfirm, useToast } from '@/components/ui';
import { addressInput, addressReady, defaultAddress } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';

export const Route = createFileRoute('/spiffe/demo')({ component: DemoPage });

const PARTS = [
  { name: 'FastAPI app', text: 'has no password' },
  { name: 'Tunnel', text: 'identity /app' },
  { name: 'Tunnel', text: 'identity /db' },
  { name: 'PostgreSQL', text: 'accepts only its tunnel' },
];
const RESULTS = [
  { ok: true, text: 'The app reads PostgreSQL. It has no password.' },
  { ok: false, text: 'A container with no label asks for an identity.' },
  { ok: false, text: 'A tunnel with no identity connects to the database.' },
  { ok: false, text: 'A program with a valid identity, but not the one of the app.' },
  { ok: false, text: 'A client with no certificate.' },
];

function DemoPage() {
  const utils = trpc.useUtils();
  const confirm = useConfirm();
  const toast = useToast();
  const policy = trpc.spiffe.policy.useQuery();
  const list = trpc.spiffe.list.useQuery();
  const demo = list.data?.find((d) => d.demo);
  const [address, setAddress] = useState(defaultAddress);
  const [code, setCode] = useState<InstallCode | undefined>();
  const refresh = () => { void utils.ca.list.invalidate(); return utils.spiffe.list.invalidate(); };
  const createCode = trpc.spiffe.createCode.useMutation();
  const create = trpc.spiffe.createDemo.useMutation({
    onSuccess: async (data) => { setCode(await createCode.mutateAsync({ name: data.name }).catch(() => undefined)); await refresh(); },
  });
  const remove = trpc.spiffe.removeDemo.useMutation({
    onSuccess: async (data) => {
      setCode(undefined);
      if (data.keysDestroyed) toast.success('Demo removed'); else toast.error('The demo was removed, but OpenBao did not delete its keys. Look at the log of the backend.');
      await refresh();
    },
    onError: (e) => toast.error(e.message),
  });
  const locked = policy.data?.changesAllowed === false;
  const submit = (e: FormEvent) => { e.preventDefault(); if (addressReady(address)) create.mutate(addressInput(address)); };
  const askRemove = async () => {
    const { confirmed } = await confirm({
      title: 'Remove the demo?', confirmLabel: 'Remove demo', tone: 'danger',
      description: 'PKI Manager deletes the test domain, its two CAs and their keys. On the machine of the demo, run ./demo.sh remove first.',
    });
    if (confirmed && demo) remove.mutate({ name: demo.name });
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Demo: an app and a database with no password</h2>
        <p className="text-sm text-muted-foreground">A tunnel beside the app and a tunnel beside the database check the identity of each other, with SPIFFE certificates from SPIRE. So the app needs no password, and a different program is refused, also when it has a valid identity. One command starts all of it on one machine with Docker, in its own test domain.</p>
      </div>
      <ol aria-label="Parts of the demo" className="flex flex-col gap-2 rounded-lg border bg-card p-4 md:flex-row md:items-center">
        {PARTS.map((part, i) => (
          <li key={i} className="flex flex-1 flex-col gap-2 md:flex-row md:items-center">
            {i > 0 && <ArrowRight aria-hidden className="h-4 w-4 shrink-0 rotate-90 self-center text-muted-foreground md:rotate-0" />}
            <div className="flex-1 rounded-md border bg-background p-3"><div className="text-sm font-semibold">{part.name}</div><div className="text-xs text-muted-foreground">{part.text}</div></div>
          </li>
        ))}
      </ol>
      {locked && <SpiffeLocked />}

      {list.isError ? <p role="alert" className="text-sm text-destructive">Cannot read the demo: {list.error.message}</p>
        : list.isLoading ? <p className="text-muted-foreground">Loading...</p>
        : demo ? <InstallPanel key={demo.id} domain={demo.name} kind="demo" initialCode={code} disabled={locked} />
        : (
          <form onSubmit={submit} className="max-w-2xl space-y-5 rounded-lg border bg-card p-6">
            <AddressFields value={address} onChange={setAddress} />
            {create.error && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
            <button type="submit" disabled={!addressReady(address) || create.isPending || locked} className="min-h-10 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
              {create.isPending ? 'Making two keys. This can take some seconds…' : 'Create demo'}
            </button>
          </form>
        )}

      <section aria-label="Results" className="rounded-lg border bg-card p-4">
        <h3 className="mb-2 font-semibold">What your terminal shows at the end</h3>
        <ul className="space-y-1 text-sm">
          {RESULTS.map((r) => (
            <li key={r.text} className="flex items-start gap-2">
              {r.ok ? <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-green-600 dark:text-green-400" /> : <X aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />}
              <span><b>{r.ok ? 'Allowed' : 'Refused'}.</b> {r.text}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-muted-foreground">Then open the app at http://localhost:18080 on the machine where you ran the command.</p>
      </section>

      {demo && (
        <div className="flex flex-wrap gap-2">
          <Link to="/spiffe/domains/new" className="inline-flex min-h-10 items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">Now set up a real domain</Link>
          <button type="button" disabled={locked || remove.isPending} onClick={() => void askRemove()} className="inline-flex min-h-10 items-center gap-2 rounded-md border border-destructive/50 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"><Trash2 className="h-4 w-4" />Remove demo</button>
        </div>
      )}
    </div>
  );
}
