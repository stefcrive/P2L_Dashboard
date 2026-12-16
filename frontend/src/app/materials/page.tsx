import { MaterialsDashboard } from '@/components/materials-dashboard';

export default async function MaterialsPage({
  searchParams,
}: {
  searchParams: Promise<{ lowStockOnly?: string }>;
}) {
  const { lowStockOnly } = await searchParams;
  return (
    <MaterialsDashboard
      key={lowStockOnly}
      initialLowStock={lowStockOnly === '1'}
    />
  );
}
