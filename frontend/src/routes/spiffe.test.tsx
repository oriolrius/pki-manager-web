import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  list: [] as unknown[], domain: undefined as unknown, error: null as unknown, changesAllowed: true, updatedAt: Infinity,
  activity: vi.fn(), create: vi.fn(), createCode: vi.fn(), createDemo: vi.fn(), removeDemo: vi.fn(), renewKit: vi.fn(), revokeToken: vi.fn(), setStatus: vi.fn(), confirm: vi.fn(), toastError: vi.fn(), saveBlob: vi.fn(),
  created: undefined as unknown as (data: unknown) => Promise<void>, demoCreated: undefined as unknown as (data: unknown) => Promise<void>,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options, useSearch: () => ({ domain: 'corp.example' }) }),
  Link: ({ children, to, search }: { children: ReactNode; to: string; search?: { domain?: string } }) => <a href={search?.domain ? `${to}?domain=${search.domain}` : to}>{children}</a>,
  Outlet: () => null, useMatchRoute: () => () => true, useNavigate: () => vi.fn(),
}));
vi.mock('@/lib/spiffe', async (original) => ({ ...(await original<object>()), saveBlob: h.saveBlob }));
vi.mock('@/lib/config', () => ({ getApiUrl: () => 'https://pki.corp.example/trpc' }));
vi.mock('@/components/ui', () => ({ useConfirm: () => h.confirm, useToast: () => ({ error: h.toastError, success: vi.fn() }) }));
vi.mock('@/lib/trpc', () => {
  const invalidate = vi.fn();
  return { trpc: {
    useUtils: () => ({ spiffe: { list: { invalidate }, get: { invalidate }, activity: { invalidate } }, ca: { list: { invalidate } } }),
    spiffe: {
      policy: { useQuery: () => ({ data: { changesAllowed: h.changesAllowed } }) },
      list: { useQuery: () => ({ data: h.list }) },
      get: { useQuery: () => ({ data: h.domain, dataUpdatedAt: h.updatedAt, error: h.error, isError: Boolean(h.error) }) },
      create: { useMutation: (o: { onSuccess: (data: unknown) => Promise<void> }) => { h.created = o.onSuccess; return { mutate: h.create }; } },
      activity: { useQuery: h.activity },
      createDemo: { useMutation: (o: { onSuccess: (data: unknown) => Promise<void> }) => { h.demoCreated = o.onSuccess; return { mutate: h.createDemo }; } },
      removeDemo: { useMutation: () => ({ mutate: h.removeDemo }) },
      createCode: { useMutation: (o?: { onSuccess: (data: unknown) => void }) => ({ mutateAsync: h.createCode, mutate: async (input: unknown) => o!.onSuccess(await h.createCode(input)) }) },
      renewKit: { useMutation: (o: { onSuccess: (data: unknown) => void }) => ({ mutate: async (input: unknown) => o.onSuccess(await h.renewKit(input)) }) },
      revokeToken: { useMutation: () => ({ mutate: h.revokeToken }) },
      setStatus: { useMutation: () => ({ mutate: h.setStatus }) },
    },
  } };
});
import { act } from '@testing-library/react';
import { WorkloadDomainsCard } from './index';
import { Route as DomainRoute } from './spiffe.domain';
import { Route as DemoRoute } from './spiffe.demo';
import { Route as NewRoute } from './spiffe.domains.new';
import { SpiffeOverview } from './spiffe';

const NewDomain = NewRoute.options.component as ComponentType;
const Domain = DomainRoute.options.component as ComponentType;
const Demo = DemoRoute.options.component as ComponentType;
const code = { id: 'c1', code: 'CODE', expiresAt: new Date(Date.now() + 1_790_000).toISOString() };
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000 + 60_000).toISOString();
const files = [
  { path: 'compose.yaml', content: 'services: {}', mode: 0o644 },
  { path: 'secrets/token.env', content: 'VAULT_TOKEN=pkimg_secret', mode: 0o600 },
];
const domain = (over: object = {}) => ({
  id: 'd1', name: 'corp.example', folder: 'spire-corp-example', demo: false, pkiTlsCaPem: null as string | null, code: null as unknown, status: 'active', health: 'healthy', caId: 'root', nodeCaId: 'node', serverAddress: 'spire.corp.example', pkiUrl: 'https://pki.corp.example',
  createdAt: inDays(-1), identitiesStopAt: inDays(6), renewalExpectedAt: inDays(3), lastSignedAt: inDays(-1), activeTokens: 1, tokenLastSeen: inDays(-1),
  rootPem: 'ROOT', rootNotAfter: inDays(3650),
  tokens: [{ id: 't1', tokenPrefix: 'pkimg_abc', lastSeen: null, createdAt: inDays(-1) }],
  intermediates: [{ id: 'i1', serialNumber: '4fa109', notBefore: inDays(-1), notAfter: inDays(6), ipAddress: '10.2.0.60', createdAt: inDays(-1) }],
  activity: [{ id: 'a1', at: inDays(-1), operation: 'spiffe.intermediate.sign', status: 'failure', error: 'The CSR must ask for spiffe://corp.example' }], ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { list: [], domain: undefined, error: null, changesAllowed: true, updatedAt: Infinity });
  h.activity.mockReturnValue({ data: { items: [], hasMore: false }, isError: false });
  h.createCode.mockResolvedValue(code);
  h.renewKit.mockResolvedValue({ files, folder: 'spire-corp-example', archive: btoa('TAR') });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Workload Identity overview', () => {
  it('gives a new user two ways to start, also when a demo exists', () => {
    h.list = [domain({ name: 'demo-1.test', demo: true, folder: 'pki-manager-demo' })];
    render(<SpiffeOverview />);
    expect(screen.getByRole('link', { name: 'Try the demo' })).toHaveAttribute('href', '/spiffe/demo');
    expect(screen.getByRole('link', { name: 'Create a domain' })).toHaveAttribute('href', '/spiffe/domains/new');
    expect(screen.queryByText('demo-1.test')).not.toBeInTheDocument();
    // The explanation is open before the first domain.
    for (const name of ['SPIFFE', 'SPIRE', 'PKI Manager']) expect(screen.getByText(name, { selector: 'dt' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'What changes for you' })).toBeVisible();
  });

  it('shows the stop date of each domain and warns about the late and the expired ones', () => {
    h.list = [domain(), domain({ id: 'd2', name: 'late.example', health: 'renewal_late' }), domain({ id: 'd3', name: 'old.example', health: 'expired', identitiesStopAt: inDays(-3) })];
    render(<SpiffeOverview />);
    expect(screen.getByText('late.example: the renewal is late')).toBeInTheDocument();
    // Then it is one closed line.
    expect(screen.getByText('What are SPIFFE and SPIRE?').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('The identities of old.example stopped')).toBeInTheDocument();
    expect(screen.getAllByText('in 6 days')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'corp.example' })).toHaveAttribute('href', '/spiffe/domain?domain=corp.example');
  });
});

describe('New domain', () => {
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('explains an address that a container cannot use, and sends nothing', () => {
    render(<NewDomain />);
    expect(screen.getByLabelText('Address of PKI Manager')).toHaveValue(''); // the test page is on localhost
    type('Domain name', 'Corp.Example');
    type('Address of the identity server', 'spire.corp.example');
    type('Address of PKI Manager', 'https://localhost:8443');
    expect(screen.getByText(/A container cannot reach PKI Manager/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create domain' })).toBeDisabled();
  });

  it('creates the domain, then shows one command and follows it', async () => {
    const view = render(<NewDomain />);
    type('Domain name', 'Corp.Example');
    type('Address of the identity server', 'spire.corp.example');
    type('Address of PKI Manager', 'https://pki.corp.example');
    fireEvent.click(screen.getByLabelText('PKI Manager uses a TLS certificate of a private CA'));
    expect(screen.getByRole('button', { name: 'Create domain' })).toBeDisabled();
    type('Certificate of that CA (PEM)', '-----BEGIN CERTIFICATE-----');
    fireEvent.click(screen.getByRole('button', { name: 'Create domain' }));
    expect(h.create).toHaveBeenCalledWith({ name: 'corp.example', serverAddress: 'spire.corp.example', pkiUrl: 'https://pki.corp.example', pkiTlsCaPem: '-----BEGIN CERTIFICATE-----' });

    const fresh = { intermediates: [], activity: [], code: { id: 'c1', expiresAt: code.expiresAt, usedAt: null, usedFrom: null, cancelled: false }, pkiTlsCaPem: 'CA' };
    h.domain = domain(fresh);
    await act(() => h.created({ name: 'corp.example' }));
    const panel = screen.getByRole('region', { name: 'Start the identity server' });
    expect(panel).toHaveTextContent('curl -fsSL --cacert pki-manager-tls-ca.crt \'https://pki.corp.example/api/v1/install/run.sh\'');
    expect(panel).toHaveTextContent(/sudo sh -s -- spire-corp-example 'https:\/\/pki.corp.example' CODE pki-manager-tls-ca.crt/);
    expect(panel).toHaveTextContent(/It ends in 29:\d\d/);
    expect(screen.getByText('Waiting for the command')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download pki-manager-tls-ca.crt' }));
    expect(h.saveBlob).toHaveBeenCalledWith('CA', expect.any(String), 'pki-manager-tls-ca.crt');

    h.domain = domain({ ...fresh, code: { ...fresh.code, usedAt: inDays(0), usedFrom: '10.2.0.60' }, activity: [{ id: 'a', at: inDays(0), operation: 'spiffe.intermediate.sign', status: 'failure', error: 'The CSR is not valid' }] });
    view.rerender(<NewDomain />);
    expect(screen.getByText(/The code was used from 10.2.0.60/)).toBeInTheDocument();
    expect(screen.getByText(/The CSR is not valid/)).toBeInTheDocument();
    h.domain = domain({ ...fresh, code: { ...fresh.code, usedAt: inDays(0) }, intermediates: domain().intermediates });
    view.rerender(<NewDomain />);
    expect(screen.getByText(/The root signed the intermediate/)).toBeInTheDocument();
  });

  it('gives the same files as a download, and shows the script', async () => {
    h.domain = domain({ intermediates: [], activity: [] });
    render(<NewDomain />);
    await act(() => h.created({ name: 'corp.example' }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '#!/bin/sh the script' }));
    fireEvent.click(screen.getByRole('button', { name: 'View script' }));
    expect(await screen.findByText('#!/bin/sh the script')).toBeInTheDocument();
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe('https://pki.corp.example/api/v1/install/run.sh');

    fireEvent.click(screen.getByRole('button', { name: 'Download files' }));
    await waitFor(() => expect(h.saveBlob).toHaveBeenCalledWith(expect.anything(), 'application/x-tar', 'spire-corp-example.tar'));
    expect(String.fromCharCode(...(h.saveBlob.mock.calls[0][0] as Uint8Array))).toBe('TAR');
    expect(screen.getByRole('region', { name: 'Start the identity server' })).toHaveTextContent('docker compose up -d');
    expect(screen.queryByText(/curl -fsSL/)).not.toBeInTheDocument();
    expect(screen.getByText('See the 2 files')).toBeInTheDocument();
  });

  it('says when another tab cancelled the command, also with the same end time', async () => {
    const state = (over: object) => domain({ intermediates: [], activity: [], code: { id: 'c1', expiresAt: code.expiresAt, usedAt: null, usedFrom: null, cancelled: false, ...over } });
    h.domain = state({});
    const view = render(<NewDomain />);
    await act(() => h.created({ name: 'corp.example' }));
    const panel = screen.getByRole('region', { name: 'Start the identity server' });
    expect(panel).toHaveTextContent('curl -fsSL');
    for (const other of [{ cancelled: true }, { id: 'c2' }]) {
      h.domain = state(other);
      view.rerender(<NewDomain />);
      expect(panel).toHaveTextContent('This command does not work now');
      expect(panel).not.toHaveTextContent('curl -fsSL');
      expect(screen.getByRole('button', { name: 'New command' })).toBeEnabled();
    }
    // The answer that was read before the code was made has the older code.
    h.updatedAt = 1;
    view.rerender(<NewDomain />);
    expect(panel).toHaveTextContent('curl -fsSL');
  });

  it('asks for a new command when the code ended', async () => {
    h.domain = domain({ intermediates: [], activity: [] });
    h.createCode.mockResolvedValueOnce({ id: 'c0', code: 'OLD', expiresAt: inDays(-1) });
    render(<NewDomain />);
    await act(() => h.created({ name: 'corp.example' }));
    expect(screen.getByText('The code ended. Make a new command.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New command' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Start the identity server' })).toHaveTextContent('CODE'));
  });

  it('permits no change when the installation has no login', () => {
    h.changesAllowed = false;
    render(<NewDomain />);
    expect(screen.getByText('Changes are off')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create domain' })).toBeDisabled();
  });
});

describe('Domain page', () => {
  it('shows the stop date before it stops the signing', async () => {
    h.domain = domain();
    h.confirm.mockResolvedValue({ confirmed: true });
    render(<Domain />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop signing' }));
    await waitFor(() => expect(h.setStatus).toHaveBeenCalledWith({ name: 'corp.example', status: 'stopped' }));
    expect(h.confirm.mock.calls[0][0].description).toContain('The programs continue to work until');
  });

  it('archives only when the user writes the name', async () => {
    h.domain = domain();
    render(<Domain />);
    h.confirm.mockResolvedValueOnce({ confirmed: true, reason: 'other.example' });
    fireEvent.click(screen.getByRole('button', { name: 'Archive domain' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalled());
    expect(h.setStatus).not.toHaveBeenCalled();
    h.confirm.mockResolvedValueOnce({ confirmed: true, reason: 'corp.example' });
    fireEvent.click(screen.getByRole('button', { name: 'Archive domain' }));
    await waitFor(() => expect(h.setStatus).toHaveBeenCalledWith({ name: 'corp.example', status: 'archived' }));
  });

  it('warns that the only token goes away, and gives new files for a second one', async () => {
    h.domain = domain();
    h.confirm.mockResolvedValue({ confirmed: true });
    render(<Domain />);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(h.revokeToken).toHaveBeenCalledWith({ name: 'corp.example', tokenId: 't1' }));
    expect(h.confirm.mock.calls[0][0].description).toContain('This is the only token');
    fireEvent.click(screen.getByRole('button', { name: 'New token' }));
    expect(await screen.findByText(/uses the new token at its next renewal/)).toBeInTheDocument();
    expect(h.createCode).toHaveBeenCalledWith({ name: 'corp.example' });
  });

  it('offers no action for an archived domain, and a clear text for an unknown one', () => {
    h.domain = domain({ status: 'archived', health: 'archived', tokens: [] });
    const view = render(<Domain />);
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New token' })).not.toBeInTheDocument();
    h.domain = undefined; h.error = { data: { code: 'NOT_FOUND' }, message: 'x' };
    view.rerender(<Domain />);
    expect(screen.getByText(/This domain does not exist/)).toBeInTheDocument();
  });
});

describe('Demo page', () => {
  it('creates the demo, shows its command and the five results, and removes it', async () => {
    const view = render(<Demo />);
    expect(screen.getAllByText('Refused.')).toHaveLength(4);
    fireEvent.change(screen.getByLabelText('Address of PKI Manager'), { target: { value: 'https://pki.corp.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create demo' }));
    expect(h.createDemo).toHaveBeenCalledWith({ pkiUrl: 'https://pki.corp.example', pkiTlsCaPem: undefined });
    h.domain = domain({ name: 'demo-1.test', demo: true, folder: 'pki-manager-demo', intermediates: [], activity: [] });
    h.list = [h.domain];
    await act(() => h.demoCreated({ name: 'demo-1.test' }));
    view.rerender(<Demo />);
    const panel = screen.getByRole('region', { name: 'Start the demo' });
    expect(panel).toHaveTextContent('sh -s -- pki-manager-demo \'https://pki.corp.example\' CODE');
    expect(panel).not.toHaveTextContent('sudo sh');
    h.confirm.mockResolvedValue({ confirmed: true });
    fireEvent.click(screen.getByRole('button', { name: 'Remove demo' }));
    await waitFor(() => expect(h.removeDemo).toHaveBeenCalledWith({ name: 'demo-1.test' }));
  });

  it('gives a new command after the page was closed', () => {
    h.domain = domain({ name: 'demo-1.test', demo: true, folder: 'pki-manager-demo' });
    h.list = [h.domain];
    render(<Demo />);
    expect(screen.getByRole('button', { name: 'Make the command' })).toBeEnabled();
  });
});

describe('Dashboard card', () => {
  it('is absent with no domain, and shows the stop date of the others', () => {
    const view = render(<WorkloadDomainsCard />);
    expect(view.container).toBeEmptyDOMElement();
    h.list = [domain(), domain({ id: 'd2', name: 'closed.example', status: 'archived' })];
    view.rerender(<WorkloadDomainsCard />);
    expect(screen.getByText(/Identities stop if not renewed/)).toBeInTheDocument();
    expect(screen.queryByText('closed.example')).not.toBeInTheDocument();
  });
});
