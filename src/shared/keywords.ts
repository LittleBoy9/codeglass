// Turning a question ("how does login work?") into search terms, and scoring how well
// a function or route matches it. Used offline and to rank candidates for a model.
// Plain Node, no vscode import.

const STOP_WORDS = new Set([
  'how', 'does', 'did', 'do', 'the', 'what', 'is', 'are', 'was', 'were', 'be', 'been', 'a', 'an', 'flow', 'work', 'works', 'working',
  'of', 'in', 'on', 'at', 'by', 'and', 'or', 'for', 'to', 'show', 'me', 'my', 'our', 'we', 'you', 'your', 'it', 'its', 'system',
  'when', 'where', 'why', 'who', 'which', 'happen', 'happens', 'explain', 'code', 'feature', 'with', 'from', 'this', 'that',
  'process', 'handled', 'handle', 'can', 'get', 'gets', 'done', 'into', 'about', 'app', 'logic', 'implemented', 'implement',
  'there', 'then', 'step', 'steps', 'part', 'way', 'like', 'happening', 'please', 'tell', 'walk', 'through',
]);

/** Common feature words and the identifiers they usually show up as. */
const SYNONYMS: [RegExp, string[]][] = [
  [/^(auth\w*|login|log-?in|signin|sign-?in|logout|session|jwt|token)$/, ['auth', 'login', 'signin', 'logout', 'session', 'token', 'jwt', 'password', 'authenticate', 'guard', 'strategy']],
  [/^(register\w*|signup|sign-?up|onboard\w*)$/, ['register', 'signup', 'createuser', 'onboard', 'invite']],
  [/^(pay\w*|checkout|billing|invoice\w*|subscri\w*|stripe)$/, ['pay', 'payment', 'checkout', 'charge', 'invoice', 'billing', 'subscription', 'stripe']],
  [/^(upload\w*|file\w*|storage|attach\w*)$/, ['upload', 'file', 'storage', 'attachment', 'bucket', 's3', 'multipart']],
  [/^(email\w*|mail\w*|notif\w*)$/, ['email', 'mail', 'notify', 'notification', 'send']],
  [/^(permission\w*|role\w*|rbac|access|authori\w*)$/, ['permission', 'role', 'rbac', 'policy', 'guard', 'authorize', 'access']],
  [/^(password|reset|forgot)$/, ['password', 'reset', 'forgot', 'otp', 'verify']],
  [/^(search\w*|filter\w*|query)$/, ['search', 'filter', 'query', 'find']],
  [/^(order\w*|cart|purchase\w*)$/, ['order', 'cart', 'checkout', 'purchase']],
  [/^(shar\w*)$/, ['share', 'shared', 'link', 'invite']],
  [/^(delet\w*|remov\w*)$/, ['delete', 'remove', 'destroy', 'trash']],
  [/^(creat\w*|add\w*|new)$/, ['create', 'add', 'insert', 'new']],
  [/^(updat\w*|edit\w*|chang\w*)$/, ['update', 'edit', 'patch', 'change']],
];

export interface SearchTerms {
  /** One entry per word the user typed: that word and its variants (plural, tense…). */
  words: string[][];
  /** Related identifiers (synonyms, or keywords a model suggested). Weaker evidence. */
  related: string[];
}

/** Variants of one typed word: "albums" → album, "shared" → share, "authentication" → authent. */
function variants(word: string): string[] {
  const w = word.replace(/-/g, '');
  const out = new Set([w]);
  if (w.length > 4 && w.endsWith('ies')) out.add(w.slice(0, -3) + 'y');
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) out.add(w.slice(0, -1));
  if (w.length > 4 && w.endsWith('ed')) {
    out.add(w.slice(0, -1)); // shared → share
    out.add(w.slice(0, -2)); // uploaded → upload
    if (w.length > 5 && w[w.length - 3] === w[w.length - 4]) out.add(w.slice(0, -3)); // cancelled → cancel
  }
  if (w.length > 5 && w.endsWith('ing')) {
    out.add(w.slice(0, -3)); // loading → load
    out.add(w.slice(0, -3) + 'e'); // saving → save
    if (w[w.length - 4] === w[w.length - 5]) out.add(w.slice(0, -4)); // running → run
  }
  // "authentication" also finds "authenticate", "validation" finds "validate".
  if (w.length > 7) out.add(w.slice(0, 6));
  return [...out].filter((v) => v.length > 2);
}

export function searchTerms(query: string, extra: string[] = []): SearchTerms {
  const typed = query.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w));
  const words = [...new Set(typed)].map(variants).filter((v) => v.length);
  const own = new Set(words.flat());
  const related = new Set<string>();
  for (const w of typed) for (const [re, syns] of SYNONYMS) if (re.test(w)) for (const s of syns) related.add(s);
  for (const k of extra) {
    const kw = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (kw.length > 2) related.add(kw);
  }
  return { words, related: [...related].filter((r) => !own.has(r)) };
}

/** Every term, for symbol searches. Typed words first. */
export const allTerms = (t: SearchTerms): string[] => [...new Set([...t.words.flat(), ...t.related])];

/**
 * Score a candidate with `quality(term)`: 0 (no match) to 3 (exact). Each typed word
 * adds its best match, so matching more of the question wins ("asset upload" prefers
 * uploadAsset over searchAssetFiles); related terms only add a little on top.
 */
export function scoreTerms(t: SearchTerms, quality: (term: string) => number): number {
  let score = 0;
  // The word as typed counts a little more than its variants ("users" over "user").
  for (const forms of t.words) score += Math.max(0, ...forms.map((f, i) => quality(f) * (i === 0 ? 1 : 0.9)));
  const rel = Math.max(0, ...t.related.map(quality));
  return score + rel * 0.4;
}

/** "processCreationForm" / "search_preprocessor" / "HTTPServer" → its lower-case words. */
export function identWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Match quality of a term against a symbol name and the text around it (container, path):
 * the whole name (3), a whole word of it (2.5), the start of a word (2), anywhere in it (1.5),
 * or only in the container or path (1).
 */
export function nameQuality(name: string, haystack: string): (term: string) => number {
  const n = name.toLowerCase();
  const words = identWords(name);
  const h = haystack.toLowerCase();
  return (term) =>
    n === term ? 3 : words.includes(term) ? 2.5 : words.some((w) => w.startsWith(term)) ? 2 : n.includes(term) ? 1.5 : h.includes(term) ? 1 : 0;
}

/** Match quality of a term against an HTTP route: path segments first, then the handler. */
export function routeQuality(fullPath: string, className: string, method: string): (term: string) => number {
  const segments = fullPath.toLowerCase().split(/[/:-]+/).filter(Boolean);
  const m = method.toLowerCase();
  const handler = `${className}.${method}`.toLowerCase();
  return (term) => (segments.includes(term) ? 3 : m.includes(term) ? 2.5 : segments.some((s) => s.includes(term)) ? 2 : handler.includes(term) ? 1 : 0);
}

/** Words that hint at the HTTP verb: "upload" is a POST, "delete" a DELETE, "list" a GET. */
const VERB_HINTS: [RegExp, string[]][] = [
  [/^(upload|create|add|register|signup|login|signin|send|submit|post|import|invite|pay|checkout)/, ['POST']],
  [/^(delet|remov|destroy|trash)/, ['DELETE']],
  [/^(updat|edit|chang|renam|patch|modif)/, ['PUT', 'PATCH']],
  [/^(list|get|fetch|show|view|read|load|download|search|find)/, ['GET']],
];

/** Small bonus when a route's HTTP verb fits what the question asks to do. */
export function verbBonus(t: SearchTerms, verb: string): number {
  for (const forms of t.words) for (const [re, verbs] of VERB_HINTS) if (re.test(forms[0]) && verbs.includes(verb)) return 0.5;
  return 0;
}
