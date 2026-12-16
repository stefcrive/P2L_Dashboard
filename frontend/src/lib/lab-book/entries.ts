import { useQuery } from '@tanstack/react-query';
import { fetchResource } from '@/lib/operations/client';

export type EntryType =
  | 'publication'
  | 'masters_delivery'
  | 'phd_delivery'
  | 'results_delivery'
  | 'maintenance'
  | 'calibration'
  | 'incident'
  | 'quality_control'
  | 'software'
  | 'infrastructure'
  | 'sample_analysis'
  | 'general';
export type DatePrecision = 'day' | 'month' | 'year' | 'cutoff' | 'estimated';
export type EntryStatus =
  | 'queued'
  | 'analysing'
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type LabEntry = {
  id: string;
  source_key: string | null;
  entry_type: EntryType;
  title: string;
  occurred_at: string;
  date_precision: DatePrecision;
  reported_at: string | null;
  asset_id: string | null;
  provider_id: string | null;
  status: EntryStatus;
  performed_by: string | null;
  description: string | null;
  source_reference: string | null;
  subject: string | null;
  institution: string | null;
  project_reference: string | null;
  material: string | null;
  quantity: number | null;
  next_due_at: string | null;
  asset: { id: string; asset_code: string; name: string } | null;
  provider: { id: string; name: string } | null;
};

export const academicEntryTypes: EntryType[] = [
  'publication',
  'masters_delivery',
  'phd_delivery',
];

export function useLabEntries(poll = false) {
  return useQuery({
    queryKey: ['operations', 'lab-book'],
    queryFn: () => fetchResource<LabEntry>('lab-book'),
    refetchInterval: poll ? 60_000 : false,
    retry: false,
  });
}
