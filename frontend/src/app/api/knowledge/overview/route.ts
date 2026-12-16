import { NextResponse } from 'next/server';

import { getKnowledgeOverview } from '@/lib/knowledge/ingestion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const start = performance.now();
    const data = await getKnowledgeOverview(
      new URL(request.url).searchParams.get('compact') === '1'
    );
    return NextResponse.json(data, {
      headers: {
        'Cache-Control': 'no-store',
        'Server-Timing': `overview;dur=${Math.round(performance.now() - start)}`,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Unable to load the knowledge database.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
