// NestJS awareness from source text: controllers and routes, the guards/interceptors/
// pipes on them, Passport strategies, and string-keyed handlers (events, message
// patterns, queue jobs). Regex + light line scanning, no parser. Plain Node, testable.

export interface NestRoute {
  verb: string; // GET, POST, … (ALL for @All)
  /** Full path including controller prefix (and global prefix once known). */
  path: string;
  className: string;
  method: string;
  line: number; // 0-based, of the method name
  char: number;
  guards: string[];
  interceptors: string[];
  pipes: string[];
}

export interface NestController {
  className: string;
  prefix: string;
  line: number;
  char: number;
  routes: NestRoute[];
}

export type HandlerKind = 'event' | 'message' | 'queue';

export interface NestHandler {
  kind: HandlerKind;
  /** Event name / message pattern / job name. `*@queue` for a queue's default processor. */
  key: string;
  className: string;
  method: string;
  line: number;
  char: number;
}

export interface NestStrategy {
  /** Passport strategy name, e.g. "jwt" or "local". */
  name: string;
  className: string;
}

export interface NestInfo {
  controllers: NestController[];
  handlers: NestHandler[];
  strategies: NestStrategy[];
  /** Guard classes that just extend AuthGuard('name'): guard → strategy name. */
  guardStrategies: Record<string, string>;
  globalPrefix?: string;
}

const ROUTE_DECORATORS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};
/** Default strategy names of common passport packages. */
const PASSPORT_DEFAULTS: Record<string, string> = {
  'passport-jwt': 'jwt',
  'passport-local': 'local',
  'passport-google-oauth20': 'google',
  'passport-google-oauth2': 'google',
  'passport-github2': 'github',
  'passport-github': 'github',
  'passport-facebook': 'facebook',
  'passport-http-bearer': 'bearer',
  'passport-headerapikey': 'headerapikey',
  'passport-custom': 'custom',
  'passport-oauth2': 'oauth2',
  'passport-saml': 'saml',
  '@node-saml/passport-saml': 'saml',
};

/** Cheap pre-check, so ordinary files skip the scan entirely. */
export const mightBeNest = (text: string) => /@(Controller|OnEvent|EventPattern|MessagePattern|Process|Processor)\b|setGlobalPrefix|PassportStrategy|AuthGuard\(/.test(text);

const firstString = (args: string) => /['"`]([^'"`]*)['"`]/.exec(args)?.[1];

/**
 * The path in `@Controller(…)` / `@Get(…)`: a string, `{ path: '…' }`, or a constant
 * such as `RouteKey.Asset`, kept as the placeholder `{RouteKey.Asset}` until the
 * index resolves it (see `parseConstants`).
 */
function pathArg(args: string): string {
  const a = args.trim();
  if (!a) return '';
  const ref = /^(?:\{\s*path\s*:\s*)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*(?:[,}]|$)/.exec(a)?.[1];
  if (ref) return `{${ref}}`;
  return firstString(a) ?? '';
}

/** Placeholders left in a route path by `pathArg`. */
export const PATH_REF_RE = /\{([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\}/g;

/**
 * String values of a constant declared in source text: `enum Name { A = 'a' }`,
 * `const Name = { A: 'a' }` (members, keyed "Name.A") or `const Name = 'a'` (keyed "Name").
 */
export function parseConstants(text: string, name: string): Map<string, string> {
  const out = new Map<string, string>();
  const esc = name.replace(/[$]/g, '\\$&');
  const body = new RegExp(`(?:enum\\s+${esc}|(?:const|let|var)\\s+${esc}(?:\\s*:[^=]+)?\\s*=)\\s*\\{([^}]*)\\}`).exec(text)?.[1];
  if (body) {
    for (const m of body.matchAll(/([A-Za-z_$][\w$]*|['"][^'"]+['"])\s*[=:]\s*['"`]([^'"`]*)['"`]/g)) {
      out.set(`${name}.${m[1].replace(/['"]/g, '')}`, m[2]);
    }
  }
  const single = new RegExp(`(?:const|let|var)\\s+${esc}(?:\\s*:[^=]+)?\\s*=\\s*['"\`]([^'"\`]*)['"\`]`).exec(text)?.[1];
  if (single !== undefined) out.set(name, single);
  return out;
}
const identifiers = (args: string) =>
  args
    .split(',')
    .map((a) => a.trim().replace(/^new\s+/, ''))
    .map((a) => {
      // AuthGuard('jwt') stays as written; MyGuard() → MyGuard
      const call = /^(\w+)\((.*)\)$/s.exec(a);
      if (call && call[2].trim() && /['"`]/.test(call[2])) return `${call[1]}(${call[2].trim()})`;
      return call ? call[1] : a;
    })
    .filter((a) => /^\w/.test(a));

export const joinPath = (...parts: (string | undefined)[]) =>
  '/' +
  parts
    .filter((p): p is string => !!p)
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');

interface Decorator {
  name: string;
  args: string;
}

export function parseNest(text: string): NestInfo | undefined {
  if (!mightBeNest(text)) return undefined;
  const lines = text.split(/\r?\n/);
  const info: NestInfo = { controllers: [], handlers: [], strategies: [], guardStrategies: {} };

  const prefix = /setGlobalPrefix\(\s*['"`]([^'"`]+)['"`]/.exec(text);
  if (prefix) info.globalPrefix = prefix[1];

  // Which passport package's Strategy is imported here (for unnamed strategies).
  const strategyImport = /import\s*\{[^}]*\bStrategy\b[^}]*\}\s*from\s*['"]([^'"]+)['"]/.exec(text)?.[1];

  let pending: Decorator[] = [];
  let cls: { name: string; controller?: NestController; queue?: string; guards: string[]; interceptors: string[]; pipes: string[] } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;

    // Decorator line(s): "@Name(args)", possibly spanning several lines, possibly several per line.
    if (t.startsWith('@')) {
      let chunk = t;
      let depth = [...chunk].reduce((d, c) => d + (c === '(' ? 1 : c === ')' ? -1 : 0), 0);
      while (depth > 0 && i + 1 < lines.length) {
        chunk += ' ' + lines[++i].trim();
        depth = [...chunk].reduce((d, c) => d + (c === '(' ? 1 : c === ')' ? -1 : 0), 0);
      }
      // A decorator on the same line as the declaration: "@Get() findAll() {"
      const decoRe = /@(\w+)(?:\s*\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\))?/gy;
      let m: RegExpExecArray | null;
      let end = 0;
      decoRe.lastIndex = 0;
      while ((m = decoRe.exec(chunk))) {
        pending.push({ name: m[1], args: m[2] ?? '' });
        end = decoRe.lastIndex;
        while (chunk[decoRe.lastIndex] === ' ') decoRe.lastIndex++;
      }
      const rest = chunk.slice(end).trim();
      if (!rest) continue;
      // fall through with the remainder as the declaration line
      handleDeclaration(rest, raw.indexOf(rest.split(/[\s(]/)[0]), i);
      continue;
    }
    handleDeclaration(t, raw.length - raw.trimStart().length, i);
  }

  function handleDeclaration(t: string, indent: number, line: number) {
    const clsMatch = /\bclass\s+(\w+)(?:\s+extends\s+([^{]+))?/.exec(t);
    if (clsMatch) {
      const name = clsMatch[1];
      const ext = clsMatch[2]?.trim() ?? '';
      cls = { name, guards: [], interceptors: [], pipes: [] };
      for (const d of pending) {
        if (d.name === 'Controller') {
          const p = pathArg(d.args);
          cls.controller = { className: name, prefix: p, line, char: Math.max(0, (lines[line] ?? '').indexOf(name)), routes: [] };
          info.controllers.push(cls.controller);
        } else if (d.name === 'Processor') cls.queue = firstString(d.args) ?? /name\s*:\s*['"`]([^'"`]*)/.exec(d.args)?.[1];
        else if (d.name === 'UseGuards') cls.guards.push(...identifiers(d.args));
        else if (d.name === 'UseInterceptors') cls.interceptors.push(...identifiers(d.args));
        else if (d.name === 'UsePipes') cls.pipes.push(...identifiers(d.args));
      }
      // class JwtStrategy extends PassportStrategy(Strategy, 'jwt')
      const passport = /PassportStrategy\(\s*\w+\s*(?:,\s*['"`]([^'"`]+)['"`])?/.exec(ext);
      if (passport) {
        const strategyName = passport[1] ?? (strategyImport ? PASSPORT_DEFAULTS[strategyImport] : undefined);
        if (strategyName) info.strategies.push({ name: strategyName, className: name });
      }
      // class JwtAuthGuard extends AuthGuard('jwt')
      const authGuard = /AuthGuard\(\s*['"`]([^'"`]+)['"`]/.exec(ext);
      if (authGuard) info.guardStrategies[name] = authGuard[1];
      pending = [];
      return;
    }

    // A method declaration inside a class: "  async login(@Body() dto: LoginDto) {"
    const meth = /^(?:(?:public|private|protected|static|async|override|readonly)\s+)*(\w+)\s*(?:<[^>]*>)?\s*\(/.exec(t);
    if (cls && meth && !/^(if|for|while|switch|return|catch|function|new|await|super|this)$/.test(meth[1])) {
      const name = meth[1];
      const char = (lines[line] ?? '').indexOf(name, Math.max(0, indent));
      const guards = [...cls.guards];
      const interceptors = [...cls.interceptors];
      const pipes = [...cls.pipes];
      let route: { verb: string; path: string } | undefined;
      for (const d of pending) {
        if (ROUTE_DECORATORS[d.name]) route = { verb: ROUTE_DECORATORS[d.name], path: pathArg(d.args) };
        else if (d.name === 'UseGuards') guards.push(...identifiers(d.args));
        else if (d.name === 'UseInterceptors') interceptors.push(...identifiers(d.args));
        else if (d.name === 'UsePipes') pipes.push(...identifiers(d.args));
        else if (d.name === 'OnEvent') {
          const key = firstString(d.args);
          if (key) info.handlers.push({ kind: 'event', key, className: cls.name, method: name, line, char });
        } else if (d.name === 'EventPattern' || d.name === 'MessagePattern') {
          const key = firstString(d.args);
          if (key) info.handlers.push({ kind: 'message', key, className: cls.name, method: name, line, char });
        } else if (d.name === 'Process') {
          const key = firstString(d.args) ?? /name\s*:\s*['"`]([^'"`]*)/.exec(d.args)?.[1];
          info.handlers.push({ kind: 'queue', key: key ?? `*@${cls.queue ?? ''}`, className: cls.name, method: name, line, char });
        }
      }
      // BullMQ: @Processor('email') class X extends WorkerHost { async process(job) {…} }
      if (cls.queue && name === 'process' && !pending.some((d) => d.name === 'Process')) {
        info.handlers.push({ kind: 'queue', key: `*@${cls.queue}`, className: cls.name, method: name, line, char });
      }
      if (route && cls.controller) {
        cls.controller.routes.push({
          verb: route.verb,
          path: joinPath(cls.controller.prefix, route.path),
          className: cls.name,
          method: name,
          line,
          char,
          guards,
          interceptors,
          pipes,
        });
      }
    }
    pending = [];
  }

  const empty = !info.controllers.length && !info.handlers.length && !info.strategies.length && !Object.keys(info.guardStrategies).length && !info.globalPrefix;
  return empty ? undefined : info;
}

export interface Emit {
  kind: HandlerKind;
  key: string;
  /** For queue jobs: the receiver, e.g. "emailQueue", used to match a default processor. */
  receiver?: string;
  /** 0-based line within the text given. */
  line: number;
}

/** Events emitted, messages sent and jobs queued in a piece of code (a function body). */
export function findEmits(text: string): Emit[] {
  const out: Emit[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((l, line) => {
    for (const m of l.matchAll(/\.(?:emit|emitAsync)\(\s*['"`]([^'"`]+)['"`]/g)) out.push({ kind: 'event', key: m[1], line });
    for (const m of l.matchAll(/(\w+)\.(?:send|emit)\(\s*\{\s*cmd\s*:\s*['"`]([^'"`]+)['"`]/g)) out.push({ kind: 'message', key: m[2], line, receiver: m[1] });
    for (const m of l.matchAll(/(\w*[qQ]ueue\w*)\s*\.\s*add(?:Bulk)?\(\s*(?:['"`]([^'"`]+)['"`])?/g)) out.push({ kind: 'queue', key: m[2] ?? '', receiver: m[1], line });
  });
  // `client.send('pattern')` / `client.emit('pattern')` on a microservice client are also messages.
  lines.forEach((l, line) => {
    for (const m of l.matchAll(/(\w*[cC]lient\w*)\.(?:send|emit)\(\s*['"`]([^'"`]+)['"`]/g)) out.push({ kind: 'message', key: m[2], receiver: m[1], line });
  });
  return out;
}

/** Does a handler pick up this emit? */
export function handlerMatches(h: NestHandler, e: Emit): boolean {
  if (h.kind === 'queue' && e.kind === 'queue') {
    if (e.key && h.key === e.key) return true;
    // Default processor of a queue: match "emailQueue.add(...)" to @Processor('email').
    if (h.key.startsWith('*@')) {
      const queue = h.key.slice(2).toLowerCase().replace(/[-_\s]/g, '');
      const recv = (e.receiver ?? '').toLowerCase().replace(/queue$/, '').replace(/[-_\s]/g, '');
      return !!queue && (recv === queue || recv.endsWith(queue));
    }
    return false;
  }
  if (h.kind === 'event' && e.kind === 'event') {
    if (h.key === e.key) return true;
    // Wildcards: @OnEvent('user.*')
    if (h.key.includes('*')) return new RegExp('^' + h.key.split('*').map(escapeRe).join('[^.]*') + '$').test(e.key);
    return false;
  }
  if (h.kind === 'message' && (e.kind === 'message' || e.kind === 'event')) return h.key === e.key;
  return false;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
