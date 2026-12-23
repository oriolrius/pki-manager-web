import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditListInput, validateAuditSearch, type AuditSearch } from '@/lib/audit';

const h = vi.hoisted(() => ({ navigate: vi.fn(), list: vi.fn(), refetch: vi.fn(), search: {} as AuditSearch }));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options, useSearch: () => h.search, useNavigate: () => h.navigate }),
  Link: ({ to, params, children, onClick }: { to: string; params?: { id: string }; children: ReactNode; onClick?: () => void }) => <a onClick={(e) => { e.preventDefault(); onClick?.(); }} href={params ? to.replace('$id', params.id) : to}>{children}</a>,
}));
vi.mock('@/lib/trpc', () => ({ trpc: { audit: { list: { useQuery: h.list } } } }));

import { Route } from './audit';
const Page = Route.options.component as ComponentType;

const row = (over: object = {}) => ({
  id: 'r1', timestamp: '2026-12-23T18:00:00.000Z', operation: 'ca.create', entityType: 'ca', entityId: 'ca-1', status: 'success',
  details: { subject: 'CN=Test' }, ipAddress: '10.0.0.7', kmsOperationId: null, actorType: 'user', actorId: 'sub-1', actorName: 'alex', ...over,
});
const show = (items: object[], totalCount = items.length, hasMore = totalCount > items.length) => {
  h.list.mockReturnValue({ data: { items, totalCount, hasMore }, refetch: h.refetch, isLoading: false, isError: false });
  return render(<Page />);
};
/** The search after the last navigation. */
const next = () => (h.navigate.mock.calls.at(-1)![0] as { search: (s: AuditSearch) => AuditSearch }).search(h.search);

beforeEach(() => { vi.clearAllMocks(); h.search = {}; });

describe('Audit log page', () => {
  it('shows who did what, from where, and the reason of a failure', () => {
    show([row(), row({ id: 'r2', operation: 'new.thing', status: 'failure', details: { error: 'The key store is sealed' }, actorType: null, actorId: null, actorName: null })]);
    const [, first, second] = screen.getAllByRole('row');
    expect(first).toHaveTextContent('Create a CA');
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
    expect(next()).toEqual({ area: 'pki', object: 'ca-1' }); // without the area, a key store row disappears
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
      expect(next()).toEqual({ page: 4, after: 'r1' });
    } finally { vi.useRealTimers(); }
  });

  it('keeps the typed text correct when the URL changes', () => {
    vi.useFakeTimers();
    try {
      h.search = { result: 'failure' };
      h.list.mockReturnValue({ data: { items: [], totalCount: 0 }, isLoading: false, isError: false });
      const { rerender } = render(<Page />);
      const who = () => screen.getByLabelText<HTMLInputElement>('Who');
      fireEvent.change(who(), { target: { value: 'al' } });
      act(() => { vi.advanceTimersByTime(300); });
      fireEvent.change(who(), { target: { value: 'ale' } }); // before the router has 'al'
      h.search = { result: 'failure', who: 'al' };
      rerender(<Page />);
      expect(who().value).toBe('ale');
      act(() => { vi.advanceTimersByTime(300); });
      expect(next()).toEqual({ result: 'failure', who: 'ale' });
      h.search = { result: 'failure', who: 'ale' };
      rerender(<Page />);

      // A text that waits does not come back after "Remove the filters".
      h.navigate.mockClear();
      fireEvent.change(who(), { target: { value: 'alex' } });
      fireEvent.click(screen.getByText('Remove the filters'));
      h.search = {};
      rerender(<Page />);
      act(() => { vi.advanceTimersByTime(1000); });
      expect(who().value).toBe('');
      expect(h.navigate).not.toHaveBeenCalled();

      // A year that is not complete is not sent, and stays in the field.
      const from = screen.getByLabelText<HTMLInputElement>('From');
      fireEvent.change(from, { target: { value: '0202-12-23' } });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(h.navigate).not.toHaveBeenCalled();
      expect(from.value).toBe('0202-12-23');
      fireEvent.change(from, { target: { value: '2026-12-23' } });
      act(() => { vi.advanceTimersByTime(300); });
      expect(next()).toEqual({ from: '2026-12-23' });
    } finally { vi.useRealTimers(); }
  });

  it('tells a person without the admin role why there is no log', () => {
    h.list.mockReturnValue({ isError: true, isLoading: false, error: { message: 'Admin role required', data: { code: 'FORBIDDEN' } } });
    render(<Page />);
    expect(screen.getByRole('alert')).toHaveTextContent('Only a person with the admin role can read the audit log.');
    expect(screen.queryByRole('search')).toBeNull();
    const { retry } = h.list.mock.calls[0][1] as { retry: (count: number, e: object) => boolean };
    expect(retry(0, { data: { code: 'FORBIDDEN' } })).toBe(false);
    expect(retry(0, {})).toBe(true);
  });

  it('waits for the new result before a change of page, and goes back to the newest rows', () => {
    h.search = { page: 2, after: 'r0' };
    h.list.mockReturnValue({ data: { items: [row()], totalCount: 170, hasMore: true }, isPlaceholderData: true, isLoading: false, isError: false });
    render(<Page />);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.queryByText('Remove the filters')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(next()).toEqual({});
  });

  it('goes back next to the first row, also to page 1, and Refresh gives the newest rows', () => {
    h.search = { page: 3, after: 'r0' };
    const view = show([row(), row({ id: 'r2' })], 102, false);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(next()).toEqual({ page: 2, before: 'r1' });
    h.search = { page: 2, after: 'r0' };
    view.rerender(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(next()).toEqual({ before: 'r1' });
    h.search = { before: 'r9' };
    view.rerender(<Page />);
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(next()).toEqual({});
    h.search = { after: 'r9' };
    view.rerender(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(next()).toEqual({});
    expect(h.refetch).not.toHaveBeenCalled();
  });

  it('can go to the older rows when the count is less than before', () => {
    h.search = { page: 2, after: 'r0' };
    show([row()], 100, true);
    expect(screen.getByText('100 rows. Page 2 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
  });

  it('goes from a page that does not exist to a page that can exist', () => {
    h.search = { page: 5 };
    show([], 60);
    expect(screen.getByText('This page is empty.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(next()).toEqual({ page: 2 });
  });

  it.each(['certificate.delete', 'certificate.bulkDelete'])('has no link to an object that was deleted (%s)', (operation) => {
    show([row({ operation, entityType: 'certificate' }), row({ id: 'r2', operation: 'ca.delete', status: 'failure' })]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]);
    expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument();
  });

  it('has no link to an object from a key store row', () => {
    show([row({ operation: 'kms.sign_certificate', entityType: 'certificate' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Only this object' })).toBeInTheDocument();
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
    expect(validateAuditSearch({ area: 'toString', result: 'x', from: '0002-12-23', to: '2026-02-31', page: '-1', who: ' ' })).toEqual({});
  });

  it('includes the last day, and hides internal rows only when there is no area', () => {
    const input = auditListInput({ from: '2026-12-23', to: '2026-12-23', page: 2 });
    expect(input.endDate! - input.startDate!).toBe(86_399);
    expect(input).toMatchObject({ includeInternal: false, limit: 50, offset: 50 });
    expect(auditListInput({ page: 2, after: 'r1' })).toMatchObject({ offset: 0, after: 'r1' });
    expect(auditListInput({ area: 'keys' }).includeInternal).toBeUndefined();
  });
});
