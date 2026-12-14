<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="CodeGlass logo">
</p>

# CodeGlass: Codebase Map, Call Graph & Code Flow Diagrams for VS Code

**CodeGlass is a free VS Code extension that shows how a codebase works: TypeScript, JavaScript, Python, Java, C#, Go, Rust, PHP, Ruby, C/C++ and Kotlin.** It draws a map of the codebase that you can zoom into, from folders to files to functions. It also draws call graphs and step-by-step flow diagrams for questions like *"how does login work?"*, and every box links to the exact line of code. CodeGlass understands NestJS routes, guards, dependency injection, events and queues. It works on projects of any size, from a few files to monorepos with tens of thousands. It can explain the code using Claude, GitHub Copilot, Codex, Ollama or any other AI, or fully offline.

[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=littleboy.codeglass) · [Website](https://littleboy9.github.io/codeglass/) · works with TypeScript, JavaScript, Python, Java, C#, Go, Rust, PHP and more

![CodeGlass codebase map of a NestJS app, with AI descriptions of each part](media/screenshots/map.png)

## Why CodeGlass?

A lot of code now gets written by AI assistants, copied from examples, or inherited from someone else. CodeGlass is for the moment you need to understand code you didn't write:

- **"What is this project, and how do its parts fit together?"** Open the codebase map.
- **"How does login actually work here?"** Ask, and get the flow step by step: which files, which functions, in what order.
- **"Where is that in the code?"** Click any box or arrow to jump to the exact line.

## Features

### Codebase map you can zoom into

An interactive architecture diagram of your workspace. Arrows show which part imports which, and thicker arrows mean more imports. Click a part to go one level deeper:

**codebase → folders → files → functions → step-by-step flow**

A breadcrumb takes you back out. You can also right-click any folder or file in the Explorer and choose **Show in Codebase Map**.

### Step-by-step code flow diagrams

Ask a question in plain English ("How does authentication work?") or right-click a function and choose **Show Flow From Here**. CodeGlass follows the calls and numbers the steps in execution order. Each step gets a short explanation, and you can step through with ← / →.

![A NestJS registration flow: interceptor, validation pipe, controller, service, event listener and queue worker, explained by Claude](media/screenshots/register.png)

### Chat with your codebase

The **Chat** view in the CodeGlass sidebar answers anything about the project: *"How does registration work?"*, *"What does this project do?"*, *"Explain the file I have open"*. Its top line shows which AI is connected (e.g. **● Claude Code CLI · ready**) with a link to change it.

For each question, CodeGlass first gathers context from its own graph: the project map, the functions and routes that match, the call flows from the two best matches with their code, and the file you have open. Then your AI answers once. Every function and `file:line` in the answer is a checked link to the real code, **Show flow** opens the diagram it was based on, and each answer says what CodeGlass looked at.

<img src="media/screenshots/chat.png" width="420" alt="The CodeGlass chat in the sidebar: Claude Code CLI ready, a question about registration answered with links to the code and a Show flow button">

### Ask about what you're looking at

Every view has an **Ask** box. Looking at a file, a flow or a folder, type a question like *"Where does the Sign Up link go?"* or *"What happens if the password is wrong?"*. Your AI provider answers using that view's code, and every function and `file:line` in the answer is a link to the real code: CodeGlass checks each one against your files before it becomes clickable. Follow-up questions keep the conversation going while you stay on the same view.

![The Ask box in CodeGlass: a question about auth.controller.ts answered with links to the code](media/screenshots/ask.png)

### NestJS-aware

- **HTTP routes are entry points.** `@Controller` and `@Get`/`@Post`/…, with the `setGlobalPrefix` prefix, become routes like `POST /api/auth/login`. Paths written as constants, such as `@Controller(RouteKey.Users)`, are resolved too. The map has an **API routes** level: controllers → routes → each route's flow.
- **The request pipeline, in order:** guards → interceptors → pipes → handler. `AuthGuard('jwt')` is followed into your Passport `JwtStrategy.validate()`.
- **Dependency injection:** calls through an interface or injection token (`@Inject(USER_REPO) repo: UserRepository`) are followed to the implementing class.
- **Events, queues and microservices:** `emit('user.created')` is linked to its `@OnEvent` listener, `queue.add('welcome')` to its `@Process` worker (Bull and BullMQ), and `client.send()` to its `@MessagePattern` handler.

### Works with any AI, or none

Pick the AI you already use: **Claude Code**, **GitHub Copilot** (or any VS Code chat model), **Codex**, **OpenCode**, **Gemini CLI**, the **Anthropic API**, any **OpenAI-compatible** API, a local **Ollama** model, or your own command. Or use **Offline mode**, where nothing leaves your machine.

### A codebase graph for your AI agent (MCP)

Claude Code, Cursor, Codex and other agents can use CodeGlass too. Instead of rounds of grep and reading whole files, an agent asks CodeGlass and gets the answer in a few hundred tokens, with `file:line` for every step, so it opens only the files it needs:

```
Flow: POST /api/auth/login  (17 functions)
1. login (AuthController) [POST /api/auth/login]  server/src/controllers/auth.controller.ts:40
     calls: 2. login, 17. respondWithCookie
2. login (AuthService)  server/src/services/auth.service.ts:66
     calls: 3. getConfig, 8. getByEmail, 9. compareBcrypt, 12. createLoginResponse
…
```

Run **CodeGlass: Connect an AI Agent (MCP)…** and choose **Add to Claude Code** (or copy the config for another agent). The agent gets these tools:

| Tool | What the agent gets |
| --- | --- |
| `codeglass_find_entry` | Where a feature or request starts: routes, handlers, controllers, ranked |
| `codeglass_flow` | What runs, step by step, from a function, route or question |
| `codeglass_overview` | The parts of the project or a folder and which depends on which |
| `codeglass_dependencies` | What a file imports and what imports it, before changing it |
| `codeglass_routes` | HTTP routes (NestJS) with guards, interceptors and handlers |
| `codeglass_show` | Opens the diagram in your VS Code, so you see what the agent is reasoning about |

**Measured, not promised.** We asked the real Claude Code CLI four questions about [Immich](https://github.com/immich-app/immich), a 1,400-file NestJS app: once with only its usual tools, once with CodeGlass connected. Claude chose to use CodeGlass by itself in every run, and the answers were equally accurate.

| Question | Without CodeGlass | With CodeGlass |
| --- | --- | --- |
| Overview of how `server/src` is organized | 7 turns · 285k input tokens · $0.30 | **3 turns · 133k · $0.19** |
| Trace album sharing down to the database write | 7 turns · 291k · $0.29 | 7 turns · 228k · $0.23 |
| Trace password login down to the session token | 7 turns · 185k · $0.25 | 6 turns · 182k · $0.22 |
| Which files import `auth.service.ts`? | 5 turns · 132k · $0.18 | 4 turns · 176k · $0.18 |
| **All four** | **$1.03** | **$0.81 (22% less)** |

Single runs with Claude Code 2.1 (costs as it reports them), so expect some variation. The biggest win is getting oriented: a map of the project in one call instead of a directory crawl. For one file's importers, plain grep was already about as cheap.

The server runs inside VS Code, only on `127.0.0.1`, with a private token, and only after you connect an agent. The tools never call another AI, so they're fast and cost nothing extra. For Claude Code the token is stored in your local Claude config for the project, never in a file you commit.

### Fast and light on large codebases and monorepos

CodeGlass is built to stay out of your way on big repos:

- **Nothing runs until you use it.** No indexing on startup.
- **One quick scan.** The map reads only `import` lines, once. On the VS Code repository itself (about 17,000 files and 180,000 imports) the scan takes about 2 seconds and the index uses a few MB of memory.
- **Every level in milliseconds.** Each level of the map is built only when you open it: 30–50 ms on the VS Code repository, under 10 ms on a typical app.
- **Kept current cheaply.** File changes are applied in batches, so a `git checkout` or `npm install` touching thousands of files costs one quick update.
- **Readable at any size.** Each level shows at most 40 parts and the 120 strongest connections.
- **Respects your excludes.** `node_modules`, build output, minified files, `files.exclude`, `search.exclude` and `codeglass.exclude` are skipped.
- **Light on the language server.** Flows reuse the TypeScript server VS Code already runs, without opening extra editors.

Path aliases from `tsconfig.json` and monorepo workspace packages (npm, yarn and pnpm workspaces) are resolved.

## Languages

The **codebase map** works for every language below without any setup: CodeGlass reads the imports itself (Python modules, Java/Kotlin packages, C# namespaces, Go modules, Rust `mod`/`use`, PHP PSR-4 namespaces, Ruby `require`, C/C++ `#include`). In Java, Kotlin, C# and PHP, where classes in the same package or namespace use each other without an import, it also links files by the types they mention.

**Flows** (call graphs and step-by-step diagrams) use the language server of that language's VS Code extension, the same one behind Go to Definition. When an extension has no call hierarchy, CodeGlass follows Go to Definition instead.

| Language | Map | Flows | Tested on |
| --- | --- | --- | --- |
| TypeScript / JavaScript | ✓ | ✓ built in | NestJS and Express samples, the VS Code repository |
| Python | ✓ | ✓ with the Python extension (Pylance) | FastAPI full-stack template, Django (map) |
| Java | ✓ | ✓ with the Extension Pack for Java | Spring PetClinic |
| Rust | ✓ | ✓ with rust-analyzer | ripgrep |
| PHP | ✓ | ✓ with Intelephense | Laravel framework |
| C / C++ | ✓ | ✓ with clangd or C/C++ (cross-file flows need `compile_commands.json`) | Redis |
| C# / .NET | ✓ | with C# Dev Kit and the .NET SDK: expected to work, not yet tested | eShop (map) |
| Go | ✓ | with the Go extension: expected to work, not yet tested | Gin (map) |
| Kotlin | ✓ | with a Kotlin language server: not yet tested | unit tests |
| Ruby | ✓ | with Ruby LSP: expected to work, not yet tested | Sinatra (map) |

## Quick start

1. Install CodeGlass and open a project in any supported language.
2. Click the **CodeGlass icon** in the activity bar, or **CodeGlass** in the status bar.
3. Choose **Show Codebase Map**, or **Explain a Feature Flow…** and type a question.
4. The first time, pick which AI should explain the code, or choose **Offline**. You can change it later with **CodeGlass: Choose AI Provider…**.

| In the graph | What it does |
| --- | --- |
| Click a box | In a flow, opens that function. In the map, goes one level deeper (Cmd/Ctrl+click opens the code). |
| Click an arrow | Opens the line where the call, import, event or job is sent |
| ← / → | Step through the flow in order |
| Drag, scroll | Pan |
| Ctrl/Cmd + scroll, pinch | Zoom |
| `F` | Fit to view |

Dashed boxes are library code. Dotted purple arrows are events and messages, dotted orange arrows are queue jobs, blue arrows are the NestJS request pipeline, and dashed arrows lead from an interface to its implementation.

## FAQ

### How do I visualize the code flow of a function in VS Code?

Install CodeGlass, right-click the function name in any supported file (TypeScript, JavaScript, Python, Java, Rust, PHP, C…) and choose **Show Flow From Here**. CodeGlass draws everything that function calls as a numbered, step-by-step diagram. Click any step to open that code.

### How do I see an overview or architecture diagram of a codebase in VS Code?

Run **CodeGlass: Show Codebase Map**. It shows the top-level parts of your workspace and which part imports which. Click any part to zoom into its folders, files and functions.

### How can I understand code that was written by AI?

Ask CodeGlass about a feature in plain English, such as "How does checkout work?". It finds where the feature starts, follows the real calls, and explains each step. Every step links to the actual code, so you can check the explanation against the source.

### Does CodeGlass work offline, without AI?

Yes. In Offline mode, CodeGlass uses VS Code's TypeScript language server to follow calls. It numbers the steps in execution order and takes descriptions from the code's own comments and READMEs. Nothing leaves your machine.

### Which AI models does CodeGlass support?

Claude (through the Claude Code CLI or the Anthropic API), GitHub Copilot and any other VS Code chat model, OpenAI Codex CLI, OpenCode, Gemini CLI, any OpenAI-compatible API (OpenAI, OpenRouter, LM Studio, Groq), local models through Ollama, and any command-line tool you configure.

### Does CodeGlass send my code anywhere?

Only to the AI provider you choose, and only the source of the functions in the flow you asked about, never the whole project. With Offline mode or Ollama, nothing leaves your computer. API keys are kept in VS Code's secret storage. The agent server (for Claude Code and other agents) is off until you connect an agent, listens only on 127.0.0.1, needs a private token, and sends nothing anywhere itself: it answers the agent running on your machine.

### Does CodeGlass support NestJS?

Yes. It understands controllers and routes, guards (including Passport strategies), interceptors, pipes, dependency injection through interfaces and tokens, `@OnEvent` listeners, Bull and BullMQ queue workers, and microservice message handlers.

### Does it work on large codebases and monorepos?

Yes. On the VS Code repository (about 17,000 files), the one-time import scan takes about 2 seconds and each map level builds in 30–50 ms. Each level shows at most 40 parts and the 120 strongest connections, so even huge repos stay readable. Monorepo packages and `tsconfig` path aliases are resolved. To leave generated or vendored folders out, add them to `codeglass.exclude`.

### Will CodeGlass slow down VS Code?

No. Nothing runs at startup; the first scan happens when you first open the map. The index takes a few MB of memory even for very large repos, and file changes are applied in batches. Flows use the TypeScript language server VS Code already runs.

### How do I generate a call graph in VS Code (TypeScript, Python, Java, Rust…)?

Right-click a function and choose **Show Flow From Here**. CodeGlass follows every call from that function through your code (up to `codeglass.maxDepth` levels) and draws the call graph, with library calls shown as dashed boxes. To see which functions in one file call each other, open that file in the codebase map.

### How do I see a dependency graph of folders and files?

Open **CodeGlass: Show Codebase Map**. Each level is a dependency graph of the parts inside a folder: arrows show which folder or file imports which, and thicker arrows mean more imports. Click a part to see the dependency graph inside it. You can also right-click any folder in the Explorer and choose **Show in Codebase Map**.

### Does CodeGlass work with React, Next.js, Django, Spring, Laravel or Rails?

Yes: CodeGlass works with the code of any framework in the languages above, including React and Next.js (`.tsx`/`.jsx`), Express, Django, FastAPI, Spring, ASP.NET, Laravel and Rails. NestJS gets extra support for routes, guards, DI, events and queues. Vue and Svelte single-file components aren't analysed yet, but their `.ts`/`.js` files are.

### How is CodeGlass different from Madge or dependency-cruiser?

Madge and dependency-cruiser are command-line tools that produce a module dependency graph as an image or report. CodeGlass works inside VS Code and is interactive: you start from a map of the whole codebase and click down through folders and files to individual functions and their step-by-step call flows, and every box opens the code. It can also explain each step in plain English.

### How do I onboard onto a new codebase quickly?

Open the codebase map to see the main parts and how they depend on each other, with a one-line description of each. Then ask about the features you need, such as "How does checkout work?", to get each one as a numbered flow you can click through.

### Does CodeGlass work in Restricted Mode (untrusted workspaces)?

Yes. In Restricted Mode, CodeGlass ignores workspace settings that run a command or choose where code is sent (AI provider, model, CLI path, custom command and API URLs), so a repository can't change them. Your own user settings still apply.

### Which languages does CodeGlass support?

TypeScript, JavaScript, Python, Java, Kotlin, C#, Go, Rust, PHP, Ruby, C and C++. The codebase map works for all of them with no setup. Flows use the language's VS Code extension (built in for TypeScript and JavaScript); they have been tested on real projects in Python, Java, Rust, PHP and C, and are expected to work but not yet tested for C#, Go, Kotlin and Ruby. See [Languages](#languages).

### How is CodeGlass different from VS Code's built-in Call Hierarchy?

Call Hierarchy shows one function's callers or callees as a tree. CodeGlass turns a whole feature into a numbered flow diagram with explanations, and adds what Call Hierarchy can't see: NestJS guards and pipelines, events, queues and interface implementations. It also maps the whole codebase, not just one function.

### Can I chat with my codebase in VS Code?

Yes. Open the **Chat** view in the CodeGlass sidebar (or run **CodeGlass: Ask About This Codebase**) and ask anything. CodeGlass gathers the relevant code with its map and call graph (matching functions and routes, their call flows, the file you have open), then your chosen AI answers with links to the exact lines. The top of the view shows which AI is connected.

### Does CodeGlass use AI automatically?

No. Opening the map or a flow shows the instant offline view; the AI only runs when you click **Describe with AI**, ask in the chat or the Ask box, or use **Explain a Feature**. To have every view described automatically, set `codeglass.aiDescriptions` to `auto`.

### Can I ask questions about the code I'm looking at?

Yes. Every CodeGlass view (a file, a flow or a folder in the map) has an **Ask** box. Your chosen AI provider answers with that view's code as context, and the functions and `file:line` references in the answer are links to the real code. It needs an AI provider; in Offline mode the box offers to pick one.

### How do I give Claude Code, Cursor or Codex a map of my codebase?

Run **CodeGlass: Connect an AI Agent (MCP)…** in VS Code. For Claude Code, choose **Add to Claude Code**; for other agents, copy the MCP config into their settings. The agent can then ask CodeGlass where a feature starts, what a function calls step by step, how folders depend on each other and what imports a file, and gets compact answers with `file:line` instead of searching and reading files itself. In a test on a 1,400-file app, Claude Code with CodeGlass cost 22% less across four questions, and used half the input tokens (3 turns instead of 7) for an architecture overview.

### Is CodeGlass free?

Yes. CodeGlass is free and released under the MIT license. If you use a paid AI API, that provider's normal pricing applies.

## AI providers

| Provider | Setup | Where your code goes |
| --- | --- | --- |
| **Offline** | Nothing | Nowhere. Steps follow the call order; descriptions come from the code's comments. |
| **Claude Code CLI** | `claude` installed and logged in | Anthropic, through your Claude login |
| **Codex CLI** \* | `codex` installed and logged in | OpenAI |
| **OpenCode CLI** \* | `opencode` installed and configured | Whichever provider OpenCode uses |
| **Gemini CLI** \* | `gemini` installed and logged in | Google |
| **VS Code chat model** | e.g. GitHub Copilot Chat | That model's provider |
| **Anthropic API** | API key (**CodeGlass: Set API Key…**) | Anthropic. Uses `claude-opus-5-5` by default, with server-side refusal fallbacks. |
| **OpenAI-compatible API** | Base URL, model, optional key | Your server: OpenAI, OpenRouter, LM Studio, Groq… |
| **Ollama** | Ollama running locally | Nowhere: runs on your machine |
| **Custom command** | `codeglass.customCommand` | Wherever your command sends it |

\* Presets written from each tool's documentation but not yet tested against the real CLI. If one misbehaves, use **Custom command** with the right flags.

CLI tools run in a temporary folder, not your project, with their tools disabled where the CLI allows it. If the AI fails (not logged in, a timeout, a bad answer), CodeGlass shows the offline view and says why at the top.

## How it works

1. **Find the entry point.** Your question becomes search terms (`login`, `auth`, `token`…), and CodeGlass searches the workspace's symbols and NestJS routes for them. With AI, the model picks where the flow starts. Offline, a built-in synonym list and a preference for routes, controllers and handlers decide.
2. **Follow the calls.** CodeGlass walks outgoing calls through VS Code's call hierarchy, backed by the TypeScript language server VS Code already runs. It adds the links that call hierarchy can't see: NestJS pipelines, interface implementations, events and queues. Every box is a real symbol at a real location.
3. **Explain.** The model reads each function's code, orders the steps, explains them and drops noise. It refers to boxes only by ids from the real graph, and anything else is ignored, so a click always lands on real code.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `codeglass.provider` | `auto` | Which AI to use. `auto` asks on first use. |
| `codeglass.aiDescriptions` | `onRequest` | `onRequest`: the map and flows show the instant offline view with a **Describe with AI** button. `auto`: the AI describes everything you open |
| `codeglass.model` | `""` | Model for the provider, e.g. `sonnet` (Claude Code), `claude-opus-5-5` (Anthropic API), `llama3.1` (Ollama) |
| `codeglass.cliPath` | `""` | Full path to the CLI if it isn't found automatically |
| `codeglass.customCommand` | `[]` | e.g. `["llm", "-m", "gpt-4o"]`. The prompt goes on stdin, or replaces `{prompt}` |
| `codeglass.openaiBaseUrl` | OpenAI | Base URL for the OpenAI-compatible provider |
| `codeglass.ollamaUrl` | `http://localhost:11434` | Ollama server |
| `codeglass.timeoutSeconds` | 180 | Give up on the AI and show the offline view after this long |
| `codeglass.exclude` | `[]` | Extra globs to leave out of the map, e.g. `["**/generated/**"]` |
| `codeglass.agentServer.port` | `0` | Port for the agent server (MCP). `0` picks a stable port per project |
| `codeglass.maxDepth` | 5 | Call levels to follow from the entry point |
| `codeglass.maxNodes` | 60 | Stop expanding after this many functions |

## Known limits

- Static analysis can't see calls that only happen at runtime, such as functions passed as callbacks (`app.post('/login', loginHandler)`) or emitters other than the NestJS ones above. In those cases, start from the handler itself with **Show Flow From Here**.
- In NestJS, global guards and interceptors (`APP_GUARD`, `app.useGlobalGuards`), middleware, exception filters and `@Cron` jobs don't appear in route flows yet.
- CLI providers take about 20–30 seconds per flow, because each call starts the CLI. APIs and VS Code chat models are faster.
- Flows in other languages are as good as that language's VS Code extension. Some extensions search only types (Java, Rust), so "Explain a Feature" also looks at methods of matching types and at files named after your words. A language server must have loaded the project: Java needs its project import to finish, C# needs the .NET SDK, and clangd needs `compile_commands.json` for flows across files.
- Flows use VS Code's TypeScript language server, so they are as fast as it is. The codebase map doesn't depend on it and stays fast at any size. On very large repos made of many separate `tsconfig` projects (VS Code's own repository has dozens), the first flow into a part of the code can take 20 seconds or more while the language server loads that project. CodeGlass never waits forever: after 45 seconds it shows what it found with a note. If the TypeScript server runs out of memory on a huge repo, raise `typescript.tsserver.maxTsServerMemory`.

## Roadmap

- Follow callbacks passed as arguments (route handlers, event listeners) using references, not just calls
- Walk up from a helper to the real entry point
- Block-level view inside a function (branches, early returns, try/catch)
- Cache AI explanations per commit

## Contributing

Bug reports and ideas are welcome in [GitHub Issues](https://github.com/LittleBoy9/codeglass/issues). See [CONTRIBUTING.md](CONTRIBUTING.md) to build and test CodeGlass locally.

## License

[MIT](LICENSE)
