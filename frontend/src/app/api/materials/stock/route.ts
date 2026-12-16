import { NextResponse } from 'next/server';

import { atomicWrite, inventoryError } from '@/lib/operations/atomic';

export const runtime = 'nodejs';

type StockAction = 'consume' | 'restock' | 'set_stock' | 'set_minimum';

interface StockPayload {
  materialId: string;
  action: StockAction;
  amount?: number;
  note?: string;
  requestId?: string;
}

function isValidAction(value: string): value is StockAction {
  return (
    value === 'consume' ||
    value === 'restock' ||
    value === 'set_stock' ||
    value === 'set_minimum'
  );
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

export async function POST(request: Request) {
  try {
    const body = (await request
      .json()
      .catch(() => null)) as Partial<StockPayload> | null;

    const materialId = body?.materialId?.trim();
    const actionRaw = body?.action?.trim() ?? '';
    const amount = parseNumber(body?.amount);
    const note =
      typeof body?.note === 'string' && body.note.trim()
        ? body.note.trim()
        : null;

    if (!materialId) {
      return NextResponse.json(
        { error: 'materialId is required.' },
        { status: 400 }
      );
    }
    if (!isValidAction(actionRaw)) {
      return NextResponse.json(
        {
          error:
            'Invalid action. Use consume, restock, set_stock, or set_minimum.',
        },
        { status: 400 }
      );
    }

    if (amount === null) {
      return NextResponse.json(
        { error: 'amount must be a valid number.' },
        { status: 400 }
      );
    }
    if (actionRaw !== 'set_stock' && amount <= 0) {
      return NextResponse.json(
        { error: 'amount must be greater than zero for this action.' },
        { status: 400 }
      );
    }
    if (actionRaw === 'set_stock' && amount < 0) {
      return NextResponse.json(
        { error: 'amount must be zero or greater for set_stock.' },
        { status: 400 }
      );
    }

    const requestId = request.headers.get('Idempotency-Key') ?? body?.requestId;
    const { record, previousStock } = await atomicWrite('p2l_adjust_stock', {
      materialId,
      action: actionRaw,
      amount,
      note,
      requestId,
    });
    return NextResponse.json(
      actionRaw === 'set_minimum'
        ? {
            message: `Minimum stock updated for ${record.name}.`,
            materialId,
            minimumStock: record.minimum_stock,
          }
        : {
            message: `Stock updated for ${record.name}.`,
            materialId,
            previousStock,
            currentStock: record.current_stock,
          }
    );
  } catch (error) {
    return inventoryError(error);
  }
}
