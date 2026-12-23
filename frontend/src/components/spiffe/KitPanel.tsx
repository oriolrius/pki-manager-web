import { CheckCircle2, Download, LoaderCircle } from 'lucide-react';
import { ConfigSnippet } from '@/components/ConfigSnippet';
import { Callout } from '@/components/ssh/Callout';
import { dateTime, folderOf, saveBlob } from '@/lib/spiffe';
import { makeTar, type TarFile } from '@/lib/tar';
import { trpc } from '@/lib/trpc';

export interface Kit { files: TarFile[] }

/** The files of the identity server: shown once, because they hold a new token. */
export function KitPanel({ domain, kit, renewal = false }: { domain: string; kit: Kit; renewal?: boolean }) {
  const folder = folderOf(domain);
  const query = trpc.spiffe.get.useQuery({ name: domain }, {
    enabled: !renewal,
    refetchInterval: (q) => (q.state.data?.intermediates.length ? false : 3000),
  });
  const signed = query.data?.intermediates[0];
  const failed = signed ? undefined : query.data?.activity.find((a) => a.operation === 'spiffe.intermediate.sign' && a.status === 'failure');

  const download = () => saveBlob(makeTar(kit.files.map((f) => ({ ...f, path: `${folder}/${f.path}` }))), 'application/x-tar', `${folder}.tar`);

  return (
    <section aria-label="Files of the identity server" className="space-y-4 rounded-lg border bg-card p-4">
      <div>
        <h2 className="text-lg font-semibold">{renewal ? 'Replace the files of the identity server' : 'Start the identity server'}</h2>
        <p className="text-sm text-muted-foreground">You need a machine with Docker and Docker Compose. Port 8081 must be open to your hosts.</p>
      </div>
      <Callout tone="warn" title="Download the files now">
        They contain a new token. PKI Manager keeps only its hash, so it cannot show the token again. If you lose the files, make a new token on the page of the domain.
      </Callout>
      <button type="button" onClick={download} className="inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
        <Download className="h-4 w-4" /> Download files
      </button>
      <ConfigSnippet
        title="Then run this on the machine of the identity server"
        content={`tar -xpf ${folder}.tar\ncd ${folder}\ndocker compose up -d`}
        language="shell"
      />
      <details className="rounded-md border">
        <summary className="cursor-pointer px-3 py-2 text-sm font-medium">See the {kit.files.length} files</summary>
        <div className="space-y-4 border-t p-3">
          {kit.files.map((f) => <ConfigSnippet key={f.path} title={f.path} content={f.content} badge={f.mode === 0o600 ? 'secret, 0600' : undefined} />)}
        </div>
      </details>
      {renewal ? (
        <Callout>
          The identity server uses the new token at its next renewal. Until then, the new token shows “never” as its last use, and that is correct. Revoke the old token only after you started the server with the new files.
        </Callout>
      ) : (
        <div role="status" className="flex items-start gap-2 text-sm">
          {signed ? (
            <><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600 dark:text-green-400" /><span><b>The root signed the intermediate.</b> It is valid until {dateTime(signed.notAfter)} and renews by itself.</span></>
          ) : failed ? (
            <span className="text-destructive"><b>PKI Manager refused a request of the identity server.</b> {failed.error}</span>
          ) : (
            <><LoaderCircle className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-muted-foreground" /><span>Waiting for the first request of the identity server. This page changes by itself.</span></>
          )}
        </div>
      )}
    </section>
  );
}
