import 'server-only';
import { createReadStream, promises as fs } from 'node:fs';
import { Readable } from 'node:stream';

function parseRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    start >= size
  )
    return null;
  return { start, end };
}

export async function sourceResponse(
  file: string,
  request: Request,
  headers: Headers
) {
  const { size } = await fs.stat(file);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, no-store, no-transform');
  // We don't expose entity tags. An If-Range precondition cannot be validated.
  const range = request.headers.has('If-Range')
    ? null
    : request.headers.get('range');
  const part = range === null ? null : parseRange(range, size);
  if (range !== null && !part) {
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  if (part)
    headers.set('Content-Range', `bytes ${part.start}-${part.end}/${size}`);
  headers.set(
    'Content-Length',
    String(part ? part.end - part.start + 1 : size)
  );
  const stream =
    request.method === 'HEAD'
      ? null
      : (Readable.toWeb(
          createReadStream(file, { ...part, signal: request.signal })
        ) as ReadableStream<Uint8Array>);
  return new Response(stream, { status: part ? 206 : 200, headers });
}
