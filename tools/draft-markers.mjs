// Editorial markers such as ⟦11-29 check⟧ belong in drafts only (x-drafts/). When a draft page is copied into src/,
// every marker must be resolved first: replaced with the checked fact, or removed with the sentence it gates.
// A published text file may not contain ⟦ or ⟧ at all.
export function draftMarkerProblems(text) {
  const opens = (text.match(/⟦/g) || []).length, closes = (text.match(/⟧/g) || []).length;
  if (!opens && !closes) return [];
  const at = text.search(/[⟦⟧]/u);
  const first = text.slice(at, at + 70).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return [`${Math.max(opens, closes)} unresolved draft marker(s) ⟦…⟧, first: "${first}"`];
}

// Every published text type is checked: pages, Markdown, text, XML, JSON, the web manifest, styles, scripts, SVG,
// and Cloudflare's _headers and _redirects files (which have no extension).
const TEXT_TYPES = /\.(html?|md|txt|xml|json|webmanifest|css|js|mjs|svg|csv)$/i;
export function isMarkerChecked(file) {
  const base = String(file).split(/[\\/]/).pop();
  return base === '_headers' || base === '_redirects' || TEXT_TYPES.test(base);
}
