import { atomicWrite, inventoryError } from '@/lib/operations/atomic';
import { NextResponse } from 'next/server';

import { MATERIAL_TYPES } from '@/lib/materials/types';
import { getSupabaseAdminClient } from '@/lib/supabase/admin';

export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

const AVAILABILITY = [
  'available',
  'low_stock',
  'out_of_stock',
  'on_order',
  'unavailable',
] as const;

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  if (value === '' || value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export async function PATCH(request: Request, { params: paramsPromise }: RouteContext) {
  const params = await paramsPromise;
  const body = (await request.json().catch(() => null)) as
    | Record<string, unknown>
    | null;
  if (!body) {
    return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  const name = textOrNull(body.name);
  const materialType = textOrNull(body.materialType);
  const availability = textOrNull(body.availabilityStatus);
  const currency = (textOrNull(body.currency) ?? 'BRL').toUpperCase();
  if (!name) {
    return NextResponse.json({ error: 'Material name is required.' }, { status: 400 });
  }
  if (!materialType || !MATERIAL_TYPES.includes(materialType as never)) {
    return NextResponse.json({ error: 'Invalid material category.' }, { status: 400 });
  }
  if (!availability || !AVAILABILITY.includes(availability as never)) {
    return NextResponse.json({ error: 'Invalid availability status.' }, { status: 400 });
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    return NextResponse.json({ error: 'Currency must use a three-letter code.' }, { status: 400 });
  }

  const currentStock = numberOrNull(body.currentStock);
  if (currentStock === null && body.currentStock !== '' && body.currentStock != null) {
    return NextResponse.json({error: 'Invalid stock quantity.'}, {status: 400});
  }
  const values = {
    name,
    part_number: textOrNull(body.partNumber),
    description: textOrNull(body.description),
    material_type: materialType,
    equipment: textOrNull(body.equipment),
    availability_status: availability,
    current_stock: currentStock,
    minimum_stock: numberOrNull(body.minimumStock),
    suggested_stock: numberOrNull(body.suggestedStock),
    unit: textOrNull(body.unit),
    unit_cost: numberOrNull(body.unitCost),
    currency,
    provider_id: textOrNull(body.providerId),
    storage_location: textOrNull(body.storageLocation),
    notes: textOrNull(body.notes),
    catalog_locked: true,
  };
  try {
    const material = await atomicWrite('p2l_save_material', {
      id: params.id, expectedStock: body.expectedStock, values,
    });
    return NextResponse.json({message:`${name} updated.`,material});
  } catch (error) {
    return inventoryError(error);
  }
}

export async function DELETE(_request: Request, { params: paramsPromise }: RouteContext) {
  const params = await paramsPromise;
  const database = getSupabaseAdminClient();
  const { data: material, error: readError } = await database
    .from('materials_inventory')
    .select('id, name')
    .eq('id', params.id)
    .single();
  if (readError || !material) {
    return NextResponse.json({ error: 'Material not found.' }, { status: 404 });
  }

  const { error } = await database
    .from('materials_inventory')
    .delete()
    .eq('id', params.id);
  if (error) {
    return NextResponse.json(
      { error: `Unable to delete material: ${error.message}` },
      { status: 500 }
    );
  }

  return NextResponse.json({ message: `${material.name} deleted from the catalog.` });
}
