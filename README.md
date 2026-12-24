# Outreach Assistant

## Live Deployment

- **Frontend (Cloudflare Pages)** — <https://outreach-assistant.pages.dev>
- **Backend API (Railway)** — <https://outreach-assistant-production-50137f28.up.railway.app>
- **Health Endpoint** — <https://outreach-assistant-production-50137f28.up.railway.app/api/health>

## What it does

Build a creator outreach campaign in the visual editor or describe it in plain English. Gemini drafts a workflow and gets one repair attempt if validation fails. Review the steps before enrolling anyone.

Send and receive Discord DMs and email. Outbound email uses Brevo over HTTPS when `BREVO_API_KEY` is set and falls back to Gmail SMTP when it is unset. The app polls Gmail over IMAP for inbound replies. The outreach monitor refreshes every five seconds so managers can follow replies, delivery attempts and stops.

## Architecture and key engineering decisions

- **PostgreSQL tables** store contacts (`streamers`), goals and JSONB graphs (`campaigns`), progress (`enrollments`), conversation history (`messages`) and decisions (`activity_logs`).
- **Two-phase delivery** claims due rows with `FOR UPDATE SKIP LOCKED` and commits the intent and lease. The worker rechecks eligibility, dispatches without holding row locks over provider I/O, then records the outcome under lock.
- **Pinned workflows** keep a graph snapshot on each enrollment. Campaign edits apply to new enrollments.
- **ChannelRegistry** routes sends to adapters. An SMS adapter could reuse the send contract and normalized inbound events.

See the [architecture](docs/ARCHITECTURE.md), [decision log](docs/DECISIONS.md) and [edge-case matrix](docs/EDGE_CASES.md).

## Edge cases handled

| Situation | Behavior |
| --- | --- |
| Reply races a send | Recheck status, lease and `last_inbound_at` just before dispatch. An in-flight request cannot be recalled. |
| Discord message burst | Combine one sender’s DMs after 6 seconds of silence or 12 seconds total. |
| Quoted email reply | Match RFC 2822 `In-Reply-To` and `References` against stored message IDs, verify the sender and strip quoted text. |
| Closed Discord DMs (`50007`) | Switch immediately to Email when configured as fallback. |
| Transient failure | Retry up to three times with exponential backoff. |
| Restart during delivery | Reuse the durable `idempotency_key` for explicit retries. Skip sent intents and hold uncertain deliveries for review. |
| Completed, opted out or failed | Stop future sends. Late replies stay in history and cannot reopen terminal work. |
| Invalid Gemini graph | Validate flat JSON with the shared schema and graph rules. After one failed repair, return HTTP 422 with errors. |

## Local setup and verification

Use Node.js 24, pnpm 10 and an existing PostgreSQL database. Run from the repository root.

```sh
corepack enable
pnpm install
cp .env.example .env
```

Set `DATABASE_URL` in the root `.env`. Tests create isolated schemas and need a role with permission to create schemas. Optionally set `TEST_DATABASE_URL` for a separate database.

For real integrations, set `DISCORD_BOT_TOKEN`, `GMAIL_USER`, `GMAIL_APP_PASSWORD` and `GEMINI_API_KEY`. Use a dedicated Gmail inbox because the poller records and marks processed mail as seen. `GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`.

```sh
pnpm db:migrate
pnpm db:seed
pnpm --filter @outreach/api smoke:live
pnpm dev
```

The seed adds a creator intro call and a sponsor form follow-up, skips existing names and enrolls nobody. The smoke command reports configuration. Append `--live --discord-user <id>` to check provider connections without sending outreach.

Open [localhost:5173](http://localhost:5173). Vite proxies `/api` to [port 3000](http://localhost:3000/api/health). In another terminal run `pnpm typecheck && pnpm test && pnpm build`.

Sign up to enter the shared workspace. All registered users have the same access to contacts, campaigns, messages and AI generation. Set `SIGNUP_INVITE_CODE` on the API before public use to restrict registration. Leaving it empty allows anyone to register. Sessions expire after seven days.

## Deployment

1. **Railway** — Connect PostgreSQL and set the API service’s `DATABASE_URL` and provider variables. Build from the repository root with `Dockerfile`. The container applies compiled migrations before starting the API and worker on `0.0.0.0:$PORT`. Seeding is manual. Set the health check to `/api/health`.
2. **Cloudflare Pages** — Use the repository root, Node 24 and build command `pnpm --filter @outreach/shared build && pnpm --filter @outreach/web build`. Publish `apps/web/dist`. Set `VITE_API_BASE_URL` to the Railway HTTPS origin without `/api`. Vite copies `apps/web/public/_redirects` for SPA routes.
3. **Connect the services** — Set Railway’s `ALLOWED_ORIGINS` to the Pages origin, for example `https://my-app.pages.dev`. Separate multiple trusted origins with commas. The API falls back to legacy `WEB_ORIGIN` or local Vite. Check database and runtime flags on the health endpoint.

Keep credentials on Railway. The Docker image sets `NODE_ENV=production` for Secure, HttpOnly, SameSite=None cookies and assumes one trusted proxy for IP rate limiting. Browsers that block third-party cookies may require the frontend and API to use subdomains of the same site. Local HTTP uses SameSite=Lax.
