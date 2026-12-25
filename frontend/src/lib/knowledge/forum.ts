// Message-level search. No chunk, vector or embedding API is involved.
import type { Answerer, ForumAnswer } from './forum-answer';

type Reader = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};
type Post = {
  locator: string;
  subject: string;
  posted_at: string | null;
  body: string;
  thread_key: string;
  release: string;
  fingerprint: string;
  source_ordinal: number;
  raw_ordinal: number;
  source_path: string;
};
export type Passage = Pick<Post, 'locator' | 'subject' | 'posted_at'> & {
  excerpt: string;
  start: number;
  end: number;
};
export type ResearchStep = {
  relevant: string[];
  threads: string[];
  queries: string[];
  sufficient: boolean;
};
export type ResearchPlanner = (
  question: string,
  queries: string[],
  passages: Passage[]
) => Promise<ResearchStep>;
const fields =
  'locator,subject,posted_at,body,thread_key,release,fingerprint,source_ordinal,raw_ordinal,source_path';
const ignored = new Set(
  'a an and are as at be been between by can could did do does during for from had has have how i if in into is it its me my of on or our should some that the their there they this to was were what when where which who why will with would you your about after before reported reportedly possible please anyone found said did across every'.split(
    ' '
  )
);

export function keywords(s: string) {
  const words =
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[δ∆]/g, ' d')
      .match(new RegExp(String.raw`[\p{L}\p{N}]+(?:[.]\d+)*`, 'gu')) ?? [];
  return Array.from(
    new Set(words.filter((w) => w.length <= 64 && !ignored.has(w)))
  ).slice(0, 16);
}

export async function forumStatus(db: Reader) {
  const { rows } = await db.query<{ total: number; allow_model: boolean }>(`
 SELECT (SELECT count(*)::int FROM kb.visible_forum_posts) AS total,
 EXISTS(SELECT FROM kb.forum_releases WHERE enabled AND allow_model) AS allow_model`);
  return rows[0];
}
export async function findPosts(db: Reader, query: string) {
  const terms = keywords(query);
  if (!terms.length) return [];
  // Only the tokenizer's literal terms become operands. No raw tsquery from the browser/model.
  const phrases = Array.from(
    query.matchAll(/"([^"]{2,100})"/g),
    (m) => m[1]
  ).slice(0, 3);
  const exact = phrases.map(
    (_, i) => "terms @@ phraseto_tsquery('english',$" + (i + 2) + ')'
  );
  const sql = `WITH q AS (
   SELECT DISTINCT plainto_tsquery('english',word) AS term FROM unnest($1::text[]) word
 ), hits AS (
   SELECT locator, release, q.term, ts_rank('{0.45,0.6,0.8,1}',terms,q.term,1) AS tf,
          count(*) OVER (PARTITION BY q.term) AS df
   FROM q JOIN kb.visible_forum_posts ON terms @@ q.term
   ${exact.length ? 'WHERE ' + exact.join(' AND ') : ''}
 ), ranked AS (
   SELECT locator,release,sum(ln(1+25000.0/(1+df))*(1+3*tf/(0.2+tf))) score
   FROM hits GROUP BY locator,release ORDER BY score DESC,locator LIMIT 36
 ) SELECT ${fields} FROM ranked JOIN kb.forum_posts USING(release,locator)
 ORDER BY score DESC,locator`;
  return (await db.query<Post>(sql, [terms, ...phrases])).rows;
}

async function related(db: Reader, id: string) {
  return (
    await db.query<Post>(
      `SELECT ${fields} FROM kb.visible_forum_posts
 WHERE (release,thread_key)=(SELECT release,thread_key FROM kb.visible_forum_posts WHERE locator=$1)
 AND thread_key<>'' AND locator<>$1
 AND abs(extract(epoch from posted_at-(SELECT posted_at FROM kb.visible_forum_posts WHERE locator=$1))) < 2678400
 ORDER BY abs(extract(epoch from posted_at-(SELECT posted_at FROM kb.visible_forum_posts WHERE locator=$1))),locator LIMIT 16`,
      [id]
    )
  ).rows;
}
async function recheck(db: Reader, posts: Post[], model = false) {
  if (!posts.length && !model) return;
  const allowed = await db.query<{
    locator: string;
    fingerprint: string;
    release: string;
  }>(
    `
 SELECT locator,fingerprint,p.release FROM kb.visible_forum_posts p
 JOIN kb.forum_releases d ON p.release=d.digest
 WHERE locator=ANY($1::text[]) AND (NOT $2::boolean OR d.allow_model)`,
    [posts.map((p) => p.locator), model]
  );
  const matches = new Map(allowed.rows.map((p) => [p.locator, p]));
  if (
    posts.some(
      (p) =>
        matches.get(p.locator)?.fingerprint !== p.fingerprint ||
        matches.get(p.locator)?.release !== p.release
    )
  )
    throw Error('Archive changed');
  if (model && !posts.length && !(await forumStatus(db)).allow_model)
    throw Error('Model disabled');
}

export async function openForumPost(db: Reader, id: string) {
  const post = (
    await db.query<Post>(
      `SELECT ${fields} FROM kb.visible_forum_posts WHERE locator=$1`,
      [id]
    )
  ).rows[0];
  if (!post) return null;
  const thread = await related(db, id);
  await recheck(db, [post, ...thread]);
  const {
    locator,
    subject,
    posted_at,
    body,
    source_path,
    source_ordinal,
    raw_ordinal,
  } = post;
  return {
    locator,
    subject,
    posted_at,
    body,
    source_path,
    source_ordinal,
    raw_ordinal,
    thread: thread
      .sort((a, b) => String(a.posted_at).localeCompare(String(b.posted_at)))
      .map(({ locator, subject, posted_at }) => ({
        locator,
        subject,
        posted_at,
      })),
  };
}
export function excerpt(post: Post, terms: string[]): Passage {
  const { locator, subject, posted_at, body } = post;
  // Find the densest matching window. Slice the source itself so values and line breaks survive.
  const lower = body.toLowerCase().replace(/[δ∆]/g, 'd');
  const width = 850;
  let start = 0,
    best = -1;
  const hits = new Set([0]);
  for (const t of terms) {
    let from = 0;
    for (let n = 0; n < 10; n++) {
      const i = lower.indexOf(t, from);
      if (i < 0) break;
      hits.add(
        Math.min(Math.max(0, i - 200), Math.max(0, body.length - width))
      );
      from = i + t.length;
    }
  }
  for (const i of Array.from(hits)) {
    const slice = lower.slice(i, i + width);
    const score = terms.reduce(
      (s, t) => s + (slice.includes(t) ? Math.min(t.length, 9) : 0),
      0
    );
    if (score > best) {
      best = score;
      start = i;
    }
  }
  const end = Math.min(body.length, start + width);
  return {
    locator,
    subject,
    posted_at,
    excerpt: body.slice(start, end),
    start,
    end,
  };
}

function nextSearch(question: string, passages: Passage[], round: number) {
  const base = keywords(question);
  const freq = new Map<string, number>();
  // Feedback from distinct discussions adds technical vocabulary even without a model.
  for (const p of passages.slice(0, 8)) {
    const words = keywords(p.subject + ' ' + p.excerpt);
    if (!words.some((w) => base.includes(w))) continue;
    for (const w of words) {
      if (
        w.length < 4 ||
        base.includes(w) ||
        /^(thanks|dear|hello|regards|best|would|problem|using|used|also|have|please|think|very|more|like|just|only|could|here|there|from|good|should|with|your|email|redacted)$/.test(
          w
        )
      )
        continue;
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  const extras = Array.from(freq)
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t);
  const focus = base.filter((t) => /\d/.test(t) || t.length >= 4).slice(0, 4);
  const change = question
    .toLowerCase()
    .replace(/gas\s+bench/g, 'gasbench')
    .replace(/\bmat\s+(\d+)/g, 'mat$1')
    .replace(/\bwin(?:dows)?\s+(\d+)/g, 'win$1')
    .replace(/\bservice pack\b/g, 'sp')
    .replace(/\b(?:blockage|blocked)\b/g, 'clogged')
    .replace(/\b(?:failure|failed)\b/g, 'fault');
  const out = round === 1 ? [keywords(change).join(' ')] : [];
  if (extras[round - 1] && focus.length)
    out.push([...focus, extras[round - 1]].join(' '));
  if (base.length > 3)
    out.push((round === 1 ? base.slice(-3) : base.slice(0, 3)).join(' '));
  return out;
}

export async function researchForum(
  db: Reader,
  question: string,
  iterative: boolean,
  planner?: ResearchPlanner,
  answerer?: Answerer
) {
  const pool = new Map<
    string,
    { post: Post; passage: Passage; score: number; round: number }
  >();
  const seen = new Set<string>(),
    bodies = new Set<string>(),
    opened = new Set<string>();
  const trace: Array<{
    queries: string[];
    threads: string[];
    added: number;
    ms: number;
  }> = [];
  let queries = [question],
    threads: string[] = [],
    reason = iterative ? 'Round limit' : 'Keyword search';
  let fallback = false;
  const ordered = () =>
    Array.from(pool.values()).sort((a, b) => b.score - a.score);
  const diverse = () => {
    const counts = new Map<string, number>();
    const rest: ReturnType<typeof ordered> = [];
    const first = ordered().filter(({ post }) => {
      const t = post.thread_key || post.locator;
      const n = counts.get(t) ?? 0;
      counts.set(t, n + 1);
      if (n < 2) return true;
      rest.push(pool.get(post.locator)!);
      return false;
    });
    return [...first, ...rest];
  };
  const key = (q: string) =>
    keywords(q).join(' ') + (q.includes('"') ? ' quoted' : '');
  const seenQueries: string[] = [];
  for (let round = 1; round <= (iterative ? 3 : 1); round++) {
    const start = Date.now(),
      before = pool.size;
    const unique: string[] = [];
    for (const q of queries) {
      const id = key(q);
      if (!id.trim() || seen.has(id)) continue;
      seen.add(id);
      unique.push(q);
      seenQueries.push(q);
      if (unique.length === 2) break;
    }
    const anchors = threads
      .filter((id) => pool.has(id) && !opened.has(id))
      .slice(0, 2);
    if (!unique.length && !anchors.length) {
      reason = 'No new searches';
      break;
    }
    const collect = (rows: Post[], terms: string[], weight: number) => {
      for (let i = 0; i < rows.length; i++) {
        const post = rows[i];
        const existing = pool.get(post.locator);
        if (existing) {
          existing.score += weight / (8 + i);
          continue;
        }
        const canonical = post.body
          .toLowerCase()
          .replace(/[\s>]+/g, ' ')
          .trim();
        if (bodies.has(canonical)) continue;
        bodies.add(canonical);
        pool.set(post.locator, {
          post,
          passage: excerpt(post, terms),
          score: weight / (8 + i),
          round,
        });
      }
    };
    for (const q of unique) collect(await findPosts(db, q), keywords(q), 1);
    for (const id of anchors) {
      opened.add(id);
      collect((await related(db, id)).slice(0, 4), keywords(question), 0.85);
    }
    trace.push({
      queries: unique,
      threads: anchors,
      added: pool.size - before,
      ms: Date.now() - start,
    });
    if (!iterative) break;
    if (round > 1 && pool.size === before) {
      reason = 'No new evidence';
      break;
    }
    const candidates = diverse();
    const read = Array.from(
      new Set([
        ...candidates.filter((c) => c.round === round).slice(0, 6),
        ...candidates,
      ])
    ).slice(0, 10);
    const passages = read.map((x) => x.passage);
    let plan: ResearchStep | undefined;
    if (planner && !fallback) {
      await recheck(
        db,
        read.map((x) => x.post),
        true
      );
      try {
        plan = await planner(question, seenQueries, passages);
      } catch {
        fallback = true;
      }
    }
    if (plan) {
      const valid = new Set(passages.map((p) => p.locator));
      const picks = Array.from(new Set(plan.relevant))
        .filter((id) => valid.has(id))
        .slice(0, 8);
      picks.forEach((id, i) => {
        pool.get(id)!.score += 1 / (1 + i);
      });
      if (plan.sufficient && picks.length) {
        reason = 'Evidence located';
        break;
      }
      queries = plan.queries.map((q) => q.trim().slice(0, 160)).slice(0, 2);
      threads = Array.from(new Set(plan.threads)).filter((id) => valid.has(id));
    } else {
      queries = nextSearch(question, passages, round);
      threads = candidates
        .map((x) => x.post.locator)
        .filter((id) => !opened.has(id))
        .slice(0, 2);
    }
  }
  const selected = diverse().slice(0, 20);
  let answer: ForumAnswer | undefined;
  if (answerer) {
    // Only server-selected passages can be used to answer. Never accept
    // citations or excerpts from the caller, even on a follow-up request.
    const evidence = selected.slice(0, 10);
    const posts = evidence.map((x) => x.post);
    answer = fallback
      ? { status: 'unavailable' }
      : await answerer(
          question,
          evidence.map((x) => x.passage),
          () => recheck(db, posts, true)
        );
    if (answer.status === 'checked') await recheck(db, posts, true);
  }
  await recheck(
    db,
    Array.from(pool.values()).map((x) => x.post)
  );
  return {
    answer,
    hits: selected.map((x) => ({ ...x.passage, round: x.round })),
    trace,
    reason,
    fallback,
    mode: answerer
      ? 'answer'
      : planner
        ? 'model'
        : iterative
          ? 'local'
          : 'search',
  };
}
