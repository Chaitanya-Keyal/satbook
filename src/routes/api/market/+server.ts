import { json } from '@sveltejs/kit';
import { setEntryMarket, setMarket } from '$lib/server/settings';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
  // JSON only, like /api/unit: a cross-site page cannot send it without a
  // CORS preflight, which this never answers.
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    return json({ error: 'send application/json' }, { status: 415 });
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // fall through — junk body 400s below
  }
  // `market`: the display market. `entryMarket`: the default for new entries.
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const key = 'entryMarket' in o ? 'entryMarket' : 'market';
  const value = o[key];
  if (value !== 'global' && value !== 'india')
    return json({ error: `${key} must be 'global' or 'india'` }, { status: 400 });
  if (key === 'entryMarket') setEntryMarket(value);
  else setMarket(value);
  return json({ ok: true, [key]: value });
};
