import * as React from 'react';
import { AlertCircle, Inbox, type LucideIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InlineHelp } from './inline-help';
import { cn } from '@/lib/utils';

export function PageHeader({
  title,
  actions,
  children,
  className,
}: {
  title: string;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        'flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5',
        className
      )}
    >
      <h1 className="min-w-0 break-words font-display text-lg font-semibold leading-tight tracking-tight">
        {title}
      </h1>
      {children}
      {actions && (
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
          {actions}
        </div>
      )}
    </header>
  );
}

export function ViewSwitcher<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<readonly [T, string, LucideIcon]>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="h-control min-w-0 flex-1 rounded-md border bg-card px-1.5 text-xs font-medium sm:max-w-56 lg:hidden"
      >
        {options.map(([key, name]) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
      <div
        role="group"
        aria-label={label}
        className="hidden max-w-full items-center gap-1 overflow-x-auto lg:flex"
      >
        {options.map(([key, name, Icon]) => (
          <Button
            key={key}
            type="button"
            variant="ghost"
            onClick={() => onChange(key)}
            aria-pressed={value === key}
            className="gap-1.5 px-2 font-medium text-muted-foreground aria-pressed:bg-accent aria-pressed:text-primary focus-visible:ring-inset"
          >
            <Icon className="h-3.5 w-3.5" />
            {name}
          </Button>
        ))}
      </div>
    </>
  );
}

export function SectionPanel({
  id,
  title,
  description,
  actions,
  children,
  className,
  bodyClassName,
}: {
  title: string;
  id?: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section
      id={id}
      className={cn(
        'workspace-panel overflow-hidden rounded-lg border bg-card',
        className
      )}
    >
      <div className="workspace-panel-header border-b">
        <div className="flex min-w-0 items-center gap-0.5">
          <h2 className="font-display text-sm font-semibold leading-tight">
            {title}
          </h2>
          {description && (
            <InlineHelp label={`About ${title}`}>{description}</InlineHelp>
          )}
        </div>
        {actions ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {actions}
          </div>
        ) : null}
      </div>
      <div className={cn('p-panel', bodyClassName)}>{children}</div>
    </section>
  );
}

export function Toolbar({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('rounded-lg border bg-card p-2', className)}>
      {children}
    </div>
  );
}

const statusToneClass = {
  neutral:
    'border-slate-300 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300',
  primary: 'border-primary/20 bg-accent text-primary',
  success:
    'border-success/20 bg-[var(--success-background)] text-success dark:bg-success/10',
  warning:
    'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200',
  danger:
    'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200',
  special:
    'border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900 dark:bg-violet-950 dark:text-violet-200',
};

export function StatusPill({
  children,
  tone = 'neutral',
  className,
}: {
  children: React.ReactNode;
  tone?: keyof typeof statusToneClass;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium leading-4',
        statusToneClass[tone],
        className
      )}
    >
      {children}
    </span>
  );
}

export function EmptyState({
  title,
  description,
  action,
  error = false,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
  error?: boolean;
}) {
  const Icon = error ? AlertCircle : Inbox;
  return (
    <div
      role={error ? 'alert' : 'status'}
      className="flex flex-wrap items-center justify-center gap-1.5 px-3 py-4 text-xs"
    >
      <Icon
        className={cn(
          'h-4 w-4',
          error ? 'text-destructive' : 'text-muted-foreground'
        )}
        aria-hidden
      />
      <h3 className="font-medium">{title}</h3>
      {description &&
        (error ? (
          <span className="break-words text-destructive">{description}</span>
        ) : (
          <InlineHelp label={`About ${title}`}>{description}</InlineHelp>
        ))}
      {action}
    </div>
  );
}
