import { NextResponse } from 'next/server';
import { getLocalAppDatabase } from '@/lib/local-db/db';
import {
  getApplicationDatabaseSource,
  getSupabaseAdminClient,
} from '@/lib/supabase/admin';
import { type OptionRow, packOptions } from '@/lib/results/options';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function readOptions() {
  if (getApplicationDatabaseSource() !== 'supabase') {
    const db = await getLocalAppDatabase();
    const result =
      await db.query<OptionRow>(`SELECT r.result_file_id,r.client_id,r.identifier_1,r.identifier_2,r.species,
      json_build_object('id',c.id,'name',c.name) AS client
      FROM public.result_measurements r JOIN public.clients c ON c.id=r.client_id
      ORDER BY r.identifier_1,r.identifier_2_order NULLS LAST,r.id`);
    return result.rows;
  }
  const rows: OptionRow[] = [];
  let count = 0;
  do {
    const {
      data,
      error,
      count: total,
    } = await getSupabaseAdminClient()
      .from('result_measurements')
      .select(
        'result_file_id, client_id, identifier_1, identifier_2, species, client:clients(id, name)',
        rows.length === 0 ? { count: 'exact' } : undefined
      )
      .order('identifier_1')
      .order('identifier_2_order', { nullsFirst: false })
      .order('id')
      .range(rows.length, rows.length + 999);
    if (error) throw error;
    if (!rows.length) count = total ?? data.length;
    if (!data.length && rows.length < count)
      throw new Error('Results changed during refresh.');
    rows.push(...data);
  } while (rows.length < count);
  return rows;
}

export async function GET(request: Request) {
  try {
    const start = performance.now();
    const rows = await readOptions();
    const compact = new URL(request.url).searchParams.get('compact') === '1';
    return NextResponse.json(
      {
        ...(compact ? { packed: packOptions(rows) } : { rows }),
        count: rows.length,
        truncated: false,
      },
      {
        headers: {
          'Cache-Control': 'no-store',
          'Server-Timing': `options;dur=${Math.round(performance.now() - start)}`,
        },
      }
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to load result search options.' },
      { status: 503 }
    );
  }
}
