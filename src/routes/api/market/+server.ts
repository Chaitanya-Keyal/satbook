import { json } from '@sveltejs/kit';
import { setMarket } from '$lib/server/settings';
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
  const market =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).market
      : undefined;
  if (market !== 'global' && market !== 'india')
    return json({ error: "market must be 'global' or 'india'" }, { status: 400 });
  setMarket(market);
  return json({ ok: true, market });
};
