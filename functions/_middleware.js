// Two jobs, nothing else (check-site rule 15 pins this code and tests it; functions/ holds only this file and the
// generated retired.js):
// 1. A retired path (tools/retired-assets.txt) gets a plain 404 before next(): Pages keeps stale copies of deleted
//    files for the custom domain, and next() would hand them back.
// 2. Cloudflare's edge injected a Web Analytics beacon into 404 responses on flightday.app, and Pages forces
//    Cache-Control: no-store on 404s, so _headers can't add no-transform there. This adds it to 404s.
import { RETIRED, HEADERS } from './retired.js';

export async function onRequest({ request, next }) {
  if (RETIRED.has(new URL(request.url).pathname)) return new Response('Not found\n', { status: 404, headers: HEADERS });
  const r = await next();
  if (r.status === 404) {
    const h = new Headers(r.headers);
    h.set('Cache-Control', 'no-store, no-transform');
    return new Response(r.body, { status: 404, headers: h });
  }
  return r;
}
