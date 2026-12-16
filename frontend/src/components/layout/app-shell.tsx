'use client';

import Link from 'next/link';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Tooltip from '@radix-ui/react-tooltip';
import {
  BookOpenCheck,
  Boxes,
  Building2,
  FlaskConical,
  LayoutDashboard,
  LibraryBig,
  ListOrdered,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Users,
  X,
} from 'lucide-react';

import { useOperationsSummary } from '@/lib/operations/use-summary';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ThemeToggle } from './theme-toggle';
import { EvoStudioBrand, P2LLogo } from './brand-logos';

const TradingChatAssistant = dynamic(
  () =>
    import('@/components/chat/trading-chat-assistant').then(
      (module) => module.TradingChatAssistant
    ),
  { ssr: false }
);

const navigation = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/queue', label: 'Queue', icon: ListOrdered },
  { href: '/lab-book', label: 'Lab book', icon: BookOpenCheck },
  { href: '/results', label: 'Results', icon: FlaskConical },
  { href: '/clients', label: 'Clients', icon: Users },
  { href: '/materials', label: 'Inventory', icon: Boxes },
  { href: '/providers', label: 'Providers', icon: Building2 },
  { href: '/knowledge', label: 'Knowledge', icon: LibraryBig },
  { href: '/settings', label: 'Settings', icon: Settings },
] as const;

function Navigation({
  collapsed,
  onNavigate,
}: {
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  return (
    <Tooltip.Provider delayDuration={150}>
      <nav aria-label="Primary" className="grid gap-0.5 p-2">
        {navigation.map(({ href, label, icon: Icon }) => {
          const active =
            pathname === href ||
            (href !== '/' && pathname.startsWith(href + '/'));
          const link = (
            <Link
              href={href}
              onClick={onNavigate}
              aria-label={label}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'flex h-10 items-center gap-2.5 rounded-md border border-transparent text-[13px] font-medium hover:bg-muted md:h-[34px]',
                collapsed ? 'justify-center' : 'px-2.5',
                active
                  ? 'border-primary/20 bg-accent text-primary hover:bg-accent'
                  : 'text-foreground/80'
              )}
            >
              <Icon
                className={cn('h-4 w-4', !active && 'text-muted-foreground')}
                strokeWidth={1.8}
                aria-hidden
              />
              {!collapsed && label}
            </Link>
          );
          return (
            <div
              key={href}
              className={cn(
                (href === '/clients' || href === '/knowledge') &&
                  'mt-1.5 border-t pt-2'
              )}
            >
              {collapsed ? (
                <Tooltip.Root>
                  <Tooltip.Trigger asChild>{link}</Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content
                      side="right"
                      sideOffset={8}
                      className="z-50 rounded-md border bg-popover px-2 py-1 text-xs shadow-sm"
                    >
                      {label}
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>
              ) : (
                link
              )}
            </div>
          );
        })}
      </nav>
    </Tooltip.Provider>
  );
}

function Brand() {
  return (
    <Link
      href="/"
      aria-label="P2L laboratory workspace home"
      className="flex items-center gap-2 rounded-md text-sm font-semibold tracking-tight [&_img]:h-6 [&_img]:w-9"
    >
      <P2LLogo />
      <span className="hidden min-[360px]:inline">P2L Lab</span>
    </Link>
  );
}

const sidebarKey = 'p2l-sidebar-collapsed';

export function AppShell({
  children,
  requireAuth = false,
}: {
  children: React.ReactNode;
  requireAuth?: boolean;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const summary = useOperationsSummary(pathname !== '/login', true);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(sidebarKey) === 'true');
    } catch {
      /* Storage can be disabled. */
    }
    const desktop = window.matchMedia('(min-width: 768px)');
    const closeOnResize = () => {
      if (desktop.matches) setMobileOpen(false);
    };
    desktop.addEventListener('change', closeOnResize);
    return () => desktop.removeEventListener('change', closeOnResize);
  }, []);

  if (pathname === '/login') return <>{children}</>;

  const ready = summary.isSuccess && summary.data.source !== 'unavailable';
  const status = ready
    ? 'Connected'
    : summary.isFetching
      ? 'Connecting'
      : summary.isRefetchError
        ? 'Refresh failed'
        : 'Offline';
  const toggle = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  const connection = (
    <span
      role="status"
      title={status}
      className={cn(
        'inline-flex items-center gap-1.5 text-xs',
        ready ? 'text-success' : 'text-warning'
      )}
    >
      <span className="h-2 w-2 rounded-full bg-current" aria-hidden />
      <span className={collapsed ? 'md:sr-only' : ''}>{status}</span>
    </span>
  );
  const signOut = requireAuth && (
    <Button
      size="icon"
      variant="ghost"
      aria-label="Sign out"
      title="Sign out"
      onClick={async () => {
        const response = await fetch('/api/auth/logout', { method: 'POST' });
        if (response.ok) window.location.assign('/login');
      }}
    >
      <LogOut className="h-4 w-4" />
    </Button>
  );

  return (
    <div
      className={cn('min-h-screen', collapsed && '[--app-sidebar-width:52px]')}
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground"
      >
        Skip to workspace
      </a>
      <div className="fixed inset-x-0 top-0 z-40 flex flex-col border-b bg-card md:bottom-0 md:right-auto md:w-[var(--app-sidebar-width)] md:border-b-0 md:border-r">
        <aside className="hidden min-h-0 flex-1 flex-col overflow-y-auto md:flex">
          <div
            className={cn(
              'flex h-12 shrink-0 items-center border-b',
              collapsed ? 'justify-center' : 'justify-between pl-3 pr-2'
            )}
          >
            {!collapsed && <Brand />}
            <Button
              size="icon"
              variant="ghost"
              title={toggle}
              aria-label={toggle}
              aria-expanded={!collapsed}
              onClick={() => {
                setCollapsed(!collapsed);
                try {
                  localStorage.setItem(sidebarKey, String(!collapsed));
                } catch {
                  /* The toggle still works for the current visit. */
                }
              }}
            >
              {collapsed ? (
                <PanelLeftOpen className="h-4 w-4" />
              ) : (
                <PanelLeftClose className="h-4 w-4" />
              )}
            </Button>
          </div>
          <Navigation collapsed={collapsed} />
        </aside>
        <header
          className={cn(
            'flex h-[var(--app-header-height)] shrink-0 items-center gap-1 px-2 md:h-auto md:flex-col md:border-t md:py-2',
            collapsed && 'md:gap-2'
          )}
        >
          <div className="flex items-center gap-1 md:hidden">
            <Dialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
              <Dialog.Trigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Open navigation"
                >
                  <Menu className="h-5 w-5" />
                </Button>
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[80] bg-slate-950/35" />
                <Dialog.Content
                  aria-describedby={undefined}
                  className="fixed inset-y-0 left-0 z-[81] w-60 overflow-y-auto border-r bg-card shadow-lg"
                >
                  <div className="flex h-12 items-center justify-between border-b px-3">
                    <Dialog.Title className="text-sm font-semibold">
                      P2L Lab
                    </Dialog.Title>
                    <Dialog.Close asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Close navigation"
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </Dialog.Close>
                  </div>
                  <Navigation
                    collapsed={false}
                    onNavigate={() => setMobileOpen(false)}
                  />
                  <div className="border-t p-3">
                    <EvoStudioBrand />
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
            <Brand />
          </div>
          <div
            className={cn(
              'order-last flex items-center gap-0.5 md:order-first md:w-full',
              collapsed ? 'md:flex-col md:gap-1.5' : 'md:pl-1'
            )}
          >
            {connection}
            <div
              className={cn(
                'flex items-center',
                collapsed ? 'md:flex-col' : 'md:ml-auto'
              )}
            >
              <ThemeToggle />
              {signOut}
            </div>
          </div>
          <div
            className={cn(
              'ml-auto flex items-center md:w-full md:justify-between [&_img]:h-5 [&_img]:w-6',
              collapsed ? 'md:flex-col-reverse md:gap-2' : 'md:pl-1'
            )}
          >
            <div className="hidden md:block">
              <EvoStudioBrand compact={collapsed} />
            </div>
            <TradingChatAssistant />
          </div>
        </header>
      </div>
      <main
        id="main-content"
        className="workspace-main md:ml-[var(--app-sidebar-width)]"
      >
        {children}
      </main>
    </div>
  );
}
