import Link from 'next/link';

import { PageHeader } from '@/components/dashboard/primitives';
import { KnowledgeReviewQueue } from '@/components/knowledge/knowledge-review-queue';
import { Button } from '@/components/ui/button';

export default async function ProcessingJobReviewPage({
  params: paramsPromise,
}: {
  params: Promise<{ jobId: string }>;
}) {
  const params = await paramsPromise;
  return (
    <div className="space-y-workspace">
      <PageHeader
        title={`Review job #${params.jobId} before embedding`}
        actions={
          <Button asChild size="sm" variant="outline">
            <Link href="/knowledge?tab=processing">Back to processing</Link>
          </Button>
        }
      />

      <KnowledgeReviewQueue jobId={params.jobId} />
    </div>
  );
}
