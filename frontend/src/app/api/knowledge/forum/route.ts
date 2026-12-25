import { getKnowledgeDatabase } from '@/lib/knowledge/db';
import {
  forumStatus,
  openForumPost,
  researchForum,
  keywords,
} from '@/lib/knowledge/forum';
import {
  answerForumResearch,
  hasOpenAIKey,
  planForumResearch,
} from '@/lib/knowledge/openai';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 150;

function reply(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
function unavailable() {
  return reply(
    { error: 'Archive unavailable or access changed. Refresh and try again.' },
    503
  );
}
export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get('id');
    const db = await getKnowledgeDatabase();
    if (id === null) {
      const { total, allow_model } = await forumStatus(db);
      return reply({ total, model: allow_model && hasOpenAIKey() });
    }
    if (!/^T\d{1,7}-\d{1,7}$/.test(id))
      return reply({ error: 'Invalid message ID.' }, 400);
    const message = await openForumPost(db, id);
    return message
      ? reply(message)
      : reply({ error: 'Message unavailable.' }, 404);
  } catch {
    return unavailable();
  }
}
export async function POST(request: Request) {
  try {
    const data = await request.json().catch(() => null);
    const question =
      typeof data?.question === 'string' ? data.question.trim() : '';
    const mode = data?.mode;
    if (
      !['search', 'local', 'model', 'answer'].includes(mode) ||
      question.length < 2 ||
      question.length > 600 ||
      !keywords(question).length
    )
      return reply(
        { error: 'Enter a search term or question of 2–600 characters.' },
        400
      );
    const db = await getKnowledgeDatabase();
    const usesModel = mode === 'model' || mode === 'answer';
    if (usesModel && (!hasOpenAIKey() || !(await forumStatus(db)).allow_model))
      return reply(
        {
          error:
            'AI research is unavailable. Use local research or keyword search.',
        },
        403
      );
    return reply(
      await researchForum(
        db,
        question,
        mode !== 'search',
        usesModel ? planForumResearch : undefined,
        mode === 'answer' ? answerForumResearch : undefined
      )
    );
  } catch {
    return unavailable();
  }
}
