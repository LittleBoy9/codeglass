# Contributing to CodeGlass

## Build and run

```sh
npm install
npm run build              # bundle to dist/
npm run watch              # rebuild on change
npm run typecheck
npm test                   # pure logic, plain Node (no VS Code needed)
CODEGLASS_LIVE=1 npm test   # also calls your real Claude Code CLI
npm run package            # build codeglass-<version>.vsix
code --install-extension codeglass-<version>.vsix --force
```

Press **F5** in VS Code to launch an Extension Development Host with the `sample/` app open:

- `sample/`: a small Express-style auth app. Try *How does login work?*, or right-click `loginHandler` in `sample/src/controllers/auth.controller.ts`.
- `sample-nest/`: a NestJS app with Passport local and JWT, a repository injected by token, an event listener and a Bull worker. To open it instead, change the folder in `.vscode/launch.json`.

## Project layout

```
src/
  extension.ts          commands, status bar, sidebar, progress, error handling
  host/                 runs in the extension host (Node)
    callGraph.ts        outgoing-call walk via VS Code's call hierarchy, plus extra links
    entryPoints.ts      workspace symbol search and candidate ranking
    flow.ts             feature flows: entry point → call graph → explanation; prompts
    explore.ts          codebase map navigation: levels, file/function views, AI descriptions
    overview.ts         one level of the codebase map (plain Node)
    indexer.ts          import scan, excludes, resolution (tsconfig aliases, monorepos, other languages) (plain Node)
    langs.ts            per-language import scanners, manifests, name/test/library rules (plain Node)
    codebaseIndex.ts    the index inside VS Code, kept current, with NestJS lookups
    nest.ts             NestJS decorators: routes, guards, handlers, strategies (plain Node)
    nestFlow.ts         request pipelines, interface → implementation, event/queue links
    languageServer.ts   every language-server request, with a timeout
    mcpServer.ts        minimal MCP server (HTTP, tools only, token + host check) (plain Node)
    agentServer.ts      runs it for the workspace: port, token, "Add to Claude Code"
    agentTools.ts       the MCP tools: find_entry, flow, overview, dependencies, routes, show
    source.ts           reading source text without opening documents
    history.ts          the "Flows" sidebar
    flowPanel.ts        webview panel, click-to-code
    llm/
      index.ts          provider picker, settings, API keys
      providers.ts      VS Code LM, CLI, Anthropic SDK (bundled separately as dist/anthropic-sdk.js), OpenAI-compatible, Ollama
      cliRunner.ts      spawning AI CLIs (plain Node)
  shared/               used by both the host and the webview (plain TS, no vscode)
    types.ts            graph types and host ↔ webview messages
    graph.ts            graph contraction + layered layout
    narration.ts        applying (and validating) a model's answer
    offline.ts          offline steps, titles and doc comments
    keywords.ts         question → search terms, and scoring functions/routes against them
    agentText.ts        compact text renderings of flows and map levels for AI agents
  webview/main.ts       SVG graph, sidebar, breadcrumbs, pan/zoom (vanilla TS)
media/                  webview CSS, icons, README screenshots
test/                   node:test suites for the plain-Node modules
```

## Pull requests

- Run `npm run typecheck && npm test` before opening a PR.
- Keep the extension light. It has a single runtime dependency, the Anthropic SDK, which is loaded only when that provider is used. Discuss any new dependency first.
- Offline mode must keep working. AI is an enhancement, never a requirement.
- Keep big repos fast. Call the language server through `ask()` in `languageServer.ts` (it times out), read files with `readSource()` in `source.ts` rather than `workspace.openTextDocument` (an opened document makes tsserver track and check it), and don't add whole-repo work on activation. `test/` covers the plain-Node parts; for the rest, see "Testing for real" in `CLAUDE.md`.
