import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ activity: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ Link: ({ to, search, children }: { to: string; search: object; children: ReactNode }) => <a href={`${to}?${new URLSearchParams({ ...search })}`}>{children}</a> }));
vi.mock('@/lib/trpc', () => ({ trpc: { spiffe: { activity: { useQuery: h.activity } } } }));
import { DomainActivity } from './DomainActivity';

const item = (over: object) => ({ id: String(Math.random()), at: '2026-12-23T18:00:00.000Z', operation: 'spiffe.intermediate.sign', status: 'success', renewal: false, error: null, actorType: 'integration', actorName: 'SPIRE server of corp.example', ipAddress: '10.2.0.60', ...over });

beforeEach(() => {
  h.activity.mockReturnValue({ isError: false, data: { hasMore: true, items: [
    item({ renewal: true }),
    item({ operation: 'external.reject', status: 'failure', error: 'The token is revoked or not for a SPIRE server' }),
    item({ operation: 'spiffe.domain.stop', actorType: 'user', actorName: 'alex' }),
    item({ operation: 'spiffe.code.use', actorType: null, actorName: null }),
    item({}),
    item({ renewal: null, actorType: 'anonymous', actorName: 'anonymous' }),
  ] } });
});

it('says who did what, and separates the first signature from the renewals', () => {
  render(<DomainActivity domain="corp.example" domainId="d1" />);
  const rows = screen.getAllByRole('row').slice(1).map((r) => r.textContent);
  expect(rows[0]).toContain('Renew the intermediateSPIRE server of corp.example10.2.0.60OK');
  expect(rows[1]).toContain('Failed. The token is revoked');
  expect(rows[2]).toContain('Stop signingalex');
  expect(rows[3]).toContain('The install command');
  expect(rows[4]).toContain('Sign the first intermediate');
  expect(rows[5]).toContain('Sign the intermediateNo login');
  expect(screen.getByRole('link', { name: 'See the changes and signatures in the audit log' })).toHaveAttribute('href', '/audit?object=d1');
});

it('filters and shows more', () => {
  render(<DomainActivity domain="corp.example" domainId="d1" />);
  const last = () => h.activity.mock.calls.at(-1)![0];
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(last()).toEqual({ name: 'corp.example', kind: undefined, failures: undefined, limit: 40 });
  fireEvent.click(screen.getByRole('button', { name: 'People' }));
  fireEvent.click(screen.getByRole('button', { name: 'Only failures' }));
  expect(last()).toEqual({ name: 'corp.example', kind: 'people', failures: true, limit: 20 });
});

it('tells a person without the admin role why there is no activity', () => {
  h.activity.mockReturnValue({ isError: true, error: { message: 'Admin role required', data: { code: 'FORBIDDEN' } } });
  render(<DomainActivity domain="corp.example" domainId="d1" />);
  expect(screen.getByText(/can see the activity/)).toHaveTextContent('Only a person with the admin role can see the activity.');
  expect(screen.queryByRole('button', { name: 'People' })).toBeNull();
});
