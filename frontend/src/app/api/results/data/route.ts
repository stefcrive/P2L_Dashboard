import { NextResponse } from 'next/server';

import { getLocalAppDatabase } from '@/lib/local-db/db';
import {
  getApplicationDatabaseSource,
  getSupabaseAdminClient,
} from '@/lib/supabase/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

async function ensureInitialSync(request: Request) {
  if (process.env.APP_DATABASE_MODE === 'neon') return null;
  const database = getSupabaseAdminClient();
  const { count, error } = await database
    .from('client_result_files')
    .select('id', { count: 'exact', head: true });
  if (error) throw new Error(error.message);
  if ((count ?? 0) > 0) return null;
  const response = await fetch(new URL('/api/results/sync', request.url), {
    method: 'POST',
    cache: 'no-store',
  });
  if (response.ok) return null;
  if (response.status === 404) {
    return 'The result import service is missing from this installation. Existing results remain available for viewing.';
  }
  const payload = (await response.json().catch(() => null)) as {
    error?: string;
  } | null;
  return payload?.error ?? `Initial result sync failed (${response.status}).`;
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const after = params.get('after');
    const syncWarning = after ? null : await ensureInitialSync(request);
    const payload: Record<string, string[] | string> = {};
    for (const key of [
      'identifier1',
      'identifier2',
      'species',
      'clientId',
      'resultFileId',
    ]) {
      const values = params.getAll(key).filter(Boolean);
      if (values.length) payload[key] = values;
    }
    if (after) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(after))
        return NextResponse.json(
          { error: 'Invalid result cursor.' },
          { status: 400 }
        );
      payload.after = after;
      payload.revision = params.get('revision') ?? '';
    }

    type Page = {
      expired: boolean;
      nextId: string | null;
      revision: string;
      measurements: unknown[];
      measurementCount: number;
      resultFiles: unknown[];
    };
    let page: Page;
    if (getApplicationDatabaseSource() === 'supabase') {
      const { data, error } = await getSupabaseAdminClient().rpc(
        'p2l_result_page',
        { payload }
      );
      if (error) throw error;
      page = data;
    } else {
      const db = await getLocalAppDatabase();
      const { rows } = await db.query<{ page: Page }>(
        'SELECT public.p2l_result_page($1::jsonb) AS page',
        [JSON.stringify(payload)]
      );
      page = rows[0].page;
    }
    if (page.expired)
      return NextResponse.json(
        { error: 'The register changed. Refresh results to continue.' },
        { status: 409 }
      );
    return NextResponse.json(
      {
        ...page,
        truncated: Boolean(page.nextId),
        warnings: syncWarning ? [syncWarning] : [],
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Unable to load the result register.',
      },
      { status: 500 }
    );
  }
}
