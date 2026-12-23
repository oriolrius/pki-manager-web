import { Callout } from '@/components/ssh/Callout';

/** Without a login, any person on the network could make a trust domain. */
export function SpiffeLocked() {
  return (
    <Callout tone="warn" title="Changes are off">
      This installation has no login (OIDC). Configure OIDC, or set <code>ALLOW_UNAUTHENTICATED_SPIFFE=true</code> on the backend if only trusted people can reach it.
    </Callout>
  );
}
