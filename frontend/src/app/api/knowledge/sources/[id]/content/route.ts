import { hydrateKnowledgePath } from '@/lib/cloud/knowledge-files';
import {sourceResponse} from '@/lib/knowledge/source-response';
import path from 'node:path';

import { NextResponse } from 'next/server';

import {
  assertPathInsideRepository,
  getKnowledgeConfig,
} from '@/lib/knowledge/config';
import { getKnowledgeDatabase } from '@/lib/knowledge/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.pdf': 'application/pdf',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const database = await getKnowledgeDatabase();
    const result = await database.query<{
      source_path: string;
      source_name: string;
      sha256:string;
    }>(`SELECT source_path, source_name,sha256 FROM kb.visible_sources s WHERE s.id = $1
       AND coalesce(s.metadata->>'heldMessages','0')='0'
       AND s.message_count>0 AND s.message_count=(SELECT count(*) FROM kb.visible_messages m WHERE m.source_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM kb.cleanup_files f WHERE f.source_path=s.source_path)
       AND NOT EXISTS (SELECT 1 FROM kb.review_items r WHERE r.source_path=s.source_path AND r.status<>'kept')`, [
      Number((await context.params).id),
    ]);
    const source = result.rows[0];
    if (!source) {
      return NextResponse.json(
        { error: 'Knowledge source not found.' },
        { status: 404 }
      );
    }

    const config = getKnowledgeConfig();
    const requestedPath = path.isAbsolute(source.source_path)
      ? source.source_path
      : path.resolve(config.repositoryRoot, source.source_path);
    await hydrateKnowledgePath(requestedPath,source.sha256);
    const sourcePath = assertPathInsideRepository(requestedPath);
    const extension = path.extname(source.source_name).toLowerCase();
    const disposition = ['.txt', '.md', '.csv', '.tsv', '.pdf'].includes(
      extension
    )
      ? 'inline'
      : 'attachment';

    return await sourceResponse(sourcePath, request, new Headers({
        'Content-Type': MIME_TYPES[extension] ?? 'application/octet-stream',
        'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(
          source.source_name
        )}`,
        'X-Content-Type-Options': 'nosniff',
      }));
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unable to open source file.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
