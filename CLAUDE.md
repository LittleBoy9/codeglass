# CodeGlass

VS Code extension that explains how a codebase works (TS/JS, Python, Java, Kotlin, C#, Go, Rust, PHP, Ruby, C/C++): a zoomable **codebase map** (workspace → folders → files → functions → flow) and step-by-step **flow diagrams** for features ("how does login work?"), every box linked to code. NestJS-aware. AI is optional: Claude Code / Codex / OpenCode / Gemini CLIs, VS Code chat models (Copilot), Anthropic API, OpenAI-compatible APIs, Ollama, custom command, or offline.

User-facing docs: `README.md`. Layout and contributor workflow: `CONTRIBUTING.md`. Release notes: `CHANGELOG.md`.

## Commands

```sh
npm run build        # esbuild → dist/extension.js (Node, cjs) + dist/webview.js (browser, iife)
npm run typecheck    # host tsconfig + src/webview/tsconfig.json
npm test             # node:test on test/*.test.ts via Node's built-in TS stripping
CODEGLASS_LIVE=1 npm test   # + one real Claude Code CLI round trip
npm run package      # production build + vsce → codeglass-<version>.vsix
```

Always run `npm run typecheck && npm test` after changes, and `npm run build` before any manual or e2e check.

## How it fits together

- `src/extension.ts`: commands, status bar menu, "Flows" sidebar (`host/history.ts`), wiring. Three entry points: **Explain a Feature** (`host/flow.ts → explainFeature`), **Show Flow From Here** (`flowFromPosition`), **Codebase Map** (`host/explore.ts → Navigator`).
- Flows: entry point (`entryPoints.ts` symbol search + NestJS routes) → call graph (`callGraph.ts`, walks `vscode.provideOutgoingCalls`, plus `ExtraLink`s from `nestFlow.ts`: interface → implementation, emit → `@OnEvent`/`@Process`/`@MessagePattern`) → explanation (`explainGraph`: model narration, else `shared/offline.ts`).
- Map: `codebaseIndex.ts` (one-time regex import scan via `indexer.ts` + per-language scanners in `langs.ts`, kept current by a file watcher) → `overview.ts` builds one level → `explore.ts` adds file/function/routes/controller levels, breadcrumbs, and AI descriptions in the background (`enrichInBackground`).
- Drill targets are strings: `root`, `folder:<abs>`, `file:<abs>`, `fn:<uri>#<line>:<char>`, `routes:<abs>|<abs>`, `controller:<file>#<Class>`.
- Webview (`src/webview/main.ts`) is vanilla TS + SVG; it talks to the host only through the message types in `src/shared/types.ts`.
- AI providers live in `src/host/llm/`. `resolveLlm()` shows the picker on first use (`codeglass.provider = auto`) and writes the choice to user settings.

## Rules that aren't obvious from the code

- **Plain-Node modules must stay plain.** `src/shared/*`, `host/indexer.ts`, `host/langs.ts`, `host/mcpServer.ts`, `host/overview.ts`, `host/nest.ts`, `host/llm/cliRunner.ts` are unit-tested by Node's type stripping. In those files: no `vscode` import, runtime relative imports need an explicit `.ts` extension (`import { parseNest } from './nest.ts'`; type-only imports may omit it), and no TS-only runtime syntax (constructor parameter properties, enums, namespaces).
- **Never trust model output.** Models refer to nodes only by aliases (`n1`, `n2`…) from `aliasNodes()`; `applyNarration()` / `describeLevel()` drop anything that isn't in the real graph. Keep it that way: a click must always land on real code.
- **Offline must always work.** Any AI failure becomes a note on the graph plus the offline view, never an error screen.
- **Stay light.** One runtime dependency (`@anthropic-ai/sdk`), built separately into `dist/anthropic-sdk.js` (see `esbuild.mjs`) and loaded with a dynamic `import()` only when that provider is used, so activation loads ~100 KB. No React/graph libraries in the webview. Discuss any new dependency first.
- **Big-repo budgets.** On the VS Code repo (~17k files, 180k imports) the import scan is ~2 s, the index holds ~3 MB, and a map level builds in 30–50 ms; keep it there. Keep `MAX_PARTS` (40), `MAX_EDGES` (120), `MAX_FILES` (100k), `maxNodes`/`maxDepth` caps. Don't add whole-repo work on activation (it starts in any supported-language workspace, so activation must stay free). Strings kept in the index must not be slices of file text (V8 keeps the whole file alive): intern them, as `toFileInfo` does. Watcher events are batched (`CodebaseIndex.flush`), never handled one by one.
- **Language server and files.** Every `vscode.execute…Provider` / call-hierarchy request goes through `ask()` (`host/languageServer.ts`), which times out so a busy tsserver can't hang a flow. Read source with `readSource()` / `sourceCache()` (`host/source.ts`), not `workspace.openTextDocument`: opened documents get synced to tsserver and checked.
- **Webview safety.** No `innerHTML`; set text with `textContent`. CSP allows only the bundled script (nonce) and stylesheet; style via classes or `el.style.setProperty`, not `style=""` attributes. Colors come from VS Code theme variables.
- **Anthropic API.** Default model `claude-opus-5-5` with server-side refusal fallbacks (`fallbacks: 'default'`, beta `server-side-fallback-2026-07-01`). Load the `claude-api` skill before changing anything in `AnthropicProvider`.
- **CLI providers** run in `os.tmpdir()` with `ELECTRON_RUN_AS_NODE` removed from the env. Only the Claude Code preset is verified against the real CLI; Codex/OpenCode/Gemini presets are written from docs and marked untested in the picker and README.

## Testing for real

Unit tests don't cover the language-server parts. For those, run the extension inside a real VS Code with `@vscode/test-electron`, from a scratch folder outside the repo:

- Unset `ELECTRON_RUN_AS_NODE` (`env -u ELECTRON_RUN_AS_NODE node runner.mjs`). The terminal inherits it from the VS Code host, which makes the test VS Code start as plain Node ("Cannot find module …/sample").
- Pass a short `--user-data-dir` (e.g. `mktemp -d /tmp/cf.XXXX`). Long paths exceed macOS's 103-char IPC socket limit and the run exits with code 1.
- The test entry must be bundled with esbuild (`--platform=node --format=cjs --external:vscode`) and can import `src/host/*` directly.
- Open `sample/` (Express-style auth) or `sample-nest/` (NestJS) as the workspace, wait until `vscode.prepareCallHierarchy` returns items (tsserver warm-up), then call `flowFromPosition`, `explainFeature` or `Navigator.view`.
- VS Code 1.95 reports workspace symbol names with a `()` suffix (`loginHandler()`); `symbolName()` strips it.
- To check the webview visually, load `dist/webview.js` + `media/webview.css` in an HTML page that stubs `acquireVsCodeApi()` and posts a `graph` message, then screenshot with headless Chrome (`--headless=new --screenshot`). README screenshots in `media/screenshots/` are made this way from real graphs of `sample-nest/`.

## Chat and AI on request

- Sidebar **Chat** (`host/chatView.ts` WebviewViewProvider + `src/webview/chat.ts` → `dist/chat.js`, `media/chat.css`). `host/chat.ts → answerChat` gathers context without AI (root map via `renderOverview`, `rankEntryPoints`, flows from the 2 best candidates ≥ score 3 with numbered code, the active editor file), then makes one model call; links via `parseAnswer`. The status line comes from `providerStatus()` (never prompts).
- `codeglass.aiDescriptions` = `onRequest` (default): `openMap` and Show Flow From Here don't resolve a provider; graphs carry `describeWith` and the webview shows a **Describe with …** button → `FlowPanel.onDescribe` → `describeShown`. Don't add automatic AI calls elsewhere.

## Ask about this view

- The webview's Ask box posts `{type:'ask'}`; `FlowPanel.onAsk` → `askAboutView` (extension.ts) → `host/ask.ts` builds the prompt from the graph on screen (`FlowPanel.graph`): boxes by alias, arrows, and line-numbered code (the file + files it calls for a file view, function bodies for a flow).
- The reply goes through `shared/answer.ts → parseAnswer`: only `[nN]` aliases in the view and `path:line` / `path` that exist (line within the file) become links; everything else is text. The webview renders parts with `textContent` only. Keep both rules.
- Answers aren't stored as the panel's replay message (`post` skips `answer`), so a webview reload restores the view, not the conversation.

## AI agents (MCP)

- `agentServer.ts` runs `mcpServer.ts` (hand-written Streamable HTTP, JSON responses only, no SDK dependency) on 127.0.0.1 with a per-workspace port (`portFor`) and token (workspaceState). Off until **Connect an AI Agent** is used once, then restored on activation. Keep it that way: no listening socket for users who never asked.
- Tools in `agentTools.ts` never call a language model (the caller is the AI) and return compact text from `shared/agentText.ts`: file:line for everything, no source code. Agent tools use their own `Navigator` so they never cancel the user's view.
- Security: loopback only, bearer token, Host header must be 127.0.0.1/localhost (DNS rebinding). "Add to Claude Code" uses `claude mcp add --scope local` so the token is never in a committed file. `--header` must come after the URL (it's variadic).

## Other languages

- Map: `langs.ts` scans imports per language into tagged specs (`py:`, `jvm:`, `ns:`, `go:`, `use:`/`mod:`, `php:`, `file:`, `req:`, `inc:`); `Resolver.resolveSpec` resolves them. C# usings and Java/Kotlin/C#/PHP type references are linked after all files are read (`Deferred` in `indexer.ts`). Manifests (`go.mod`, `Cargo.toml`, `composer.json`, `package.json`) come from `readManifest`.
- Flows: never assume JS syntax in host code. Use `isBodyless`, `cleanSymbolName`, `LIBRARY_PATH`, `TEST_PATH` from `langs.ts`. `outgoingCalls()` falls back to Go to Definition; `prepareAt()` falls back to the outline.
- Testing other languages for real: install language extensions into a separate extensions dir with the test VS Code's CLI (`--extensions-dir /tmp/cgx --install-extension ms-python.vscode-pylance` etc.), launch with that `--extensions-dir`, without `--disable-extensions`, and with `security.workspace.trust.enabled: false` in the test profile (Restricted Mode stops most language servers). Recent VS Code builds name the binary `Code`, not `Electron`: pass `vscodeExecutablePath`. Java's Maven import may not finish headless; a copy of `src/` without `pom.xml` works. C# needs the .NET SDK installed.

## Releasing

1. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
2. `npm run package`, then `code --install-extension codeglass-<version>.vsix --force` to update the local install.
3. Commit and push. Do not publish to the Marketplace (`vsce publish`) unless the user asks.

## Accounts and privacy

- Personal project: GitHub account `LittleBoy9` (run gh as `GH_TOKEN=$(gh auth token --user LittleBoy9) gh …`; don't switch the active account), Marketplace publisher `littleboy` (the one that also publishes Log Highlighter; not the Expo account name `sounak001`). The repo `LittleBoy9/codeglass` is public: never commit secrets, personal details or anything from other projects.
- The user also runs CodeGlass on work codebases outside this repo. Don't read, test against, or send code from other projects anywhere without asking; use `sample/` and `sample-nest/` for testing.
