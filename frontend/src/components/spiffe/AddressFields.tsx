import type { ReactNode } from 'react';
import { pkiUrlProblem, type PkiAddress } from '@/lib/spiffe';

export const INPUT = 'w-full rounded-md border bg-background px-3 py-2 text-sm';

export function Field({ id, label, help, problem, children }: { id: string; label: string; help: string; problem?: string | null; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      {children}
      <p id={`${id}-help`} className={`text-xs ${problem ? 'text-destructive' : 'text-muted-foreground'}`}>{problem ?? help}</p>
    </div>
  );
}

/** How the machine of the identity server reaches PKI Manager. The demo and a real domain need it. */
export function AddressFields({ value, onChange }: { value: PkiAddress; onChange: (value: PkiAddress) => void }) {
  return (
    <>
      <Field id="pki-url" label="Address of PKI Manager" problem={value.pkiUrl ? pkiUrlProblem(value.pkiUrl) : null} help="The identity server gets its intermediate from this address.">
        <input id="pki-url" aria-describedby="pki-url-help" autoComplete="off" placeholder="https://pki.corp.example" className={INPUT} value={value.pkiUrl} onChange={(e) => onChange({ ...value, pkiUrl: e.target.value.trim() })} />
      </Field>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={value.privateTls} onChange={(e) => onChange({ ...value, privateTls: e.target.checked })} />
          PKI Manager uses a TLS certificate of a private CA
        </label>
        {value.privateTls && (
          <Field id="tls-ca" label="Certificate of that CA (PEM)" help="The identity server uses it to check the TLS certificate of PKI Manager.">
            <textarea id="tls-ca" aria-describedby="tls-ca-help" rows={6} className={`${INPUT} font-mono text-xs`} placeholder="-----BEGIN CERTIFICATE-----" value={value.pkiTlsCaPem} onChange={(e) => onChange({ ...value, pkiTlsCaPem: e.target.value })} />
          </Field>
        )}
      </div>
    </>
  );
}
