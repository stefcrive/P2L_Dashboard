import { ExternalLink, FileText } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import {
  PageHeader,
  SectionPanel,
  StatusPill,
} from '@/components/dashboard/primitives';
import { Button } from '@/components/ui/button';
import { getKnowledgePassage } from '@/lib/knowledge/retrieval';

export const dynamic = 'force-dynamic';

export default async function KnowledgePassagePage({
  params: paramsPromise,
}: {
  params: Promise<{ chunkId: string }>;
}) {
  const params = await paramsPromise;
  const passage = await getKnowledgePassage(Number(params.chunkId));
  if (!passage) notFound();

  return (
    <div className="space-y-workspace">
      <PageHeader
        title={passage.subject || passage.sourceName}
        actions={
          <>
          <Button asChild size="sm" variant="outline"><Link href="/knowledge">Back to Knowledge</Link></Button>
          <Button asChild size="sm" variant="outline">
            <a
              href={`/api/knowledge/sources/${passage.sourceId}/content`}
              target="_blank"
              rel="noreferrer"
            >
              Open source document
              <ExternalLink className="ml-2 h-3.5 w-3.5" />
            </a>
          </Button>
          </>
        }
      />

      <SectionPanel
        title={`Indexed passage · KB:${passage.chunkId}`}
        description={`${passage.sourceName} · lines ${passage.startLine}–${passage.endLine}`}
        actions={
          <div className="flex flex-wrap gap-1.5">
            {passage.engineNames.map((engine) => (
              <StatusPill key={engine} tone="primary">
                {engine}
              </StatusPill>
            ))}
          </div>
        }
      >
        <div className="mb-4 flex items-start gap-2 border-b pb-4 text-[11px] text-muted-foreground">
          <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
          <div className="min-w-0">
            <p>{passage.author || 'Unknown author'}</p>
            <p
              className="mt-1 truncate font-mono text-[9px]"
              title={passage.sourcePath}
            >
              {passage.sourcePath}
            </p>
          </div>
        </div>
        <p className="whitespace-pre-wrap text-sm leading-7 text-foreground">
          {passage.content}
        </p>
      </SectionPanel>
    </div>
  );
}
