# Changelog

All notable changes to CodeGlass are listed here.

## 0.4.0 (2026-12-11)

- Renamed from CodeFlow to **CodeGlass**, because the Marketplace already has many extensions called CodeFlow. The extension id is now `sounak001.codeglass`, commands are `CodeGlass: …`, and settings are `codeglass.*`.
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
