import { NextResponse } from 'next/server';
import { getLocalAppDatabase } from '@/lib/local-db/db';
import {
  getApplicationDatabaseSource,
  getSupabaseAdminClient,
} from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  const started = performance.now();
  const source = getApplicationDatabaseSource();
  try {
    let summary;
    if (source === 'supabase') {
      const { data, error } = await getSupabaseAdminClient().rpc('p2l_summary');
      if (error) throw error;
      summary = data;
    } else {
      const database = await getLocalAppDatabase();
      const { rows } = await database.query<{ summary: object }>(
        'SELECT public.p2l_summary() AS summary'
      );
      summary = rows[0].summary;
    }
    if (!summary) throw new Error('Empty summary');
    return NextResponse.json(
      { source, ...summary },
      {
        headers: {
          'Cache-Control': 'no-store',
          'Server-Timing': `summary;dur=${Math.round(performance.now() - started)}`,
        },
      }
    );
  } catch (error) {
    console.error(
      'Operations summary unavailable',
      source,
      (error as { code?: string })?.code
    );
    return NextResponse.json(
      { source: 'unavailable', error: 'Operations summary unavailable.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
