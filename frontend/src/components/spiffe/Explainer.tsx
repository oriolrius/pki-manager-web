const ROLES = [
  { name: 'SPIFFE', kind: 'The standard', text: 'It defines the name of a program, for example spiffe://corp.example/app/web, and the certificate that contains the name.' },
  { name: 'SPIRE', kind: 'The software that you run', text: 'Its server and its agents give each registered program a certificate that is valid for about 1 hour, and renew it.' },
  { name: 'PKI Manager', kind: 'The certificate authority at the top', text: 'It keeps the root key in OpenBao and gives SPIRE a signing certificate for 7 days. It also gives you the command to start the SPIRE server.' },
];
const COMPARE = [
  { topic: 'What the program uses', before: 'A password or key in its configuration', after: 'A certificate from SPIRE, used by the program or its tunnel' },
  { topic: 'If a person copies it', before: 'It works until you change it', after: 'With its private key, it works for about 1 hour' },
  { topic: 'Renewal', before: 'Usually, you change it in each place', after: 'SPIRE renews it' },
  { topic: 'What the other side checks', before: 'The secret is correct', after: 'The certificate is valid, and your rule permits the name' },
];
const GOOD = [
  'Programs that connect to databases or to other services of yours.',
  'Connections where each side supports SPIFFE, or has a tunnel: a small proxy that uses the certificate for it.',
  'Hosts where you can run the SPIRE agent.',
];
const NOT = [
  'It is not a login for people, and not for external services that accept only an API key.',
  'You install the agents and register each program with the commands of SPIRE.',
  'You decide which program can connect to which service.',
];

/** What SPIFFE and SPIRE are, and what PKI Manager does. */
export function WhatIsIt() {
  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-sm">
        A program usually connects to a database or a service with a password or a key from its configuration. A person who copies that secret can use it until you change it.
        With SPIFFE, the program proves its name with a certificate that ends soon.
      </p>
      <dl className="grid gap-3 md:grid-cols-3">
        {ROLES.map((r) => (
          <div key={r.name} className="rounded-md border bg-background p-3">
            <dt className="font-semibold">{r.name}<span className="block text-xs font-normal text-muted-foreground">{r.kind}</span></dt>
            <dd className="mt-1 break-words text-sm">{r.text}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** What changes for the user, and the limits. */
export function WhatChanges() {
  return (
    <div className="space-y-4">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b text-left">
            <tr><td className="py-2 pr-4" /><th scope="col" className="py-2 pr-4 font-medium">Password or key</th><th scope="col" className="py-2 font-medium">SPIFFE identity</th></tr>
          </thead>
          <tbody className="divide-y">
            {COMPARE.map((c) => <tr key={c.topic}><th scope="row" className="py-2 pr-4 text-left align-top font-normal text-muted-foreground">{c.topic}</th><td className="py-2 pr-4 align-top">{c.before}</td><td className="py-2 align-top font-medium">{c.after}</td></tr>)}
          </tbody>
        </table>
      </div>
      <div className="grid gap-4 text-sm md:grid-cols-2">
        <div><h3 className="mb-1 font-medium">Use it for</h3><ul className="list-disc space-y-1 pl-5">{GOOD.map((t) => <li key={t}>{t}</li>)}</ul></div>
        <div><h3 className="mb-1 font-medium">What it does not do for you</h3><ul className="list-disc space-y-1 pl-5">{NOT.map((t) => <li key={t}>{t}</li>)}</ul></div>
      </div>
      <p className="text-sm">
        Read more: <a className="text-primary underline" href="https://pki-manager.oriolrius.cat/guides/workload-identity/" target="_blank" rel="noreferrer">the guide of PKI Manager</a>,{' '}
        <a className="text-primary underline" href="https://spiffe.io/docs/latest/spiffe-about/overview/" target="_blank" rel="noreferrer">SPIFFE and SPIRE on spiffe.io</a>.
      </p>
    </div>
  );
}
