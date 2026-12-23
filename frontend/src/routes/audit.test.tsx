import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditListInput, validateAuditSearch, type AuditSearch } from '@/lib/audit';

const h = vi.hoisted(() => ({ navigate: vi.fn(), list: vi.fn(), refetch: vi.fn(), search: {} as AuditSearch }));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options, useSearch: () => h.search, useNavigate: () => h.navigate }),
  Link: ({ to, params, children }: { to: string; params?: { id: string }; children: ReactNode }) => <a href={params ? to.replace('$id', params.id) : to}>{children}</a>,
}));
vi.mock('@/lib/trpc', () => ({ trpc: { audit: { list: { useQuery: h.list } } } }));

import { Route } from './audit';
const Page = Route.options.component as ComponentType;

const row = (over: object = {}) => ({
  id: 'r1', timestamp: '2026-12-23T18:00:00.000Z', operation: 'ca.create', entityType: 'ca', entityId: 'ca-1', status: 'success',
  details: { subject: 'CN=Test' }, ipAddress: '10.0.0.7', kmsOperationId: null, actorType: 'user', actorId: 'sub-1', actorName: 'alex', ...over,
});
const show = (items: object[], totalCount = items.length) => {
  h.list.mockReturnValue({ data: { items, totalCount }, refetch: h.refetch, isLoading: false, isError: false });
  render(<Page />);
};
/** The search after the last navigation. */
const next = () => (h.navigate.mock.calls.at(-1)![0] as { search: (s: AuditSearch) => AuditSearch }).search(h.search);

beforeEach(() => { vi.clearAllMocks(); h.search = {}; });

describe('Audit log page', () => {
  it('shows who did what, from where, and the reason of a failure', () => {
    show([row(), row({ id: 'r2', operation: 'new.thing', status: 'failure', details: { error: 'The key store is sealed' }, actorType: null, actorId: null, actorName: null })]);
    const [, first, second] = screen.getAllByRole('row');
    expect(first).toHaveTextContent('CA created');
    expect(first).toHaveTextContent('alexUser');
    expect(first).toHaveTextContent('10.0.0.7');
    expect(second).toHaveTextContent('new.thing');
    expect(second).toHaveTextContent('Not recorded');
    expect(second).toHaveTextContent('The key store is sealed');
  });

  it('opens the details of a row, and filters by its object', () => {
    h.search = { area: 'pki' };
    show([row()]);
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText(/"subject": "CN=Test"/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/cas/ca-1');
    fireEvent.click(screen.getByRole('button', { name: 'Only this object' }));
    expect(next()).toEqual({ object: 'ca-1' });
  });

  it('puts the filters in the URL, and starts again at page 1', () => {
    vi.useFakeTimers();
    try {
      h.search = { page: 3 };
      show([row()], 170);
      const filters = within(screen.getByRole('search'));
      fireEvent.change(filters.getByLabelText('Area'), { target: { value: 'ssh' } });
      expect(next()).toEqual({ area: 'ssh' });
      fireEvent.change(filters.getByLabelText('Result'), { target: { value: 'failure' } });
      expect(next()).toEqual({ result: 'failure' });
      h.navigate.mockClear();
      fireEvent.change(filters.getByLabelText('Who'), { target: { value: 'al' } });
      expect(h.navigate).not.toHaveBeenCalled(); // not at each key
      act(() => { vi.advanceTimersByTime(300); });
      expect(next()).toEqual({ who: 'al' });
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(next()).toEqual({ page: 4 });
    } finally { vi.useRealTimers(); }
  });

  it('does not refresh by itself, because each read is a row too', () => {
    show([]);
    expect(h.list.mock.calls[0][1]).toMatchObject({ refetchOnWindowFocus: false });
    expect(h.list.mock.calls[0][1]).not.toHaveProperty('refetchInterval');
    expect(screen.getByText('The log is empty.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(h.refetch).toHaveBeenCalledTimes(1);
  });
});

describe('audit search', () => {
  it('drops values that are not valid', () => {
    expect(validateAuditSearch({ area: 'toString', result: 'x', from: '2026-13-99', to: 'soon', page: '-1', who: ' ' })).toEqual({});
  });

  it('includes the last day, and hides internal rows only when there is no area', () => {
    const input = auditListInput({ from: '2026-12-23', to: '2026-12-23', page: 2 });
    expect(input.endDate! - input.startDate!).toBe(86_399);
    expect(input).toMatchObject({ includeInternal: false, limit: 50, offset: 50 });
    expect(auditListInput({ area: 'keys' }).includeInternal).toBeUndefined();
  });
});
