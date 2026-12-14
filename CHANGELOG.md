# Changelog

All notable changes to CodeGlass are listed here.

## 0.9.0 (2026-12-14)

Chat with your codebase, and AI only when you ask.

- **Chat view in the sidebar.** Ask anything about the project. CodeGlass gathers context from its own graph first (the project map, matching functions and routes, the call flows from the two best matches with their code, and the open file), then your AI answers once, with checked links to the exact lines, a **Show flow** button, and a note of what it looked at.
- **See which AI is connected.** The top of the chat shows the provider and whether it's ready (or not found, or Offline), with a link to change it.
- **AI only when you ask.** Opening the map or **Show Flow From Here** no longer calls the AI: you get the instant offline view and a **✨ Describe with …** button. Opening the map no longer asks you to pick a provider. Set `codeglass.aiDescriptions` to `auto` for the old behaviour.

## 0.8.0 (2026-12-14)

Ask about what you're looking at.

- **Ask box in every view.** Type a question about the file, flow or folder on screen ("Where does the Sign Up link go?", "What happens if the password is wrong?"). Your AI provider answers with that view's code as context: the whole file and the start of the files it calls, the code of each function in a flow, or the parts of a folder.
- **Every link is real.** The answer refers to boxes and `file:line`; CodeGlass checks each one against the graph and your files (the file must exist and the line must be in it) before it becomes a link. Anything else stays plain text. Clicking a box reference also highlights it in the graph.
- Follow-up questions use the last few answers about the same view. In Offline mode the box offers to choose an AI provider.

## 0.7.0 (2026-12-14)

A codebase graph for AI agents.

- **MCP server for Claude Code, Cursor, Codex and other agents.** Run **CodeGlass: Connect an AI Agent (MCP)…** and choose **Add to Claude Code** (or copy the config). Agents get six tools: `codeglass_find_entry` (where a feature starts), `codeglass_flow` (what runs, step by step), `codeglass_overview` (parts and dependencies of a folder), `codeglass_dependencies` (what a file imports and what imports it), `codeglass_routes` (NestJS routes) and `codeglass_show` (opens the diagram in your editor).
- Answers are compact text with `file:line` for every item and no source code, so an agent spends far fewer tokens finding its way. Measured with the Claude Code CLI on Immich (1,400 files): 22% lower cost across four questions, and an architecture overview in 3 turns instead of 7 with half the input tokens. For one file's importers, grep was already about as cheap.
- Local and private: the server runs inside VS Code on 127.0.0.1 with a per-project token, only after you connect an agent. It never calls another AI. For Claude Code the token goes into your local Claude config for the project, not a committed file.
- New setting `codeglass.agentServer.port` (0 = a stable port per project).

## 0.6.0 (2026-12-14)

Beyond JavaScript: Python, Java, C#, Go, Rust, PHP, Ruby, C/C++ and Kotlin.

- **Codebase map for 12 languages.** The import scan now reads Python imports, Java/Kotlin packages, C# `using` namespaces, Go modules (`go.mod`), Rust `mod`/`use` paths and workspace crates (`Cargo.toml`), PHP PSR-4 namespaces (`composer.json`) and `require`, Ruby `require`/`require_relative`, and C/C++ `#include`. In Java, Kotlin, C# and PHP, files are also linked by the types they mention, since same-package classes need no import. Tested on Django, Spring PetClinic, eShop, Gin, ripgrep, Laravel, Sinatra and Redis: every map level builds in 1–6 ms.
- **Flows in any language with a VS Code language extension.** Tested with Pylance (Python), the Java extension, rust-analyzer, Intelephense (PHP) and clangd (C). When an extension has no call hierarchy (Intelephense) or gives no outgoing calls, CodeGlass follows Go to Definition from each call in the function body instead.
- **Better "Explain a Feature" everywhere.** When a language server's search returns only types (Java, Rust), CodeGlass looks at their methods, including Rust `impl` blocks, and at files named after your words. Names are scored by whole words (`processCreationForm` matches "creation"). Test files, test modules and `#[test]` / `@Test` / `[Fact]` functions are skipped. "Cancelled" also matches "cancel".
- **Cleaner boxes:** Java/C# signatures (`processCreationForm(Owner, …) : String`) show as plain names; the file view finds methods inside namespaces, modules and Rust `impl` blocks.
- **Offline explanations** read Python docstrings, `#` comments and C# `///` XML docs, and skip Rust/C# attributes.
- **Library code** in virtualenvs, `site-packages`, `vendor/` and `target/` is shown as library boxes and left out of the map.
- The right-click menus and automatic start now cover all these languages.
- New landing page.

## 0.5.0 (2026-12-13)

Built for big repos, and smarter feature search.

- **Much faster codebase map on large repos.** Map levels build 10–20× faster: 30–50 ms per level on the VS Code repository (about 17,000 files), down from 540–750 ms.
- **Far less memory.** The import index no longer keeps every file's text alive by accident: about 3 MB instead of about 220 MB on the VS Code repository.
- **Lighter on the TypeScript server.** Flows read source text directly instead of opening documents, which made tsserver track and check extra files.
- **Batched file watching.** File changes are applied in one batch after things go quiet, so a `git checkout` or `npm install` touching thousands of files costs one update. Changes made during the first scan are no longer lost, and deleting or adding a whole folder updates the map.
- **Respects your excludes.** `files.exclude` and `search.exclude` now apply to the map, and the new `codeglass.exclude` setting leaves out any other folders. Minified files and more build folders (`.svelte-kit`, `.output`, `.vercel`…) are skipped by default. Very large workspaces (over 100,000 source files) get a note instead of a silently partial map.
- **Never hangs on a busy language server.** Every TypeScript language server request has a time limit, and a flow stops following calls after 45 seconds, showing what it found with a note. Slow "find implementations" lookups are capped. If the server is still loading the project, CodeGlass says so instead of "put the cursor on a function".
- **Smaller download, faster activation.** The Anthropic SDK is a separate file loaded only when the Anthropic API provider is used, so activation loads about 80 KB instead of about 600 KB.
- **Better offline feature search.** The words you type now count more than their synonyms, matching more of the question wins, plurals and tenses match ("albums", "shared"), and the HTTP verb is taken into account ("upload" prefers POST). For example, "How does login work?" now starts at `POST /auth/login` rather than another auth route.
- **NestJS:** route paths written as constants, such as `@Controller(RouteKey.Users)`, are resolved from their enum or `const`.
- **Restricted Mode:** CodeGlass now runs in untrusted workspaces. Settings that run a command or choose where code is sent are taken only from your user settings there.
- Clearer Marketplace listing and a longer FAQ.

## 0.4.0 (2026-12-11)

- Renamed from CodeFlow to **CodeGlass**, because the Marketplace already has many extensions called CodeFlow. The extension id is now `littleboy.codeglass`, commands are `CodeGlass: …`, and settings are `codeglass.*`.
- Added an icon, a Marketplace listing and an FAQ.

## 0.3.0 (2026-12-10)

NestJS awareness.

- HTTP routes from `@Controller` and `@Get`/`@Post`/… (with the `setGlobalPrefix` prefix) are entry points. "How does login work?" starts at the route.
- Route flows begin with the request pipeline in NestJS order: guards → interceptors → pipes → handler. `AuthGuard('jwt')` is followed to your Passport strategy's `validate()`.
- Calls through an interface or injection token are followed to the implementing class.
- Events (`@OnEvent`), queue jobs (Bull and BullMQ `@Process`) and microservice messages (`@MessagePattern`, `@EventPattern`) are linked to the code that emits them, with the event or job name on the arrow.
- The codebase map has an **API routes** level: controllers → routes → each route's flow.

## 0.2.0 (2026-12-10)

Codebase map and sidebar.

- **Codebase map:** an overview of the whole workspace that you can click into, going from folders to files to functions to step-by-step flows, with breadcrumbs back out.
- **Built for large repos:** a one-time import scan (about 1 second per 20,000 files) and levels built on demand, with at most 40 parts and the 120 strongest connections each.
- **AI descriptions:** with an AI provider chosen, each part's description fills in in the background.
- **CodeGlass sidebar:** an activity bar icon with recent flows. Expand a flow to see its steps.
- **Fix:** imports were attributed to the line before the import statement.

## 0.1.0 (2026-12-10)

Any AI, or none.

- **Providers:** Claude Code CLI, Codex CLI, OpenCode CLI, Gemini CLI, VS Code chat models (such as GitHub Copilot), the Anthropic API, OpenAI-compatible APIs, Ollama, or a custom command.
- **Offline mode:** steps follow the code's call order, and descriptions come from doc comments.
- **Fallback:** if the AI fails, you see the offline view along with the reason.

## 0.0.1 (2026-12-10)

- First version: "Explain a Feature Flow" and "Show Flow From Here" for TypeScript and JavaScript, with click-to-code.
