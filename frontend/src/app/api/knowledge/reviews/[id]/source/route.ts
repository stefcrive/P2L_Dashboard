import { sourceResponse } from '@/lib/knowledge/source-response';

import { NextResponse } from 'next/server';

import { getReviewSource } from '@/lib/knowledge/review';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const source = await getReviewSource(Number((await context.params).id));
    if (!source) {
      return NextResponse.json(
        { error: 'Review source not found.' },
        { status: 404 }
      );
    }
    const pdf = source.sourceName.toLowerCase().endsWith('.pdf');
    return await sourceResponse(source.path,request,new Headers({
        'Content-Type': pdf?'application/pdf':'text/plain; charset=utf-8',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(source.sourceName)}`,
        'X-Content-Type-Options': 'nosniff',
    }));
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unable to open review source.';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
