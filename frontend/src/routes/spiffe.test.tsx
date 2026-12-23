import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  list: [] as unknown[], domain: undefined as unknown, error: null as unknown, changesAllowed: true,
  create: vi.fn(), renewKit: vi.fn(), revokeToken: vi.fn(), setStatus: vi.fn(), confirm: vi.fn(), toastError: vi.fn(), saveBlob: vi.fn(),
  created: undefined as unknown as (data: unknown) => void, renewed: undefined as unknown as (data: unknown) => void,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options, useSearch: () => ({ domain: 'corp.example' }) }),
  Link: ({ children, to, search }: { children: ReactNode; to: string; search?: { domain?: string } }) => <a href={search?.domain ? `${to}?domain=${search.domain}` : to}>{children}</a>,
  Outlet: () => null, useMatchRoute: () => () => true, useNavigate: () => vi.fn(),
}));
vi.mock('@/lib/spiffe', async (original) => ({ ...(await original<object>()), saveBlob: h.saveBlob }));
vi.mock('@/components/ui', () => ({ useConfirm: () => h.confirm, useToast: () => ({ error: h.toastError, success: vi.fn() }) }));
vi.mock('@/lib/trpc', () => {
  const invalidate = vi.fn();
  return { trpc: {
    useUtils: () => ({ spiffe: { list: { invalidate }, get: { invalidate } }, ca: { list: { invalidate } } }),
    spiffe: {
      policy: { useQuery: () => ({ data: { changesAllowed: h.changesAllowed } }) },
      list: { useQuery: () => ({ data: h.list }) },
      get: { useQuery: () => ({ data: h.domain, error: h.error, isError: Boolean(h.error) }) },
      create: { useMutation: (o: { onSuccess: (data: unknown) => void }) => { h.created = o.onSuccess; return { mutate: h.create }; } },
      renewKit: { useMutation: (o: { onSuccess: (data: unknown) => void }) => { h.renewed = o.onSuccess; return { mutate: h.renewKit }; } },
      revokeToken: { useMutation: () => ({ mutate: h.revokeToken }) },
      setStatus: { useMutation: () => ({ mutate: h.setStatus }) },
    },
  } };
});
import { act } from '@testing-library/react';
import { WorkloadDomainsCard } from './index';
import { Route as DomainRoute } from './spiffe.domain';
import { Route as NewRoute } from './spiffe.domains.new';
import { SpiffeOverview } from './spiffe';

const NewDomain = NewRoute.options.component as ComponentType;
const Domain = DomainRoute.options.component as ComponentType;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000 + 60_000).toISOString();
const files = [
  { path: 'compose.yaml', content: 'services: {}', mode: 0o644 },
  { path: 'secrets/token.env', content: 'VAULT_TOKEN=pkimg_secret', mode: 0o600 },
];
const domain = (over: object = {}) => ({
  id: 'd1', name: 'corp.example', status: 'active', health: 'healthy', caId: 'root', nodeCaId: 'node', serverAddress: 'spire.corp.example', pkiUrl: 'https://pki.corp.example',
  createdAt: inDays(-1), identitiesStopAt: inDays(6), renewalExpectedAt: inDays(3), lastSignedAt: inDays(-1), activeTokens: 1, tokenLastSeen: inDays(-1),
  rootPem: 'ROOT', rootNotAfter: inDays(3650),
  tokens: [{ id: 't1', tokenPrefix: 'pkimg_abc', lastSeen: null, createdAt: inDays(-1) }],
  intermediates: [{ id: 'i1', serialNumber: '4fa109', notBefore: inDays(-1), notAfter: inDays(6), ipAddress: '10.2.0.60', createdAt: inDays(-1) }],
  activity: [{ id: 'a1', at: inDays(-1), operation: 'spiffe.intermediate.sign', status: 'failure', error: 'The CSR must ask for spiffe://corp.example' }], ...over,
});

beforeEach(() => { vi.clearAllMocks(); Object.assign(h, { list: [], domain: undefined, error: null, changesAllowed: true }); });

describe('Workload Identity overview', () => {
  it('gives a new user one thing to do', () => {
    render(<SpiffeOverview />);
    expect(screen.getByRole('heading', { name: 'Set up your first domain' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New domain' })).toHaveAttribute('href', '/spiffe/domains/new');
  });

  it('shows the stop date of each domain and warns about the late and the expired ones', () => {
    h.list = [domain(), domain({ id: 'd2', name: 'late.example', health: 'renewal_late' }), domain({ id: 'd3', name: 'old.example', health: 'expired', identitiesStopAt: inDays(-3) })];
    render(<SpiffeOverview />);
    expect(screen.getByText('late.example: the renewal is late')).toBeInTheDocument();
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

  it('creates the domain, then shows the files and waits for the identity server', async () => {
    const view = render(<NewDomain />);
    type('Domain name', 'Corp.Example');
    type('Address of the identity server', 'spire.corp.example');
    type('Address of PKI Manager', 'https://pki.corp.example');
    fireEvent.click(screen.getByLabelText('PKI Manager uses a TLS certificate of a private CA'));
    expect(screen.getByRole('button', { name: 'Create domain' })).toBeDisabled();
    type('Certificate of that CA (PEM)', '-----BEGIN CERTIFICATE-----');
    fireEvent.click(screen.getByRole('button', { name: 'Create domain' }));
    expect(h.create).toHaveBeenCalledWith({ name: 'corp.example', serverAddress: 'spire.corp.example', pkiUrl: 'https://pki.corp.example', pkiTlsCaPem: '-----BEGIN CERTIFICATE-----' });

    act(() => h.created({ name: 'corp.example', token: 'pkimg_secret', folder: 'spire-corp-example', files }));
    expect(screen.getByText(/Waiting for the first request/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Files of the identity server' })).toHaveTextContent('docker compose up -d');
    fireEvent.click(screen.getByRole('button', { name: 'Download files' }));
    expect(h.saveBlob).toHaveBeenCalledWith(expect.any(Uint8Array), 'application/x-tar', 'spire-corp-example.tar');

    h.domain = domain({ intermediates: [] });
    view.rerender(<NewDomain />);
    expect(screen.getByText(/The CSR must ask for spiffe:\/\/corp.example/)).toBeInTheDocument();
    h.domain = domain();
    view.rerender(<NewDomain />);
    expect(screen.getByText('The root signed the intermediate.')).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: 'New token and files' }));
    expect(h.renewKit).toHaveBeenCalledWith({ name: 'corp.example' });
    act(() => h.renewed({ files }));
    expect(screen.getByText(/uses the new token at its next renewal/)).toBeInTheDocument();
  });

  it('offers no action for an archived domain, and a clear text for an unknown one', () => {
    h.domain = domain({ status: 'archived', health: 'archived', tokens: [] });
    const view = render(<Domain />);
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New token and files' })).not.toBeInTheDocument();
    h.domain = undefined; h.error = { data: { code: 'NOT_FOUND' }, message: 'x' };
    view.rerender(<Domain />);
    expect(screen.getByText(/This domain does not exist/)).toBeInTheDocument();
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
