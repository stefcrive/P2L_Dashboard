import { KnowledgeBaseDashboard } from '@/components/knowledge/knowledge-base-dashboard';

export default async function KnowledgePage({
  searchParams: searchParamsPromise,
}: {
  searchParams?: Promise<{ tab?: string; scope?: string }>;
}) {
  const searchParams = await searchParamsPromise;
  const requested = searchParams?.tab;
  const initialTab = (
    ['chat', 'forum', 'ask', 'processing', 'review', 'engines', 'library'] as const
  ).find((tab) => tab === requested);
  return (
    <KnowledgeBaseDashboard
      key={`${initialTab}:${searchParams?.scope}`}
      initialTab={initialTab}
      labScope={searchParams?.scope === 'lab'}
    />
  );
}
