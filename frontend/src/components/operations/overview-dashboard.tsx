'use client';

import Link from 'next/link';
import type { Route } from 'next';
import {
  ArrowRight,
  Boxes,
  FileText,
  FlaskConical,
  Plus,
  RefreshCw,
  Wrench,
} from 'lucide-react';
import { useOperationsSummary } from '@/lib/operations/use-summary';
import {
  useLabEntries,
  academicEntryTypes,
  type LabEntry,
} from '@/lib/lab-book/entries';
import {
  formatRecordDate,
  recordPeriod,
  useLabClock,
} from '@/lib/lab-book/chronology';
import {
  EmptyState,
  PageHeader,
  SectionPanel,
  StatusPill,
} from '@/components/dashboard/primitives';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

function statusTone(status: string) {
  if (
    [
      'completed',
      'verified',
      'validated',
      'released',
      'paid',
      'parsed',
    ].includes(status)
  )
    return 'success';
  if (['failed', 'overdue', 'void', 'error'].includes(status)) return 'danger';
  if (['draft', 'scheduled', 'sent', 'queued'].includes(status))
    return 'warning';
  if (['running', 'in_progress', 'analysing'].includes(status))
    return 'primary';
  return 'neutral';
}

function label(value: string) {
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function labRecord(entry: LabEntry, now: Date) {
  const period = recordPeriod(entry, now);
  return {
    id: entry.id,
    title: entry.title,
    detail: entry.subject ?? entry.asset?.name ?? entry.project_reference,
    area: label(entry.entry_type),
    status: entry.status,
    occurredAt: entry.occurred_at,
    period,
    date:
      period === 'today'
        ? 'Today'
        : formatRecordDate(entry.occurred_at, entry.date_precision),
    href: `/lab-book?period=${period}&entry=${encodeURIComponent(entry.id)}` as const,
  };
}

function RecordTable({
  rows,
  empty,
}: {
  rows: Array<{
    id: string;
    title: string;
    detail: string | null;
    date: string;
    status: string;
    area: string;
    href: Route;
  }>;
  empty: string;
}) {
  if (!rows.length)
    return (
      <div className="px-panel py-4 text-xs text-muted-foreground">{empty}</div>
    );
  return (
    <Table className="min-w-[545px] table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead className="w-[108px]">Date</TableHead>
          <TableHead>Record</TableHead>
          <TableHead className="w-[132px]">Type</TableHead>
          <TableHead className="w-[104px]">Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id}>
            <TableCell
              className={
                row.date === 'Today'
                  ? 'font-medium text-primary'
                  : 'text-muted-foreground'
              }
            >
              {row.date}
            </TableCell>
            <TableCell>
              <Link
                href={row.href}
                className="block truncate py-1 font-medium hover:text-primary hover:underline"
                title={[row.title, row.detail].filter(Boolean).join(' · ')}
              >
                {row.title}
              </Link>
            </TableCell>
            <TableCell className="truncate" title={row.area}>
              {row.area}
            </TableCell>
            <TableCell>
              <StatusPill tone={statusTone(row.status)}>
                {label(row.status)}
              </StatusPill>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function OverviewDashboard() {
  const summaryQuery = useOperationsSummary(true);
  const entriesQuery = useLabEntries(true);
  const now = useLabClock();
  const summary = summaryQuery.data;
  const busy = summaryQuery.isFetching || entriesQuery.isFetching;
  const refresh = () =>
    void Promise.all([summaryQuery.refetch(), entriesQuery.refetch()]);

  const records = (entriesQuery.data ?? [])
    .filter((entry) => !academicEntryTypes.includes(entry.entry_type))
    .map((entry) => labRecord(entry, now));
  const scheduled = records
    .filter(
      (row) =>
        row.period !== 'past' &&
        !['completed', 'cancelled', 'failed'].includes(row.status)
    )
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .slice(0, 6);
  const activity = [
    ...records.filter(
      (row) =>
        !['scheduled', 'queued'].includes(row.status) &&
        (row.period === 'past' ||
          ['completed', 'cancelled', 'failed'].includes(row.status))
    ),
    ...(summary?.recentActivity ?? [])
      .filter((item) => item.kind !== 'lab_book')
      .map((item) => ({
        ...item,
        area: label(item.kind),
        date: formatRecordDate(item.occurredAt, 'day'),
        href:
          item.kind === 'invoice'
            ? ('/clients' as const)
            : ('/results' as const),
      })),
  ]
    .filter((row) => new Date(row.occurredAt) <= now)
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
    .slice(0, 10);

  const work = [
    {
      label: 'Maintenance due',
      count: summary?.maintenanceDue,
      href: '/lab-book?period=all&due=1',
      icon: Wrench,
    },
    {
      label: 'Low-stock items',
      count: summary?.metrics.lowStock,
      href: '/materials?lowStockOnly=1',
      icon: Boxes,
    },
    {
      label: 'Draft results',
      count: summary?.pendingResults,
      href: '/results',
      icon: FlaskConical,
    },
    {
      label: 'Open invoices',
      count: summary?.metrics.openInvoices,
      href: '/clients',
      icon: FileText,
    },
  ] as const;

  return (
    <div className="space-y-workspace">
      <PageHeader
        title="Overview"
        actions={
          <>
            <Button
              variant="outline"
              size="icon"
              aria-label="Refresh overview"
              title="Refresh overview"
              onClick={refresh}
              disabled={busy}
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', busy && 'animate-spin')}
              />
            </Button>
            <Button asChild variant="outline">
              <Link href="/queue">Sample queue</Link>
            </Button>
            <Button asChild>
              <Link href="/lab-book?add=1">
                <Plus className="mr-1 h-4 w-4" />
                Add record
              </Link>
            </Button>
          </>
        }
      >
        <time
          className="hidden text-xs text-muted-foreground sm:inline"
          suppressHydrationWarning
        >
          {now.toLocaleString('en-GB', {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })}
        </time>
      </PageHeader>

      {summaryQuery.isError && (
        <EmptyState
          error
          title="Operations summary unavailable"
          description={summaryQuery.error.message}
          action={
            <Button variant="outline" onClick={refresh}>
              Retry
            </Button>
          }
        />
      )}
      {entriesQuery.isError && (
        <EmptyState
          error
          title="Lab records unavailable"
          description={entriesQuery.error.message}
          action={
            <Button variant="outline" onClick={refresh}>
              Retry
            </Button>
          }
        />
      )}
      <div className="grid items-start gap-workspace lg:grid-cols-[minmax(0,1fr)_minmax(248px,25%)]">
        <SectionPanel
          title="Lab schedule"
          bodyClassName="p-0"
          actions={
            <>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/lab-book?period=today">Today</Link>
              </Button>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/lab-book?period=upcoming">
                  Upcoming <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
                </Link>
              </Button>
            </>
          }
        >
          <RecordTable
            rows={scheduled}
            empty={
              entriesQuery.isPending
                ? 'Loading schedule…'
                : entriesQuery.isError
                  ? 'Schedule unavailable'
                  : 'No scheduled records'
            }
          />
        </SectionPanel>
        <div className="space-y-workspace lg:row-span-2">
          <SectionPanel title="Needs attention" bodyClassName="p-0">
            <ul className="divide-y">
              {work.map(({ label, count, href, icon: Icon }) => (
                <li key={label}>
                  <Link
                    href={href}
                    className="flex h-9 items-center gap-2 px-panel text-xs hover:bg-muted"
                  >
                    <Icon className="h-4 w-4 text-muted-foreground" />
                    {label}
                    <strong
                      className={cn(
                        'ml-auto tabular-nums',
                        count ? 'text-primary' : 'text-muted-foreground'
                      )}
                    >
                      {count?.toLocaleString() ?? '—'}
                    </strong>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                  </Link>
                </li>
              ))}
            </ul>
          </SectionPanel>
          {summary && (
            <SectionPanel
              title="Lab records"
              bodyClassName="divide-y p-0 text-xs"
            >
              <Link
                href="/results#workbooks"
                className="flex justify-between px-panel py-2 hover:bg-muted"
              >
                Imported workbooks{' '}
                <strong>{summary.metrics.workbooks.toLocaleString()}</strong>
              </Link>
              <Link
                href="/results"
                className="flex justify-between px-panel py-2 hover:bg-muted"
              >
                Measurements{' '}
                <strong>{summary.metrics.measurements.toLocaleString()}</strong>
              </Link>
              <div className="flex justify-between gap-2 px-panel py-2">
                Last restore test{' '}
                <span>
                  {summary.lastBackupAt
                    ? formatRecordDate(summary.lastBackupAt, 'day')
                    : '—'}
                </span>
              </div>
            </SectionPanel>
          )}
        </div>
        <SectionPanel
          title="Recent activity"
          bodyClassName="p-0"
          actions={
            <Button variant="ghost" size="sm" asChild>
              <Link href="/lab-book?period=past">
                Past records <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
              </Link>
            </Button>
          }
        >
          <RecordTable
            rows={activity}
            empty={
              entriesQuery.isPending || summaryQuery.isPending
                ? 'Loading activity…'
                : 'No recent activity'
            }
          />
        </SectionPanel>
      </div>
    </div>
  );
}
