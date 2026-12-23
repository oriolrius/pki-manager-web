import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationsPage } from './IntegrationsPage';

const { register, invalidate } = vi.hoisted(() => ({ register: vi.fn(), invalidate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children, search }: { children: React.ReactNode; search: { domain: string } }) => <a href={search.domain}>{children}</a> }));
vi.mock('@/components/ui', () => ({
  useConfirm: () => vi.fn(), useToast: () => ({ error: vi.fn(), success: vi.fn() }),
}));
vi.mock('@/lib/trpc', () => ({ trpc: {
  useUtils: () => ({ integration: { list: { invalidate } } }),
  integration: {
    list: { useQuery: () => ({ data: [{ id: 'scep', name: 'MDM gateway', kind: 'scep', status: 'active', certificatesCount: 12, caSubjectDn: 'CN=Devices', tokenPrefix: 'pkimg_prefix' }, { id: 'spire', name: 'SPIRE server of corp.example', kind: 'spire', status: 'active', certificatesCount: 0, caSubjectDn: 'CN=SPIFFE root,O=corp.example', tokenPrefix: 'pkimg_spire' }] }) },
    register: { useMutation: () => ({ mutate: register, isPending: false }) },
    revoke: { useMutation: () => ({ mutate: vi.fn() }) },
  },
  ca: { list: { useQuery: (input: { purpose?: string }) => ({ data: [{ id: 'ca', subject: 'CN=Devices', purpose: 'general' }, { id: 'root', subject: 'CN=SPIFFE root,O=corp.example', purpose: 'spiffe_root' }].filter((ca) => !input.purpose || ca.purpose === input.purpose) }) } },
} }));

beforeEach(() => { vi.clearAllMocks(); });
describe('IntegrationsPage', () => {
  it('sends the user to the domain for a SPIRE token, and does not offer its CA', () => {
    render(<IntegrationsPage />);
    expect(screen.getByRole('link', { name: 'See the domain' })).toHaveAttribute('href', 'corp.example');
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add Integration' }));
    expect(screen.queryByRole('option', { name: /SPIFFE root/ })).not.toBeInTheDocument();
  });

  it('shows the integration type and generic certificate count', () => {
    render(<IntegrationsPage />);
    expect(screen.getByRole('heading', { name: 'Integrations' })).toBeInTheDocument();
    expect(screen.getByText('MDM gateway')).toBeInTheDocument();
    expect(screen.getByText('SCEP')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.queryByText('K8s Clusters')).not.toBeInTheDocument();
  });
  it('registers a dedicated SCEP identity through the generic integration API', () => {
    render(<IntegrationsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Integration' }));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'scep' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Intune' } });
    fireEvent.change(screen.getByLabelText('Bound CA'), { target: { value: 'ca' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Integration' }));
    expect(register).toHaveBeenCalledWith({ name: 'Intune', kind: 'scep', caId: 'ca', description: undefined });
  });
});
