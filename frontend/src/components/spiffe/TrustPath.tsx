import { ArrowRight } from 'lucide-react';

/** The three levels of the trust, from the root to the programs. */
export function TrustPath({ domain }: { domain?: string }) {
  const steps = [
    { who: 'Your root, in OpenBao', what: domain ?? 'One root for each domain', life: '10 years, the key cannot leave' },
    { who: 'Identity server, SPIRE', what: 'Intermediate CA', life: '7 days, renews by itself' },
    { who: 'Your programs', what: 'Identities (SVID)', life: '1 hour, renew by themselves' },
  ];
  return (
    <ol className="flex flex-col gap-2 md:flex-row md:items-center">
      {steps.map((step, i) => (
        <li key={step.who} className="flex flex-1 flex-col gap-2 md:flex-row md:items-center">
          {i > 0 && <ArrowRight aria-hidden className="h-4 w-4 shrink-0 rotate-90 self-center text-muted-foreground md:rotate-0" />}
          <div className="flex-1 rounded-md border bg-background p-3">
            <div className="text-xs text-muted-foreground">{step.who}</div>
            <div className="break-all text-sm font-semibold">{step.what}</div>
            <div className="text-xs text-muted-foreground">{step.life}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}
