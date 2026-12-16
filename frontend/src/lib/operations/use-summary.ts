'use client';
import { useQuery } from '@tanstack/react-query';

type Summary = {
  source: 'local' | 'supabase' | 'neon' | 'unavailable';
  error?: string;
  pendingResults: number;
  maintenanceDue: number;
  lastBackupAt: string | null;
  metrics: {
    clients: number;
    documents: number;
    results: number;
    workbooks: number;
    measurements: number;
    openInvoices: number;
    outstandingAmount: number;
    lowStock: number;
    activeProviders: number;
    assets: number;
  };
  recentActivity: Array<{
    id: string;
    kind: 'lab_book' | 'result' | 'invoice' | 'workbook';
    title: string;
    detail: string;
    status: string;
    occurredAt: string;
  }>;
};

async function fetchSummary(): Promise<Summary> {
  const response = await fetch('/api/operations/summary', {
    cache: 'no-store',
  });
  if (!response.ok)
    throw new Error('The operations summary could not be loaded.');
  return response.json();
}

// The app shell owns the timer. Other observers share the same request and data.
export function useOperationsSummary(enabled: boolean, poll = false) {
  return useQuery({
    queryKey: ['operations-summary'],
    queryFn: fetchSummary,
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    refetchInterval: poll ? 60_000 : false,
    retry: 1,
    retryDelay: 1500,
  });
}
