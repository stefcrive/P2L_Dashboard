import { atomicWrite, inventoryError } from '@/lib/operations/atomic';
import { randomUUID } from 'node:crypto';

import { NextResponse } from 'next/server';

import { MATERIAL_TYPES } from '@/lib/materials/types';

export const runtime = 'nodejs';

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

function normalizedKey(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return `manual:${slug || 'material'}:${randomUUID()}`;
}

export async function POST(request: Request) {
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
    return NextResponse.json(
      { error: 'Currency must use a three-letter code.' },
      { status: 400 }
    );
  }

  const currentStock = numberOrNull(body.currentStock);
  if (currentStock === null && body.currentStock !== '' && body.currentStock != null) {
    return NextResponse.json({error: 'Invalid stock quantity.'}, {status: 400});
  }
  const values = {
      normalized_key: normalizedKey(name),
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
      source_file: 'Manual catalog entry',
      source_path: 'manual',
      catalog_locked: true,
    };
  try {
    const material = await atomicWrite('p2l_save_material', {
      values,
    });
    return NextResponse.json({message:`${name} added to the catalog.`,material}, {status:201});
  } catch (error) {
    return inventoryError(error);
  }
}
