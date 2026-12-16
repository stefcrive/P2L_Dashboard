import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRecordDate, isDue, recordPeriod, recordYear } from '../frontend/src/lib/lab-book/chronology.ts';

const localDate = (day, hour = 0) => new Date(2026, 11, day, hour);
const record = (date, precision = 'day') => ({
  occurred_at: date.toISOString(),
  date_precision: precision,
});

test('chronology uses the entire local day and rolls over at midnight', () => {
  const now = localDate(16, 12);
  assert.equal(recordPeriod(record(localDate(15, 23)), now), 'past');
  assert.equal(recordPeriod(record(localDate(16)), now), 'today');
  assert.equal(recordPeriod(record(localDate(16, 23)), now), 'today');
  const tomorrow = record(localDate(17));
  assert.equal(recordPeriod(tomorrow, now), 'upcoming');
  assert.equal(recordPeriod(tomorrow, localDate(17)), 'today');
});

test('imprecise dates retain their displayed year and month', () => {
  const date = new Date('2027-01-01T00:00:00Z');
  for (const precision of ['year', 'month', 'cutoff']) {
    const entry = record(date, precision);
    assert.equal(recordYear(entry), '2027');
    assert.match(formatRecordDate(entry.occurred_at, precision), /2027/);
    assert.equal(recordPeriod(entry, localDate(16)), 'upcoming');
    assert.equal(recordPeriod(entry, new Date(2027, 0, 1)), 'past');
  }
  const newYear = record(new Date(2027, 0, 1, 0, 15));
  assert.equal(recordYear(newYear), '2027');
});

test('due records exclude cancelled items and items without a due date', () => {
  const now = localDate(16, 12);
  const entry = { next_due_at: now.toISOString(), status: 'scheduled' };
  assert.equal(isDue(entry, now), true);
  assert.equal(isDue(entry, localDate(16, 11)), false);
  assert.equal(isDue({ ...entry, status: 'cancelled' }, now), false);
  assert.equal(isDue({ ...entry, next_due_at: null }, now), false);
});
