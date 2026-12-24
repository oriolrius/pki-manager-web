import { createFileRoute, Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { AddressFields, Field, INPUT } from '@/components/spiffe/AddressFields';
import { InstallPanel, type InstallCode } from '@/components/spiffe/InstallPanel';
import { SpiffeLocked } from '@/components/spiffe/SpiffeLocked';
import { Callout } from '@/components/ssh/Callout';
import { addressInput, addressReady, defaultAddress, domainNameProblem } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';

export const Route = createFileRoute('/spiffe/domains/new')({ component: NewDomain });

function NewDomain() {
  const utils = trpc.useUtils();
  const policy = trpc.spiffe.policy.useQuery();
  const [name, setName] = useState('');
  const [serverAddress, setServerAddress] = useState('');
  const [address, setAddress] = useState(defaultAddress);
  const [made, setMade] = useState<{ name: string; code?: InstallCode } | null>(null);
  const createCode = trpc.spiffe.createCode.useMutation();
  const create = trpc.spiffe.create.useMutation({
    onSuccess: async (data) => {
      void utils.spiffe.list.invalidate();
      void utils.ca.list.invalidate();
      // The domain exists now. Without a code, the next page offers a button for it.
      setMade({ name: data.name, code: await createCode.mutateAsync({ name: data.name }).catch(() => undefined) });
    },
  });

  if (made) {
    return (
      <div className="space-y-4">
        <Callout title={`The domain ${made.name} is ready`}>PKI Manager made its root in OpenBao. The key cannot be exported, and only this domain can use it.</Callout>
        <InstallPanel domain={made.name} kind="server" initialCode={made.code} />
        <Link to="/spiffe/domain" search={{ domain: made.name }} className="inline-flex min-h-10 items-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">Go to the domain</Link>
      </div>
    );
  }

  const nameProblem = name ? domainNameProblem(name) : null;
  const ready = name && serverAddress && !nameProblem && addressReady(address);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) create.mutate({ name, serverAddress, ...addressInput(address) });
  };

  return (
    <form onSubmit={submit} className="max-w-2xl space-y-5 rounded-lg border bg-card p-6">
      <div>
        <h2 className="text-lg font-semibold">New domain</h2>
        <p className="mt-1 text-sm text-muted-foreground">A domain is a group of programs that trust the same root certificate. PKI Manager makes the root, and one command starts the SPIRE server. Then you install an agent on each host and register each program with the commands of SPIRE.</p>
      </div>
      {policy.data?.changesAllowed === false && <SpiffeLocked />}
      <Field id="domain-name" label="Domain name" problem={nameProblem} help="You cannot change it later. It does not need DNS. SPIRE calls it the trust domain.">
        <input id="domain-name" aria-describedby="domain-name-help" autoComplete="off" placeholder="corp.example" className={INPUT} value={name} onChange={(e) => setName(e.target.value.trim().toLowerCase())} />
      </Field>
      <Field id="server-address" label="Address of the identity server" help="Host name or IP address, with no port. Your hosts connect to it on port 8081.">
        <input id="server-address" aria-describedby="server-address-help" autoComplete="off" placeholder="spire.corp.example" className={INPUT} value={serverAddress} onChange={(e) => setServerAddress(e.target.value.trim())} />
      </Field>
      <AddressFields value={address} onChange={setAddress} />
      {create.error && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
      <button type="submit" disabled={!ready || create.isPending || policy.data?.changesAllowed === false} className="min-h-10 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
        {create.isPending ? 'Making two keys. This can take some seconds…' : 'Create domain'}
      </button>
    </form>
  );
}
