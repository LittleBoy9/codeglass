# CodeFlow

Understand code you didn't write. Ask "how does login work?" and CodeFlow draws the flow step by step: which files, which functions, in what order, with a plain-English explanation of each step. Click any box to jump to that exact line.

Built for TypeScript and JavaScript projects. Works with the AI you already have (Claude Code, Copilot, Codex, OpenCode, Gemini, Ollama, any API) or fully offline.

## Using it

- Click **CodeFlow** in the status bar, or run **CodeFlow: Explain a Feature Flow…** from the Command Palette, and type a question such as *How does authentication work?*
- **Right-click a function → Show Flow From Here** to see everything that function calls.

The first time, CodeFlow asks which AI to use. Change it any time with **CodeFlow: Choose AI Provider…**.

In the graph:

| Action | Result |
| --- | --- |
| Click a box | Opens that function in the editor |
| Click an arrow | Opens the line where the call happens |
| ← / → | Step through the flow in order |
| Drag, scroll | Pan |
| Ctrl/Cmd + scroll, pinch | Zoom |
| `F` | Fit to view |
| Hover a file in the sidebar | Highlight that file's functions |

Dashed boxes are library code. Dashed arrows mean "calls this through helpers that were hidden".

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
| `codeflow.maxDepth` | 4 | Call levels to follow from the entry point |
| `codeflow.maxNodes` | 60 | Stop expanding after this many functions |

API keys are stored in VS Code's secret storage, never in settings.

## Known limits

- Static call analysis can't see calls that only happen at runtime: functions passed as callbacks (`app.post('/login', loginHandler)`), event emitters, dependency injection by token, decorators like NestJS guards. In those cases, start from the handler itself with **Show Flow From Here**.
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
  extension.ts          commands, status bar, progress, error handling
  host/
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
- Module/folder overview map
- Cache explanations per commit
