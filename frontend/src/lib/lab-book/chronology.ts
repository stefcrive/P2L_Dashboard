import { useEffect, useState } from 'react';

export type LabPeriod = 'past' | 'today' | 'upcoming' | 'all';
type DatedRecord = { occurred_at: string; date_precision: string };

export function useLabClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const update = () => setNow(new Date());
    const timer = window.setInterval(update, 30_000);
    window.addEventListener('focus', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', update);
    };
  }, []);
  return now;
}

// Compare the same calendar date the record displays. Coarse dates are stored in UTC.
function recordDate(entry: DatedRecord) {
  const date = new Date(entry.occurred_at);
  if (entry.date_precision === 'month') {
    return new Date(date.getUTCFullYear(), date.getUTCMonth(), 1);
  }
  if (entry.date_precision === 'year' || entry.date_precision === 'cutoff') {
    return new Date(date.getUTCFullYear(), 0, 1);
  }
  return date;
}

export function recordYear(entry: DatedRecord) {
  return String(recordDate(entry).getFullYear());
}

export function recordPeriod(entry: DatedRecord, now: Date) {
  const date = recordDate(entry);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1
  );
  if (date >= tomorrow) return 'upcoming';
  if (
    date < start ||
    ['month', 'year', 'cutoff'].includes(entry.date_precision)
  )
    return 'past';
  return 'today';
}

export function isDue(
  entry: { next_due_at: string | null; status: string },
  now: Date
) {
  return (
    entry.status !== 'cancelled' &&
    !!entry.next_due_at &&
    new Date(entry.next_due_at) <= now
  );
}

const monthFormat = new Intl.DateTimeFormat('en-GB', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const dayFormat = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

export function formatRecordDate(value: string, precision: string) {
  const date = new Date(value);
  if (precision === 'year') return String(date.getUTCFullYear());
  if (precision === 'cutoff') return `Through ${date.getUTCFullYear()}`;
  if (precision === 'month') {
    return monthFormat.format(date);
  }
  const formatted = dayFormat.format(date);
  return precision === 'estimated' ? `c. ${formatted}` : formatted;
}
