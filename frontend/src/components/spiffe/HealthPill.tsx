import { HEALTH, type DomainHealth } from '@/lib/spiffe';

const TONE = {
  ok: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warn: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  bad: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  off: 'bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200',
} as const;

export function HealthPill({ health }: { health: DomainHealth }) {
  const { label, tone, help } = HEALTH[health];
  return <span title={help} className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${TONE[tone]}`}>{label}</span>;
}
