# CodeFlow

Understand code you didn't write. Start from a map of the whole codebase and click into any part to go deeper, or ask "how does login work?" and get the flow step by step: which files, which functions, in what order, with a plain-English explanation of each step. Every box links to the exact code.

Built for TypeScript and JavaScript projects. Works with the AI you already have (Claude Code, Copilot, Codex, OpenCode, Gemini, Ollama, any API) or fully offline.

## Using it

Click the **CodeFlow icon in the activity bar** (or **CodeFlow** in the status bar). From there:

- **Show Codebase Map**: an overview of the whole codebase. Click any part to go one level deeper:
  **codebase → folders → files → functions → step-by-step flow**. The breadcrumb at the top takes you back out. You can also right-click a folder or file in the Explorer → **Show in Codebase Map**.
- **Explain a Feature Flow…**: type a question such as *How does authentication work?*
- **Right-click a function → Show Flow From Here**: everything that function calls, in order.

The sidebar keeps your recent flows; expand one to see its steps and click a step to jump to the code.

The first time, CodeFlow asks which AI to use. Change it any time with **CodeFlow: Choose AI Provider…**.

### The codebase map on big repos

The map never analyses the whole codebase in detail. A one-time scan reads only `import` lines (about 1 second per 20,000 files) and is kept up to date as files change. Each level is built only when you open it (tens of milliseconds) and shows at most 40 parts and the 120 strongest connections; the rest are folded into "+N more". The structure appears instantly; if you've picked an AI, it fills in what each part does a few seconds later, without blocking you.

In the graph:

| Action | Result |
| --- | --- |
| Click a box | In a flow: opens that function. In the map: goes one level deeper (Cmd/Ctrl+click opens the code) |
| Click an arrow | Opens the line where the call (or import) happens; thicker arrows mean more of them |
| ← / → | Step through the flow in order |
| Drag, scroll | Pan |
| Ctrl/Cmd + scroll, pinch | Zoom |
| `F` | Fit to view |
| Hover a file in the sidebar | Highlight that file's functions |

Dashed boxes are library code. Dashed arrows mean "calls this through helpers that were hidden".

## NestJS

CodeFlow understands NestJS apps beyond plain function calls:

- **Routes are entry points.** `@Controller` + `@Get/@Post/…` (with the `setGlobalPrefix` prefix) become routes like `POST /api/auth/login`. Ask "how does login work?" and the flow starts at the route. In the codebase map, an **API routes** box lists controllers → routes → each route's flow.
- **The request pipeline.** A route's flow starts with what runs before the handler, in NestJS order: `@UseGuards` → `@UseInterceptors` → `@UsePipes` → handler. Passport is followed through: `AuthGuard('jwt')` (or a `JwtAuthGuard extends AuthGuard('jwt')`) leads to your `JwtStrategy.validate`. Library pieces like `ValidationPipe` appear as dimmed boxes.
- **Dependency injection.** Services injected by class type resolve directly. Calls through an interface or token (`@Inject(USER_REPO) repo: UserRepository`) are followed to the implementing class.
- **Events, queues and microservices.** `emit('user.created')` is linked to `@OnEvent('user.created')` (wildcards too), `emailQueue.add('welcome')` to `@Process('welcome')` (or the queue's default processor, Bull or BullMQ), and `client.send/emit('pattern')` to `@MessagePattern` / `@EventPattern`. The event or job name is written on the arrow.

Right-clicking a controller method → **Show Flow From Here** includes its pipeline automatically. The `sample-nest/` folder is a small app that exercises all of this.

Not covered yet: global guards/interceptors (`APP_GUARD`, `app.useGlobalGuards`), middleware, exception filters, and `@Cron` jobs.

## AI providers

| Provider | Setup | Where your code goes |
| --- | --- | --- |
| **Offline** | Nothing | Nowhere. Steps follow the call order; descriptions come from the code's doc comments. |
| **Claude Code CLI** | `claude` installed and logged in | Anthropic, through your Claude login |
| **Codex CLI** \* | `codex` installed and logged in | OpenAI |
| **OpenCode CLI** \* | `opencode` installed and configured | Whichever provider OpenCode uses |
| **Gemini CLI** \* | `gemini` installed and logged in | Google |
| **VS Code chat model** | e.g. GitHub Copilot Chat | That model's provider |
| **Anthropic API** | API key (**CodeFlow: Set API Key…**) | Anthropic. Uses `claude-opus-5-5` by default, with server-side refusal fallbacks. |
| **OpenAI-compatible API** | Base URL, model, optional key | Your server: OpenAI, OpenRouter, LM Studio, Groq… |
| **Ollama** | Ollama running locally | Nowhere: runs on your machine |
| **Custom command** | `codeflow.customCommand` | Whatever your command does |

\* Presets written from each tool's documentation but not yet tested against the real CLI. If one misbehaves, use **Custom command** with the right flags.

CLI tools run in a temporary folder, not your project, with tools disabled where the CLI allows it. CodeFlow only sends the source of the functions in the flow, never the whole project.

If the AI fails (not logged in, timeout, bad answer), CodeFlow shows the offline view and says why at the top.

## How it works

1. **Find entry points.** Your question becomes search terms (`login`, `auth`, `token`…), and CodeFlow searches the workspace symbols with them. Offline, a built-in synonym list and a preference for controllers, routes and handlers pick the start. With AI, the model picks it.
2. **Follow the calls.** CodeFlow walks outgoing calls through VS Code's call hierarchy, which is backed by the TypeScript server VS Code already runs. Every node is a real symbol with a real location.
3. **Explain.** The model reads each function's code, orders the steps, explains them and drops noise. It refers to nodes by short ids, and any id that isn't in the real graph is ignored, so a click always lands on real code.

There's no background indexing: work only happens when you run a command.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `codeflow.provider` | `auto` | Which AI to use. `auto` asks on first use. |
| `codeflow.model` | `""` | Model for the provider, e.g. `sonnet` (Claude Code), `claude-opus-5-5` (Anthropic API), `llama3.1` (Ollama) |
| `codeflow.cliPath` | `""` | Full path to the CLI if it isn't found automatically |
| `codeflow.customCommand` | `[]` | e.g. `["llm", "-m", "gpt-4o"]`. Prompt goes on stdin, or replaces `{prompt}` |
| `codeflow.openaiBaseUrl` | OpenAI | Base URL for the OpenAI-compatible provider |
| `codeflow.ollamaUrl` | `http://localhost:11434` | Ollama server |
| `codeflow.timeoutSeconds` | 180 | Give up on the AI and show the offline view after this long |
| `codeflow.maxDepth` | 5 | Call levels to follow from the entry point |
| `codeflow.maxNodes` | 60 | Stop expanding after this many functions |

API keys are stored in VS Code's secret storage, never in settings.

## Known limits

- Static call analysis can't see calls that only happen at runtime, such as functions passed as callbacks (`app.post('/login', loginHandler)`) or emitters other than the NestJS ones above. In those cases, start from the handler itself with **Show Flow From Here**.
- CLI providers take about 20–30 seconds per flow, because each call starts the CLI. APIs and VS Code models are faster.
- Workspace symbol search needs the TypeScript server to have loaded the project. CodeFlow opens a file in the background if the first search finds nothing.

## Development

```sh
npm install
npm run build       # bundle to dist/
npm run watch       # rebuild on change
npm run typecheck
npm test            # pure logic + CLI runner, plain Node
CODEFLOW_LIVE=1 npm test   # also calls your real Claude Code CLI
npm run package     # build codeflow-<version>.vsix
```

Press **F5** to launch an Extension Development Host with the `sample/` auth app open. Try *How does login work?*, or right-click `loginHandler` in `sample/src/controllers/auth.controller.ts`.

```
src/
  extension.ts          commands, status bar, sidebar, progress, error handling
  host/
    indexer.ts          import scan + tsconfig alias / monorepo resolution (plain Node)
    nest.ts             NestJS decorators: routes, guards, handlers, strategies (plain Node)
    nestFlow.ts         request pipelines, interface → implementation, event/queue links
    codebaseIndex.ts    the index inside VS Code, kept current, with NestJS lookups
    overview.ts         one level of the codebase map (plain Node)
    explore.ts          map navigation: index upkeep, file/function levels, AI descriptions
    history.ts          the "Flows" sidebar
    callGraph.ts        outgoing-call walk via the call hierarchy
    entryPoints.ts      workspace symbol search, synonyms, ranking
    flow.ts             the pipeline, prompts, offline fallback
    flowPanel.ts        webview panel, click-to-jump
    llm/
      index.ts          provider picker, settings, API keys
      providers.ts      VS Code LM, CLI, Anthropic SDK, OpenAI-compatible, Ollama
      cliRunner.ts      spawning AI CLIs (no vscode import, tested in Node)
  shared/
    types.ts            types and messages shared with the webview
    graph.ts            graph contraction + layered layout
    narration.ts        applying (and validating) a model's answer
    offline.ts          offline steps, titles and doc comments
  webview/main.ts       SVG graph, steps sidebar, pan/zoom
media/webview.css       theme-aware styles
```

## Roadmap

- Follow callbacks passed as arguments (route handlers, event listeners) using references, not just calls
- Walk up from a helper to the real entry point with incoming calls
- Block-level view inside a function (branches, early returns, try/catch)
- Cache explanations per commit
