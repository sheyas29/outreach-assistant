# Outreach Assistant

Build goal-driven streamer outreach for talent agencies. Support real two-way Discord and Email, with room for SMS. Let non-technical managers author workflows manually or with plain-English AI prompts.

## Stack

- Use pnpm workspaces, Node.js 24, strict TypeScript, PostgreSQL via `pg`, Zod, and Vitest.
- `apps/api`: Use Express 5 (`express@^5` and `@types/express@^5`). Never install `express-async-errors` or mutate `req.query`.
- `apps/web`: Use React 19, Vite, and Tailwind CSS v4 via `@tailwindcss/vite` and `@import "tailwindcss";`. Do not add `tailwind.config.js` or PostCSS config. Keep `public/_redirects` with `/* /index.html 200` for Cloudflare Pages SPA routing.
- `packages/shared`: Keep Zod schemas, the workflow graph validator, and DTOs zero-I/O.
- Use `@google/genai` with flat, simple structured-output JSON schemas. Enforce strict graph rules in TypeScript via `packages/shared`.

## Rules

- Never silently mock Discord, Email, Gemini, or Postgres in production paths. Fail loudly when required environment variables are missing.
- Claim scheduled work with `FOR UPDATE SKIP LOCKED` inside a Postgres transaction. Re-check enrollment `status` and `last_inbound_at` immediately before sending.
- Persist a unique `idempotency_key` for every outbound send.
- Never commit `.env` or secrets. Commit only `.env.example` among environment files.
- Always run `pnpm typecheck`, `pnpm test`, and `pnpm build` before reporting a slice complete.

## Documentation map

- [Architecture](docs/ARCHITECTURE.md)
- [Decision log](docs/DECISIONS.md)
- [Edge-case matrix](docs/EDGE_CASES.md)
- [Repo skills](.agents/skills/)
