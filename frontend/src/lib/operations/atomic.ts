import 'server-only';
import { getLocalAppDatabase } from '@/lib/local-db/db';
import {
  getApplicationDatabaseSource,
  getSupabaseAdminClient,
} from '@/lib/supabase/admin';
import type { MaterialInventoryRow } from '@/lib/materials/types';

type Results = {
  p2l_adjust_stock: { previousStock: number; record: MaterialInventoryRow };
  p2l_save_material: MaterialInventoryRow;
  p2l_import_results: {
    client: { id: string; name: string };
    documentId: string;
    resultFileId: string;
  };
};

export async function atomicWrite<K extends keyof Results>(
  operation: K,
  payload: Record<string, unknown>
): Promise<Results[K]> {
  if (getApplicationDatabaseSource() === 'supabase') {
    const { data, error } = await getSupabaseAdminClient().rpc(operation, {
      payload,
    });
    if (error)
      throw Object.assign(new Error(error.message), { code: error.code });
    return data;
  }
  // Only static function names chosen by server code reach this query.
  const database = await getLocalAppDatabase();
  const { rows } = await database.query<{ result: Results[K] }>(
    `SELECT public.${operation}($1::jsonb) AS result`,
    [JSON.stringify(payload)]
  );
  return rows[0].result;
}

export function inventoryError(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code === 'P0002')
    return Response.json({ error: 'Material not found.' }, { status: 404 });
  if (code === '40001' || code === '23505')
    return Response.json(
      { error: 'Conflicting change. Refresh and review this item.' },
      { status: 409 }
    );
  if (code === '22023' || code === '22P02')
    return Response.json(
      {
        error:
          code === '22023' && error instanceof Error
            ? error.message
            : 'Invalid material or request ID.',
      },
      { status: 400 }
    );
  return Response.json(
    { error: 'Inventory update failed. Refresh before retrying.' },
    { status: 500 }
  );
}
