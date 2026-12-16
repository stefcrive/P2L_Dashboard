import { LabBookDashboard } from '@/components/operations/lab-book-dashboard';

export default async function LabBookPage({
  searchParams,
}: {
  searchParams: Promise<{
    period?: string;
    entry?: string;
    due?: string;
    add?: string;
  }>;
}) {
  const params = await searchParams;
  const period = (['past', 'today', 'upcoming', 'all'] as const).find(
    (value) => value === params.period
  );
  return (
    <LabBookDashboard
      key={JSON.stringify(params)}
      initialPeriod={period}
      initialDue={params.due === '1'}
      initialEntry={params.entry}
      initialAdd={params.add === '1'}
    />
  );
}
