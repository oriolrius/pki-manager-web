import { CheckCircle2, Download, FileText, LoaderCircle } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ConfigSnippet } from '@/components/ConfigSnippet';
import { Callout } from '@/components/ssh/Callout';
import { getApiUrl } from '@/lib/config';
import { dateTime, installCommand, saveBlob, TLS_CA_FILE } from '@/lib/spiffe';
import { trpc } from '@/lib/trpc';

export interface InstallCode { id: string; code: string; expiresAt: string }
interface Kit { files: { path: string; content: string; mode: number }[]; folder: string }

const BUTTON = 'inline-flex min-h-9 items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';

function Step({ done, children }: { done: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      {done ? <CheckCircle2 aria-label="Done" className="mt-0.5 h-4 w-4 shrink-0 text-green-600 dark:text-green-400" /> : <LoaderCircle aria-label="Waiting" className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-muted-foreground" />}
      <span>{children}</span>
    </li>
  );
}

function useCountdown(until: string | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return until ? Math.max(0, Math.floor((new Date(until).getTime() - now) / 1000)) : 0;
}

/**
 * Starts the identity server or the demo: one command with a one-time code, or the same files as
 * a download. `running`: the domain has a server already, and this only changes its token.
 */
export function InstallPanel({ domain, kind, initialCode, running = false, disabled = false }: { domain: string; kind: 'server' | 'demo'; initialCode?: InstallCode; running?: boolean; disabled?: boolean }) {
  const utils = trpc.useUtils();
  const [code, setCode] = useState<InstallCode | undefined>(initialCode);
  const [since, setSince] = useState(() => Date.now());
  const [kit, setKit] = useState<Kit | null>(null);
  const [script, setScript] = useState<string | null>(null);
  const query = trpc.spiffe.get.useQuery({ name: domain }, { refetchInterval: 3000 });
  const newCode = trpc.spiffe.createCode.useMutation({ onSuccess: (data) => { setCode(data); setSince(Date.now()); setKit(null); void utils.spiffe.get.invalidate({ name: domain }); } });
  const download = trpc.spiffe.renewKit.useMutation({
    onSuccess: (data) => {
      setKit({ files: data.files, folder: data.folder });
      setCode(undefined);
      void utils.spiffe.get.invalidate({ name: domain });
      saveBlob(Uint8Array.from(atob(data.archive), (c) => c.charCodeAt(0)), 'application/x-tar', `${data.folder}.tar`);
    },
  });
  const seconds = useCountdown(code?.expiresAt);
  const d = query.data;
  const own = code && d?.code?.id === code.id ? d.code : null;
  const used = own?.usedAt ?? null;
  // Another tab or person made a command or a download. An answer from before this code says nothing.
  const replaced = Boolean(code && d?.code && !used && (own ? own.cancelled : query.dataUpdatedAt > since));
  const signed = d?.intermediates[0];
  const failed = signed ? undefined : d?.activity.find((a) => a.operation === 'spiffe.intermediate.sign' && a.status === 'failure');
  const error = newCode.error ?? download.error;
  const viewScript = async () => {
    if (script !== null) { setScript(null); return; }
    try {
      const res = await fetch(new URL('/api/v1/install/run.sh', new URL(getApiUrl(), window.location.origin)));
      setScript(res.ok ? await res.text() : `Cannot read the script (HTTP ${res.status}).`);
    } catch { setScript('Cannot read the script.'); }
  };

  return (
    <section aria-label={kind === 'demo' ? 'Start the demo' : 'Start the identity server'} className="space-y-4 rounded-lg border bg-card p-4">
      <div>
        <h2 className="text-lg font-semibold">{kind === 'demo' ? 'Run this on a machine with Docker' : running ? 'Give the identity server a new token' : 'Run this on the machine of the identity server'}</h2>
        <p className="text-sm text-muted-foreground">
          {kind === 'demo' ? 'It opens one port, 18080, only on that machine. It does not need sudo if your user can use Docker.' : 'It needs Docker with Docker Compose, and port 8081 open to your hosts.'}
        </p>
      </div>

      {code && !kit && (replaced ? <Callout tone="warn">This command does not work now: a newer command, a download or a stop of the domain cancelled it.</Callout> : used || seconds > 0 ? (
        <>
          {d?.pkiTlsCaPem && (
            <Callout title="First, copy the CA file to that machine">
              PKI Manager has a private TLS certificate. Put this file in the folder where you run the command.{' '}
              <button type="button" className="underline" onClick={() => saveBlob(d.pkiTlsCaPem!, 'application/x-pem-file', TLS_CA_FILE)}>Download {TLS_CA_FILE}</button>
            </Callout>
          )}
          {d && <ConfigSnippet content={installCommand({ kind, folder: d.folder, pkiUrl: d.pkiUrl, privateTls: Boolean(d.pkiTlsCaPem), code: code.code })} language="shell" />}
          {!used && <p className="text-xs text-muted-foreground">The code works one time. It ends in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}.</p>}
        </>
      ) : <Callout tone="warn">The code ended. Make a new command.</Callout>)}

      {kit && (
        <>
          <Callout tone="warn" title="Keep the archive private">It contains a new token. PKI Manager keeps only its hash, so it cannot show the token again. The download replaced the command.</Callout>
          <ConfigSnippet title="Copy the archive to that machine, then run this" language="shell" content={`tar -xpf ${kit.folder}.tar\ncd ${kit.folder}\n${kind === 'demo' ? './demo.sh up' : 'docker compose up -d'}`} />
          <details className="rounded-md border">
            <summary className="cursor-pointer px-3 py-2 text-sm font-medium">See the {kit.files.length} files</summary>
            <div className="space-y-4 border-t p-3">
              {kit.files.map((f) => <ConfigSnippet key={f.path} title={f.path} content={f.content} badge={f.mode === 0o600 ? 'secret, 0600' : undefined} />)}
            </div>
          </details>
        </>
      )}

      <div className="flex flex-wrap gap-2">
        {(!code || kit || replaced || (!used && seconds === 0)) && <button type="button" disabled={disabled || newCode.isPending} className={BUTTON} onClick={() => newCode.mutate({ name: domain })}>{code || kit ? 'New command' : 'Make the command'}</button>}
        <button type="button" className={BUTTON} aria-expanded={script !== null} onClick={() => void viewScript()}><FileText className="h-4 w-4" />{script === null ? 'View script' : 'Hide script'}</button>
        {!used && !kit && <button type="button" disabled={disabled || download.isPending} className={BUTTON} onClick={() => download.mutate({ name: domain })}><Download className="h-4 w-4" />Download files</button>}
      </div>
      {script !== null && <ConfigSnippet title="run.sh" description="The same script for each installation. It has no secret." content={script} />}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}

      {running ? (
        <Callout>The identity server uses the new token at its next renewal. Until then, the new token shows “never” as its last use, and that is correct. Revoke the old token only after the server has the new files.</Callout>
      ) : ((code && !replaced) || kit) && (
        <ol role="status" className="space-y-1 text-sm">
          {code && <Step done={Boolean(used)}>{used ? <>The code was used{d?.code?.usedFrom ? ` from ${d.code.usedFrom}` : ''}</> : 'Waiting for the command'}</Step>}
          {failed
            ? <li className="text-destructive"><b>PKI Manager refused a request of the identity server.</b> {failed.error}</li>
            : <Step done={Boolean(signed)}>{signed ? <>The root signed the intermediate. It is valid until {dateTime(signed.notAfter)}</> : 'Waiting for the first request of the identity server'}</Step>}
        </ol>
      )}
    </section>
  );
}
