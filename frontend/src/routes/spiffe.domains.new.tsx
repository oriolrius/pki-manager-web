import { createFileRoute, Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { KitPanel, type Kit } from '@/components/spiffe/KitPanel';
import { SpiffeLocked } from '@/components/spiffe/SpiffeLocked';
import { Callout } from '@/components/ssh/Callout';
import { domainNameProblem, pkiUrlProblem } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';

export const Route = createFileRoute('/spiffe/domains/new')({ component: NewDomain });

const INPUT = 'w-full rounded-md border bg-background px-3 py-2 text-sm';
/** The address of this page is a good default, except on localhost: a container cannot use it. */
const defaultUrl = () => (pkiUrlProblem(window.location.origin) ? '' : window.location.origin);

function Field({ id, label, help, problem, children }: { id: string; label: string; help: string; problem?: string | null; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      {children}
      <p id={`${id}-help`} className={`text-xs ${problem ? 'text-destructive' : 'text-muted-foreground'}`}>{problem ?? help}</p>
    </div>
  );
}

function NewDomain() {
  const utils = trpc.useUtils();
  const policy = trpc.spiffe.policy.useQuery();
  const [name, setName] = useState('');
  const [serverAddress, setServerAddress] = useState('');
  const [pkiUrl, setPkiUrl] = useState(defaultUrl);
  const [privateTls, setPrivateTls] = useState(false);
  const [pkiTlsCaPem, setPkiTlsCaPem] = useState('');
  const [made, setMade] = useState<{ name: string; kit: Kit } | null>(null);
  const create = trpc.spiffe.create.useMutation({
    onSuccess: (data) => {
      setMade({ name: data.name, kit: { files: data.files, folder: data.folder } });
      void utils.spiffe.list.invalidate();
      void utils.ca.list.invalidate();
    },
  });

  if (made) {
    return (
      <div className="space-y-4">
        <Callout title={`The domain ${made.name} is ready`}>PKI Manager made its root in OpenBao. The key cannot be exported, and only this domain can use it.</Callout>
        <KitPanel domain={made.name} kit={made.kit} />
        <Link to="/spiffe/domain" search={{ domain: made.name }} className="inline-flex min-h-10 items-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">I have the files. Go to the domain</Link>
      </div>
    );
  }

  const nameProblem = name ? domainNameProblem(name) : null;
  const urlProblem = pkiUrl ? pkiUrlProblem(pkiUrl) : null;
  const ready = name && serverAddress && pkiUrl && !nameProblem && !urlProblem && (!privateTls || pkiTlsCaPem.includes('BEGIN CERTIFICATE'));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) create.mutate({ name, serverAddress, pkiUrl, pkiTlsCaPem: privateTls ? pkiTlsCaPem : undefined });
  };

  return (
    <form onSubmit={submit} className="max-w-2xl space-y-5 rounded-lg border bg-card p-6">
      <h2 className="text-lg font-semibold">New domain</h2>
      {policy.data?.changesAllowed === false && <SpiffeLocked />}
      <Field id="domain-name" label="Domain name" problem={nameProblem} help="You cannot change it later. It does not need DNS. SPIRE calls it the trust domain.">
        <input id="domain-name" aria-describedby="domain-name-help" autoComplete="off" placeholder="corp.example" className={INPUT} value={name} onChange={(e) => setName(e.target.value.trim().toLowerCase())} />
      </Field>
      <Field id="server-address" label="Address of the identity server" help="Host name or IP address, with no port. Your hosts connect to it on port 8081.">
        <input id="server-address" aria-describedby="server-address-help" autoComplete="off" placeholder="spire.corp.example" className={INPUT} value={serverAddress} onChange={(e) => setServerAddress(e.target.value.trim())} />
      </Field>
      <Field id="pki-url" label="Address of PKI Manager" problem={urlProblem} help="The identity server gets its intermediate from this address.">
        <input id="pki-url" aria-describedby="pki-url-help" autoComplete="off" placeholder="https://pki.corp.example" className={INPUT} value={pkiUrl} onChange={(e) => setPkiUrl(e.target.value.trim())} />
      </Field>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={privateTls} onChange={(e) => setPrivateTls(e.target.checked)} />
          PKI Manager uses a TLS certificate of a private CA
        </label>
        {privateTls && (
          <Field id="tls-ca" label="Certificate of that CA (PEM)" help="The identity server uses it to check the TLS certificate of PKI Manager.">
            <textarea id="tls-ca" aria-describedby="tls-ca-help" rows={6} className={`${INPUT} font-mono text-xs`} placeholder="-----BEGIN CERTIFICATE-----" value={pkiTlsCaPem} onChange={(e) => setPkiTlsCaPem(e.target.value)} />
          </Field>
        )}
      </div>
      {create.error && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
      <button type="submit" disabled={!ready || create.isPending || policy.data?.changesAllowed === false} className="min-h-10 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
        {create.isPending ? 'Making two keys. This can take some seconds…' : 'Create domain'}
      </button>
    </form>
  );
}
