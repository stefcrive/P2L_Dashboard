'use client';

import * as Popover from '@radix-ui/react-popover';
import { Info } from 'lucide-react';

export function InlineHelp({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger
        type="button"
        aria-label={label}
        className="inline-grid h-6 w-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-primary"
      >
        <Info className="h-3.5 w-3.5" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={label}
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={10}
          className="z-[100] max-h-[50dvh] w-max max-w-[min(22rem,85vw)] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-popover px-3 py-2 text-xs leading-5 text-popover-foreground shadow-md"
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
