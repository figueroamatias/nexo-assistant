# Nexo — a personal assistant on WhatsApp

Nexo is a personal secretary you talk to on WhatsApp, by text or voice note. It manages Google Calendar, searches and summarizes Gmail, reads and writes Obsidian notes, sends reminders and a morning summary. It runs in production for personal use: a multi-user TypeScript backend on Render with PostgreSQL (Supabase) and Gemini.

It was built with a three-agent AI workflow (architect → implementer → reviewer) on top of Claude Code and Codex, described [below](#built-with-ai-agents).

## What it does

The bot speaks Spanish, so the examples are in Spanish:

| You write | Nexo |
|---|---|
| «¿Qué tengo mañana?» | Builds the day's agenda from Calendar plus dated notes and itineraries. |
| «Agendá el parcial de Física el jueves a las 9» | Shows a preview, waits for «sí», creates the event in the right calendar with a color by type (exam, class, errand…). |
| «Borrá los eventos de la facultad hasta el viernes» | Lists what it will delete and asks first; bulk operations are always confirmed. |
| «Buscá mails de la aerolínea» → «abrí el 3» | Searches both Gmail accounts, shows a numbered list and opens the chosen mail. |
| «¿A qué hora sale mi vuelo?» | Answers from Obsidian notes and mails, citing where each fact came from. |
| «Recordame pagar la luz el viernes a las 10» | Schedules a WhatsApp reminder. |
| A voice note | Transcribed, then handled like text. |
| — | A morning summary of the day at 10:00. |

## Architecture

```mermaid
flowchart LR
  WA[WhatsApp Cloud API] -- "signed webhook" --> API
  subgraph Render
    API[Fastify API] --> Q[(inbox / jobs)]
    Q --> W[Worker]
    W --> O[(outbox)]
  end
  Q & O -.-> DB[(PostgreSQL · Supabase<br/>RLS per user)]
  W --> G[Gemini<br/>LLM + transcription]
  W --> C[Google Calendar]
  W --> M[Gmail]
  W --> N[GitHub API<br/>Obsidian vault]
  O -- "send + delivery status" --> WA
  CR[pg_cron + pg_net] -- "wake · shared secret" --> API
```

1. **Ingress.** The webhook checks the HMAC-SHA256 signature over the raw bytes, filters account and phone number, resolves a verified identity and stores the event atomically before answering 200 (503 on a database failure, so Meta retries). Messages are deduplicated by their Meta id.
2. **Work.** An in-process worker rotates between users and claims jobs with `FOR UPDATE SKIP LOCKED` and renewable leases. Each job goes through authorization, settings and quotas, transcription if needed, and then the conversation engine.
3. **Conversation.** Gemini interprets the message and *proposes* an action as structured output. Code validates it against a schema. Every write (event, mail, note) is shown as a preview and only runs after an explicit «sí».
4. **Egress.** Replies go through a private outbox with retries and backoff. A send whose outcome is ambiguous is marked `unknown` and never blindly resent.
5. **Automations.** Reminders and the morning summary are queued in PostgreSQL; `pg_cron` + `pg_net` wake the Render instance only when there is work due, so it can sleep on the free tier.

## Engineering highlights

- **The LLM never writes directly.** It proposes; the code validates and the user confirms. Lists such as «abrí el 3» are resolved in code from the last list shown, not by the model.
- **Isolation per user.** Row-level security with a per-transaction owner context, composite foreign keys, explicit owner filters in every query, and a runtime database role that refuses to start if it is a superuser, owner or has `BYPASSRLS`.
- **Secrets and least privilege.** OAuth tokens encrypted with AES-256-GCM; the university mailbox is read-only by scope; the notes token is fine-grained to one private repository; the wake secret is compared in constant time; logs never include message content, headers or tokens.
- **Budgets.** Per-user and global quotas for LLM tokens and WhatsApp spend.
- **A secret scanner** (`npm run scan:secrets`) checks the tree and the whole git history before every deploy.
- **Security control matrix:** each control points to the code where it lives and the test that proves it: [`docs/stage9-security.md`](docs/stage9-security.md) (Spanish). Observability: [`docs/stage9-observability.md`](docs/stage9-observability.md).

## Testing

- 900+ automated tests with Vitest: unit tests, integration tests on an in-memory PostgreSQL (PGlite), and scripted LLM responses.
- `npm run test:postgres` starts a disposable local PostgreSQL 18 cluster to test migrations, RLS and role permissions for real.
- A network guard makes any real call to an external provider fail during tests.
- `npm run check` = typecheck + lint + tests + build.

## Built with AI agents

Development follows a three-role protocol shared by Claude Code and Codex ([`arnes/`](arnes/), [`.claude/`](.claude/), [`.codex/`](.codex/), [`.agents/`](.agents/)):

- **Architect** turns a goal into tasks with acceptance criteria. It does not write code.
- **Implementer** takes one task, works in its own git worktree and leaves evidence (tests, commands run).
- **Reviewer** runs the tests, checks each criterion with evidence and approves or rejects. It does not modify code.

Agents share state through `memoria/` (status, roadmap, decisions, tasks and a log). In the real project that folder is private; here it is only a [template](memoria/README.md). Before each deploy: `npm run check`, PostgreSQL tests, secret scan and a live schema test against Gemini. Deploys go out one at a time, each with its rollback commit written down.

## Tech stack

Node.js 22 · TypeScript · Fastify 5 · Zod · node-postgres · PostgreSQL on Supabase (RLS, pg_cron, pg_net, Vault) · Gemini · WhatsApp Cloud API · Google Calendar and Gmail APIs (OAuth) · GitHub REST API · Vitest · PGlite · ESLint · Render. Public website: React · Vite · Tailwind CSS on Vercel.

## Repository layout

| Path | Contents |
|---|---|
| `src/routes`, `src/providers` | HTTP routes, webhook validation, WhatsApp, transcription |
| `src/tasks`, `src/repositories` | Worker, job claiming, inbox/outbox |
| `src/assistant` | Conversation engine, Gemini contracts, agenda, memory, answers about mail and notes |
| `src/calendar`, `src/gmail`, `src/notes` | Integrations, each with its own OAuth and service |
| `src/automations`, `src/reminders` | Morning summary, reminders, wake endpoint |
| `supabase/migrations` | SQL migrations, applied one by one with review |
| `tests/`, `scripts/` | Test suite, PostgreSQL test runners, admin and diagnostic tools |
| `website/` | Public site with the legal pages Meta requires |

## Running locally

```bash
npm ci
cp .env.example .env    # every integration starts disabled
npm run check
npm run dev
```

Integrations stay off until they are configured: `CHANNEL_MODE=disabled`, `CONVERSATION_ENABLED=false`, `CALENDAR_ENABLED=false`. `DATABASE_URL` must point to a PostgreSQL database with the migrations applied, using a non-privileged login that belongs to `nexo_runtime`.

## About this repository

This is a public snapshot of a private repository, published as a portfolio piece. The commit history, operational notes and the agents' memory are not included. All rights reserved.
