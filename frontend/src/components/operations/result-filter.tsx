'use client';

import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, Search } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

type Option = { value: string; label: string; count: number };

type ResultFilterProps = {
  label: string;
  options: Option[];
  value: string[];
  onChange: (next: string[]) => void;
  loading: boolean;
  workbook?: boolean;
};

// Run numbers and dates often differ only at the end of the workbook name.
export function WorkbookName({ name }: { name: string }) {
  const tailLength = name.length > 20 ? 15 : 0;
  return (
    <span className="flex min-w-0 whitespace-nowrap" title={name}>
      <span className="truncate">
        {name.slice(0, name.length - tailLength)}
      </span>
      {tailLength > 0 && (
        <span className="shrink-0">{name.slice(-tailLength)}</span>
      )}
    </span>
  );
}

export function ResultFilter(props: ResultFilterProps) {
  const { label, options, value, loading, workbook } = props;
  const selected = value.length > 0;
  const firstLabel =
    selected && options.find((option) => option.value === value[0])?.label;
  const summary = firstLabel || (selected ? `${value.length} selected` : '');
  const count = loading ? '…' : options.length.toLocaleString();
  const more = firstLabel && value.length > 1 ? value.length - 1 : 0;

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button
          type="button"
          variant="outline"
          disabled={!selected && (loading || !options.length)}
          aria-label={`${label} filter, ${selected ? summary : count + ' options'}${more ? ' and ' + more + ' more' : ''}`}
          title={selected ? `${label} · ${summary}` : label}
          className={cn(
            'min-w-0 justify-start gap-1.5 px-2 font-medium data-[state=open]:border-primary',
            selected && 'border-primary/50 bg-accent text-primary'
          )}
        >
          <span
            className={cn(
              'truncate',
              selected && 'shrink-0 text-muted-foreground',
              selected && workbook && 'sr-only xl:not-sr-only'
            )}
          >
            {label}
          </span>
          {selected &&
            (workbook ? (
              <WorkbookName name={summary} />
            ) : (
              <span className="truncate">{summary}</span>
            ))}
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {selected ? more > 0 && `+${more}` : count}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={`Filter by ${label.toLowerCase()}`}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className={cn(
            'z-50 flex max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-md border bg-popover text-xs text-popover-foreground shadow-md',
            workbook ? 'w-[34rem]' : 'w-96'
          )}
        >
          <FilterOptions {...props} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function FilterOptions({
  label,
  options,
  value,
  onChange,
  workbook,
}: ResultFilterProps) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(80);
  // Pin prior selections on open without moving rows during multi-selection.
  const [pinned] = useState(() => new Set(value));
  const search = query.trim().toLocaleLowerCase();
  const matches = options.filter((option) =>
    option.label.toLocaleLowerCase().includes(search)
  );
  const ordered = pinned.size
    ? [
        ...matches.filter((o) => pinned.has(o.value)),
        ...matches.filter((o) => !pinned.has(o.value)),
      ]
    : matches;

  return (
    <>
      <div className="flex items-center gap-1 p-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label={`Find ${label.toLowerCase()}`}
            placeholder={`Find ${label.toLowerCase()}…`}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(80);
            }}
            className="pl-7 text-xs"
          />
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={!value.length}
          onClick={() => onChange([])}
        >
          Clear
        </Button>
        <Popover.Close asChild>
          <Button variant="secondary" size="sm">
            Done
          </Button>
        </Popover.Close>
      </div>
      <div className="flex justify-between bg-muted px-2 py-1 text-[11px] font-medium tabular-nums text-muted-foreground">
        <span>
          {label} · {matches.length.toLocaleString()}{' '}
          {matches.length === 1 ? 'match' : 'matches'} · {value.length} selected
        </span>
        <span>Rows</span>
      </div>
      <div
        key={query}
        className="max-h-[min(20rem,48dvh)] overflow-auto overscroll-contain"
      >
        {ordered.slice(0, limit).map((option) => {
          const selected = value.includes(option.value);
          return (
            <label
              key={option.value}
              className={cn(
                'flex h-8 cursor-pointer items-center gap-2 px-2 hover:bg-muted',
                selected && 'bg-accent text-primary'
              )}
            >
              <input
                type="checkbox"
                checked={selected}
                onChange={() =>
                  onChange(
                    selected
                      ? value.filter((item) => item !== option.value)
                      : [...value, option.value]
                  )
                }
                aria-label={`${selected ? 'Exclude' : 'Include'} ${option.label}`}
                className="h-3.5 w-3.5 shrink-0 accent-primary"
              />
              {workbook ? (
                <WorkbookName name={option.label} />
              ) : (
                <span className="truncate" title={option.label}>
                  {option.label}
                </span>
              )}
              <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                {option.count.toLocaleString()}
              </span>
            </label>
          );
        })}
        {!ordered.length && (
          <div className="p-3 text-center text-muted-foreground">
            No matches
          </div>
        )}
        {ordered.length > limit && (
          <Button
            variant="ghost"
            className="w-full"
            onClick={() => setLimit(limit + 80)}
          >
            Show more
          </Button>
        )}
      </div>
    </>
  );
}
