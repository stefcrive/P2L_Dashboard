'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { Loader2, Search, X, RefreshCw, BookOpenText } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SectionPanel, StatusPill } from '@/components/dashboard/primitives';
import { InlineHelp } from '@/components/dashboard/inline-help';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { researchForum, openForumPost } from '@/lib/knowledge/forum';
import type { ForumAnswer, ForumCitation } from '@/lib/knowledge/forum-answer';

type Result = Awaited<ReturnType<typeof researchForum>>;
type Message = NonNullable<Awaited<ReturnType<typeof openForumPost>>>;
const path = '/api/knowledge/forum';
async function load<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, cache: 'no-store' });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body)
    throw Error(body?.error || 'Archive request failed.');
  return body;
}
function date(s: string | null) {
  return s?.slice(0, 10) || '—';
}

function CitedAnswer({
  answer,
  onSource,
}: {
  answer: ForumAnswer;
  onSource: (citation: ForumCitation) => void;
}) {
  if (answer.status !== 'checked') {
    const messages = {
      insufficient: 'The retrieved messages do not establish an answer.',
      unsupported: 'The answer failed a source check and was withheld.',
      unavailable: 'The answer could not be generated and checked. Try again.',
    };
    return (
      <div role="status" className="text-xs font-medium text-muted-foreground">
        {messages[answer.status]}
      </div>
    );
  }
  return (
    <section aria-label="Cited answer" className="space-y-1.5 border-b pb-2">
      <div className="flex items-center gap-1">
        <h3 className="text-sm font-semibold">Cited answer</h3>
        <InlineHelp label="About source checks">
          A second AI pass checked the statements against the retrieved
          excerpts. Each link opens the quoted text. These historical reports
          may be incomplete or incorrect. Confirm procedures with current
          laboratory guidance.
        </InlineHelp>
        <StatusPill tone="success">Sources checked</StatusPill>
      </div>
      {answer.claims.map((claim, i) => (
        <div key={i} className="break-words text-sm leading-6">
          <StatusPill
            tone={
              claim.kind === 'conflict' || claim.kind === 'limitation'
                ? 'warning'
                : 'neutral'
            }
            className="mr-2 capitalize"
          >
            {claim.kind}
          </StatusPill>
          {claim.text}
          {claim.citations.map((c) => (
            <button
              key={c.locator + '-' + c.start}
              type="button"
              title={c.quote}
              onClick={() => onSource(c)}
              aria-label={
                'Open supporting quote in ' +
                c.locator +
                ' from ' +
                date(c.date)
              }
              className="ml-2 inline-flex items-center gap-1 whitespace-nowrap rounded text-xs font-medium text-primary underline underline-offset-2 hover:no-underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BookOpenText className="h-3 w-3" />
              {c.locator} · {date(c.date)}
            </button>
          ))}
        </div>
      ))}
    </section>
  );
}

export function ForumResearch() {
  const [status, setStatus] = useState<{ total: number; model: boolean }>();
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [mode, setMode] = useState('search');
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [citation, setCitation] = useState<ForumCitation>();
  const [post, setPost] = useState<Message>();
  const [detailError, setDetailError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    load<{ total: number; model: boolean }>(path, { signal: controller.signal })
      .then(setStatus)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => {
      controller.abort();
      active.current?.abort();
    };
  }, [refresh]);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    load<Message>(path + '?id=' + encodeURIComponent(selected), {
      signal: controller.signal,
    })
      .then((p) => {
        if (!controller.signal.aborted) setPost(p);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setDetailError(e.message);
      });
    return () => controller.abort();
  }, [selected]);
  function open(id?: string, source?: ForumCitation) {
    setCitation(source);
    setPost(undefined);
    setDetailError('');
    setSelected(id);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!q.trim() || busy) return;
    setBusy(true);
    setError('');
    setResult(undefined);
    const controller = new AbortController();
    active.current = controller;
    try {
      setResult(
        await load<Result>(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: q, mode }),
          signal: controller.signal,
        })
      );
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : 'Search failed.');
    } finally {
      setBusy(false);
    }
  }
  const hit = citation
    ? { ...citation, excerpt: citation.quote }
    : result?.hits.find((h) => h.locator === post?.locator);
  const sourceMatches =
    hit &&
    post &&
    post.locator === hit.locator &&
    post.body.slice(hit.start, hit.end) === hit.excerpt;
  return (
    <SectionPanel
      title="ISOGEOCHEM research"
      bodyClassName="space-y-2"
      actions={
        <>
          {status && (
            <StatusPill tone="neutral">
              {status.total.toLocaleString()} searchable messages
            </StatusPill>
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-label="Refresh archive"
            disabled={busy}
            onClick={() => {
              setError('');
              setStatus(undefined);
              setResult(undefined);
              setMode('search');
              setRefresh((n) => n + 1);
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-wrap items-center gap-1.5">
        <Input
          className="min-w-52 flex-1"
          aria-label="Search ISOGEOCHEM"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setResult(undefined);
          }}
          maxLength={600}
          minLength={2}
          required
          disabled={busy}
          placeholder="Question, instrument, error code or quoted phrase…"
        />
        <select
          aria-label="Search mode"
          value={mode}
          onChange={(e) => {
            setMode(e.target.value);
            setResult(undefined);
          }}
          disabled={busy}
          className="h-control rounded-md border bg-card px-2 text-xs font-medium"
        >
          <option value="search">Keywords</option>
          <option value="local">Local research</option>
          {status?.model && <option value="model">OpenAI research</option>}
          {status?.model && <option value="answer">Cited answer</option>}
        </select>
        <InlineHelp label="About search modes">
          Keywords runs one search. Local research uses terminology from matches
          and opens related messages. OpenAI research and Cited answer send your
          question and limited screened excerpts to OpenAI for up to three
          research rounds. Cited answer adds a synthesis and a separate source
          check. Personal details may remain.
        </InlineHelp>
        <Button
          type="submit"
          size="sm"
          disabled={!status?.total || q.trim().length < 2 || busy}
        >
          {busy ? (
            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
          ) : (
            <Search className="mr-1 h-3.5 w-3.5" />
          )}
          {mode === 'answer'
            ? busy
              ? 'Checking sources…'
              : 'Ask'
            : mode === 'search'
              ? 'Search'
              : 'Research'}
        </Button>
      </form>
      {error && (
        <div role="alert" className="text-xs text-destructive">
          {error}
        </div>
      )}
      {status?.total === 0 && (
        <div role="status" className="text-xs text-muted-foreground">
          No approved archive messages available.
        </div>
      )}
      {result && (
        <>
          {result.answer && (
            <CitedAnswer
              answer={result.answer}
              onSource={(c) => open(c.locator, c)}
            />
          )}
          <details className="text-xs">
            <summary className="cursor-pointer py-1 font-medium">
              {result.hits.length} results · {result.trace.length}{' '}
              {result.trace.length === 1 ? 'round' : 'rounds'} · {result.reason}
            </summary>
            <Table className="table-fixed min-w-[34rem]">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16">Round</TableHead>
                  <TableHead>Searches</TableHead>
                  <TableHead className="w-36">Threads</TableHead>
                  <TableHead className="w-20">New hits</TableHead>
                  <TableHead className="w-24">Retrieval</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.trace.map((step, i) => (
                  <TableRow key={i}>
                    <TableCell>{i + 1}</TableCell>
                    <TableCell
                      className="truncate"
                      title={step.queries.join(' · ')}
                    >
                      {step.queries.join(' · ') || '—'}
                    </TableCell>
                    <TableCell>{step.threads.join(', ') || '—'}</TableCell>
                    <TableCell>{step.added}</TableCell>
                    <TableCell>{step.ms} ms</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </details>
          {result.fallback && (
            <div className="text-xs text-amber-700" role="status">
              OpenAI unavailable. Continued with local research.
            </div>
          )}
          {result.hits.length > 0 && (
            <Table
              className="table-fixed min-w-[40rem]"
              containerClassName="max-h-[65dvh]"
            >
              <TableHeader className="sticky top-0 z-10">
                <TableRow>
                  <TableHead className="w-24">Message</TableHead>
                  <TableHead className="w-24">Date</TableHead>
                  <TableHead className="w-[32%]">Subject</TableHead>
                  <TableHead>Passage</TableHead>
                  <TableHead className="w-16">Round</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.hits.map((h) => (
                  <TableRow
                    key={h.locator}
                    className="cursor-pointer"
                    onClick={() => open(h.locator)}
                  >
                    <TableCell>
                      <button
                        className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                        type="button"
                        aria-label={'Open ' + h.locator}
                      >
                        <BookOpenText className="h-3.5 w-3.5" />
                        {h.locator}
                      </button>
                    </TableCell>
                    <TableCell>{date(h.posted_at)}</TableCell>
                    <TableCell className="truncate" title={h.subject}>
                      {h.subject || 'Untitled'}
                    </TableCell>
                    <TableCell
                      className="truncate text-muted-foreground"
                      title={h.excerpt}
                    >
                      {h.excerpt}
                    </TableCell>
                    <TableCell>{h.round}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
      <Dialog.Root
        open={!!selected}
        onOpenChange={(value) => {
          if (!value) open();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Dialog.Content
            aria-describedby={undefined}
            className="fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[min(54rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border bg-card p-3 shadow-xl"
          >
            <div className="flex items-center gap-2 border-b pb-2">
              <Dialog.Title
                className="min-w-0 flex-1 truncate text-sm font-semibold"
                title={post?.subject}
              >
                {selected} · {post?.subject || 'Message'}
              </Dialog.Title>
              <Dialog.Close asChild>
                <Button variant="ghost" size="sm" aria-label="Close message">
                  <X className="h-4 w-4" />
                </Button>
              </Dialog.Close>
            </div>
            {detailError ? (
              <div role="alert" className="py-2 text-xs text-destructive">
                {detailError}
              </div>
            ) : post ? (
              <div key={post.locator} className="min-h-0 overflow-auto">
                <div
                  className="my-2 truncate text-xs text-muted-foreground"
                  title={post.source_path}
                >
                  {date(post.posted_at)} · {post.source_path.split('/').pop()} ·
                  Original #{post.raw_ordinal}
                </div>
                {citation && !sourceMatches && (
                  <div role="alert" className="mb-2 text-xs text-destructive">
                    The cited text has changed. Run the research again.
                  </div>
                )}
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5">
                  {hit && sourceMatches ? (
                    <>
                      {post.body.slice(0, hit.start)}
                      <mark
                        className="bg-amber-100/70 text-inherit dark:bg-amber-900/50"
                        ref={(el) => el?.scrollIntoView({ block: 'nearest' })}
                      >
                        {hit.excerpt}
                      </mark>
                      {post.body.slice(hit.end)}
                    </>
                  ) : (
                    post.body
                  )}
                </pre>
                {post.thread.length > 0 && (
                  <div className="mt-3 border-t pt-2">
                    <div className="flex items-center gap-1 text-xs font-semibold">
                      Related messages
                      <InlineHelp label="About related messages">
                        Same normalized subject within 31 days. A subject may
                        span different discussions.
                      </InlineHelp>
                    </div>
                    {post.thread.map((r) => (
                      <button
                        key={r.locator}
                        type="button"
                        onClick={() => open(r.locator)}
                        className="block w-full truncate border-b px-1 py-1 text-left text-xs text-primary hover:bg-muted"
                      >
                        {date(r.posted_at)} · {r.locator} · {r.subject}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <Loader2 className="my-3 h-4 w-4 animate-spin" />
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </SectionPanel>
  );
}
