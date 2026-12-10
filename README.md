# CodeFlow

Understand code you didn't write. Ask "how does login work?" and CodeFlow draws the flow step by step: which files, which functions, in what order, with a plain-English explanation of each step. Click any box to jump to that exact line.

Built for TypeScript and JavaScript projects.

## Using it

- **Command Palette → `CodeFlow: Explain a Feature Flow…`** and type a question, for example *How does authentication work?*
- **Right-click a function → `Show Flow From Here`** to see everything that function calls.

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

## How it works

1. **Find entry points.** The language model turns your question into search terms (`login`, `auth`, `token`…). CodeFlow searches workspace symbols with them, and the model picks where the flow starts.
2. **Follow the calls.** CodeFlow walks outgoing calls through VS Code's call hierarchy, which is backed by the TypeScript language server that is already running. Every node is a real symbol with a real location.
3. **Explain.** The model reads the code of each function, orders the steps, writes a short explanation for each one, and drops noise like logging. Any node id it returns that isn't in the real graph is ignored, so a click always lands on real code.

Without a language model (or with `codeflow.useLanguageModel` off), you still get the full call graph with click-to-jump.

**Why it stays light:** there are no runtime dependencies, no parser to bundle and no background indexing. Work only happens when you run a command. The webview is plain TypeScript and SVG with a small built-in layout routine, about 40 KB in total.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `codeflow.maxDepth` | 4 | Call levels to follow from the entry point |
| `codeflow.maxNodes` | 60 | Stop expanding after this many functions |
| `codeflow.useLanguageModel` | true | Use a VS Code language model to pick entry points and explain steps |
| `codeflow.modelFamily` | "" | Preferred model family, e.g. `claude-sonnet-4`; empty means the first available model |

Language models come from VS Code's Language Model API (`vscode.lm`), for example GitHub Copilot. VS Code asks for your consent the first time.

## Known limits

- Static call analysis can't see calls that only happen at runtime: functions passed as callbacks (`app.post('/login', loginHandler)`), event emitters, dependency injection. In those cases, start from the handler itself with **Show Flow From Here**.
- Workspace symbol search needs the TypeScript server to have loaded the project. CodeFlow opens a file in the background if the first search finds nothing.

## Development

```sh
npm install
npm run build       # bundle to dist/
npm run watch       # rebuild on change
npm run typecheck
npm test            # graph algorithms, plain Node
```

Press **F5** to launch an Extension Development Host with the `sample/` auth app open. Try *How does login work?*, or right-click `loginHandler` in `sample/src/controllers/auth.controller.ts`.

```
src/
  extension.ts          commands, progress, error handling
  host/
    callGraph.ts        outgoing-call walk via the call hierarchy
    entryPoints.ts      workspace symbol search + ranking
    flow.ts             the pipeline + prompts + narration validation
    llm.ts              vscode.lm wrapper
    flowPanel.ts        webview panel, click-to-jump
  shared/
    types.ts            types and messages shared with the webview
    graph.ts            graph contraction + layered layout (pure, tested)
  webview/main.ts       SVG graph, steps sidebar, pan/zoom
media/webview.css       theme-aware styles
```

## Roadmap

- Follow callbacks passed as arguments (route handlers, event listeners) using references, not just calls
- Walk up from a helper to the real entry point with incoming calls
- Block-level view inside a function (branches, early returns, try/catch)
- Module/folder overview map
- Cache explanations per commit
