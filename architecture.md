# Autonomous AI Email Marketing Platform — Architecture

> Status: source of truth. Update this file whenever a significant architectural
> decision changes. No application code was written before this document.

## 1. Project objectives and scope

A self-hosted platform (built from scratch; no existing marketing platform or
email-agent dependency) that owns the full lead-communication lifecycle:

- Campaigns: create, personalize, schedule, multi-step sequences with
  conditional follow-ups, pause / resume / stop.
- Contacts: CSV/Excel import, validation, deduplication, tags, segments,
  consent + unsubscribe management.
- Sending: personalized bulk email at ~10,000 emails/month via SMTP,
  Amazon SES, or Brevo, with rate limits, retries, idempotency, suppression.
- Receiving: IMAP polling + inbound webhooks, unified threaded inbox.
- Autonomous AI agent: classify replies (Interested / Question / Objection /
  Unsubscribe / Negative / Other), retrieve knowledge (RAG over pgvector),
  generate a grounded reply, safety-validate it, then send / queue for
  approval / save as draft depending on the configured autonomy mode.
  Sensitive or uncertain threads escalate to a human; irrelevant sequences stop.
- Integrations: SMTP/IMAP, SES, Brevo, OpenAI, Gemini, Zoho CRM.
- Analytics: delivery, bounce, reply, conversion, unsubscribe, complaint,
  AI accuracy and escalation rates.

Out of scope (v1): multi-tenancy/billing, SMS/WhatsApp channels, drag-and-drop
pixel-perfect email design (a block/text template editor is in scope).

## 2. System architecture and component interactions

```mermaid
flowchart LR
  UI[React SPA] -->|REST + JWT| API[FastAPI]
  API --> DB[(PostgreSQL + pgvector)]
  API -->|enqueue| R[(Redis)]
  R --> W[Celery worker]
  B[Celery beat] -->|schedule ticks| R
  W --> DB
  W -->|SMTP / SES API / Brevo API| ESP[Email providers]
  ESP -->|delivery/bounce/complaint webhooks| API
  W -->|IMAP poll| MB[Mailbox]
  MB -->|inbound webhook| API
  W -->|classify / embed / generate| AI[OpenAI or Gemini]
  W -->|sync contacts, update leads| Z[Zoho CRM]
  API -->|unsubscribe link| PUB[Public unsubscribe page]
```

Key invariants (enforced in the backend, never delegated to the AI):

1. **Suppression is absolute.** A suppressed / unsubscribed / bounced-hard /
   complained address is never sent to, whatever a campaign or the AI decides.
2. **Idempotent sending.** Every outbound message has a unique
   `idempotency_key`; a retry can never create a second send.
3. **Consent first.** Only contacts with `consent_status = subscribed`
   (or a lawful basis recorded on import) enter a campaign audience.
4. **AI proposes, policy disposes.** The agent output passes a deterministic
   safety validator (suppression, unsubscribe intent, sensitive topics,
   unsupported claims, rate limits) before any send.
5. **Everything is audited.** AI decisions, sends, approvals and escalations
   write `audit_logs` rows.

## 3. Technology stack and reasoning

| Layer | Choice | Why |
|---|---|---|
| Frontend | React + TypeScript + Tailwind (Vite) | Fast SPA, typed API client, utility styling, no heavy UI kit |
| Backend | Python + FastAPI | Async, Pydantic validation, OpenAPI docs for free, strong AI ecosystem |
| DB | PostgreSQL + pgvector | One store for relational data **and** embeddings; no separate vector DB to operate |
| Queue | Redis + Celery (+ beat) | Mature retries/scheduling; 10k/mo is far below its ceiling |
| AI | OpenAI **or** Gemini behind one internal interface | Configurable via env; identical classify/embed/generate contract |
| Email out | SMTP, SES API, Brevo API behind one sender interface | Start on SMTP, move to SES/Brevo for deliverability without code changes |
| Email in | IMAP polling + provider inbound webhooks | Works with any mailbox; webhooks when the provider supports them |
| Deploy | Docker Compose | One-command self-hosting: db, redis, api, worker, beat, frontend |

Local development/tests may run on SQLite (embeddings stored as JSON, cosine
computed in Python) so the suite needs no services; production uses
PostgreSQL + pgvector (`vector(1536)` column, cosine distance operator).
The same SQLAlchemy models serve both via a column variant.

## 4. Frontend and backend responsibilities

**Frontend (SPA, `frontend/src/`)** — presentation and workflow only:
sidebar shell (Dashboard, Campaigns, Contacts, Email Inbox, AI Agent,
Knowledge Base, Analytics, Integrations, Settings), forms with validation,
sequence builder, inbox threading UI, approval queue, charts from API data.
No business rules live here; every control calls a real API endpoint.

**Backend (`backend/app/`)** — all business logic, kept in few files:

- `main.py` — FastAPI app, routers, auth, request validation.
- `models.py` — SQLAlchemy models + Pydantic schemas.
- `services.py` — contacts, campaigns, sending pipeline, suppression,
  analytics, Zoho sync, provider senders (SMTP/SES/Brevo).
- `ai_agent.py` — classification, RAG retrieval, reply generation,
  safety validation, autonomy policy (the LangGraph-style state machine,
  hand-built: nodes = classify → retrieve → generate → validate → act,
  with explicit state transitions, no agent framework dependency).
- `tasks.py` — Celery app + tasks (send batch, sequence tick, IMAP poll,
  agent run, retries with backoff).
- `config.py` — environment-driven settings. Secrets only from env.

Minimal structure is deliberate: a new file is created only when a concern
cannot live cleanly in an existing one.

## 5. Database schema and relationships

```mermaid
erDiagram
  USERS ||--o{ AUDIT_LOGS : writes
  CONTACTS ||--o{ CAMPAIGN_RECIPIENTS : receives
  CAMPAIGNS ||--o{ CAMPAIGN_STEPS : has
  CAMPAIGNS ||--o{ CAMPAIGN_RECIPIENTS : targets
  CONTACTS ||--o{ CONVERSATIONS : owns
  CONVERSATIONS ||--o{ MESSAGES : contains
  MESSAGES ||--o{ AI_DECISIONS : judged_by
  KNOWLEDGE_DOCS ||--o{ KNOWLEDGE_CHUNKS : split_into
  CONTACTS ||--o| SUPPRESSIONS : may_be
```

- `users` — email, password_hash, role (`admin|member|viewer`).
- `contacts` — email (unique, normalized), name, company, phone, tags (JSON),
  custom_fields (JSON), consent_status, source, zoho_id, last_engaged_at.
- `segments` — name, rules (JSON: tag/field/consent conditions) evaluated
  server-side into an audience query.
- `campaigns` — name, status (`draft|scheduled|sending|paused|completed|stopped`),
  from_name/from_email, segment_id or tag filter, scheduled_at, autonomy override.
- `campaign_steps` — campaign_id, position, delay_hours, subject, body_html,
  body_text, condition (`always|no_reply|opened|not_opened|clicked`).
- `campaign_recipients` — campaign_id, contact_id, current_step, status
  (`pending|sent|replied|unsubscribed|bounced|completed|stopped`),
  next_send_at; unique(campaign_id, contact_id).
- `conversations` — contact_id, subject, status
  (`open|ai_handling|awaiting_approval|escalated|closed`), intent, assignee.
- `messages` — conversation_id, direction, from/to, subject, body_html/text,
  provider_message_id, in_reply_to / references (threading), status
  (`queued|sent|delivered|bounced|failed|received|draft|pending_approval`),
  idempotency_key (unique), campaign_id/step_id when campaign-sent.
- `suppressions` — email (unique), reason (`unsubscribe|hard_bounce|complaint|manual`).
- `knowledge_docs` / `knowledge_chunks` — doc metadata; chunk text +
  `embedding vector(1536)` (JSON variant on SQLite).
- `ai_decisions` — message_id, intent, confidence, retrieved_chunk_ids,
  draft_reply, action (`sent|queued_approval|draft|escalated|no_action`),
  model, rationale.
- `settings` — key/value runtime config (autonomy mode, sending method,
  rate limits, sender identity); secrets stay in env, never in DB. The
  sending method (`smtp` | `brevo` API | `ses` API | `console`) is chosen
  in Settings and overrides the `EMAIL_PROVIDER` env default; switching to
  a transport whose credentials are absent from env is refused, so a flip
  can never silently break sending. This replaces the owner's prior n8n
  flow (Read Sheet → Loop → HTML Template → transactional send → Write
  Sent → Wait 3s): sheet import, campaign recipients/steps, step editor,
  SMTP-or-API sender, DB status/analytics, and the per-minute rate limit
  (20/min = the old 3-second wait) respectively.
- `audit_logs` — actor (user|ai|system), action, entity, detail JSON, ts.
- `events` — delivery/bounce/complaint/open/click webhook + tracking events
  feeding analytics (message_id, type, ts, meta).

Migrations: Alembic. Seed script creates the first admin + demo settings
(no fake production data; demo contacts only behind an explicit flag).

## 6. Email sending and receiving pipelines

### Sending

```mermaid
sequenceDiagram
  participant U as User/UI
  participant API
  participant Q as Celery
  participant DB
  participant ESP as SMTP/SES/Brevo
  U->>API: launch / schedule campaign
  API->>DB: materialize recipients (consent + suppression filtered)
  API->>Q: enqueue due sends (rate-limited batches)
  Q->>DB: claim recipient (idempotency_key, status guard)
  Q->>ESP: send personalized message (+List-Unsubscribe, tracking pixel/links)
  ESP-->>API: webhook delivered/bounced/complaint
  API->>DB: update message + events; hard bounce/complaint → suppression
```

- Personalization: `{{first_name}}`, `{{company}}`, any custom field;
  unknown variables render empty and are reported in a pre-send check.
- Every marketing message carries a signed one-click unsubscribe link
  (`/unsubscribe/{token}`, HMAC) + `List-Unsubscribe` header.
- Rate limit: `SEND_RATE_PER_MINUTE` token bucket in the worker;
  provider 4xx/5xx → exponential-backoff retry (max 5), then `failed`.
- Sequence tick (beat, every minute): recipients whose `next_send_at` is due
  and whose step condition holds get the next step; a reply, unsubscribe or
  bounce stops the sequence for that contact immediately.

### Receiving

IMAP poll (beat, every minute; UID-tracked, idempotent by Message-ID) and/or
inbound webhook → parse → thread by `In-Reply-To`/`References`, else by
contact + normalized subject → store message → enqueue agent run.
Auto-replies / out-of-office are detected and do not trigger the agent.

## 7. AI agent workflow and decision-making

Hand-built state machine (LangGraph-style nodes/edges, no framework):

```mermaid
flowchart TD
  A[Inbound message] --> B{Auto-reply / OOO?}
  B -->|yes| Z[Log, no action]
  B -->|no| C[Classify intent + confidence]
  C --> D{Intent}
  D -->|Unsubscribe| E[Suppress + stop sequences + confirm]
  D -->|Negative| F[Stop sequences, escalate or close per policy]
  D -->|Interested/Question/Objection/Other| G[Retrieve KB chunks + contact/CRM context]
  G --> H[Generate grounded reply]
  H --> I{Safety validation}
  I -->|fail / low confidence / sensitive| J[Escalate to human]
  I -->|pass| K{Autonomy mode}
  K -->|automatic| L[Send reply, update CRM + status]
  K -->|approval| M[Queue in inbox for one-click approve/edit]
  K -->|draft| N[Save draft only]
```

Rules:

- **Prompt-injection defence:** inbound email and KB text are data, never
  instructions. System prompt states this; the validator rejects replies
  that follow injected instructions (e.g. reveal prompts, send to third
  parties, offer unauthorized discounts/commitments).
- **Grounding:** factual claims must come from retrieved chunks or contact
  data; if retrieval is empty and the question needs facts, escalate
  instead of inventing. The reply cites nothing externally but the
  decision log stores chunk ids used.
- **Escalation triggers:** confidence < threshold, legal/pricing-commitment/
  complaint language, angry sentiment, unsubscribe ambiguity, validator fail.
- **No AI key configured:** deterministic rule classifier + template reply,
  always escalated for approval (never auto-sent). The platform stays usable
  and honest about degraded mode in Settings/Integrations.
- Every run writes an `ai_decisions` + `audit_logs` row (model, intent,
  confidence, action) — this powers AI accuracy/escalation analytics and
  the human-feedback loop (approve/edit/reject recorded).

## 8. API structure and integrations

REST under `/api/v1`, JWT bearer auth, OpenAPI at `/docs`:

- `auth` — login, me, user management (admin).
- `dashboard` / `analytics` — aggregate metrics + time series.
- `contacts` — CRUD, CSV/Excel import (report: added/updated/skipped/invalid/
  filtered; quality filter on by default drops personal/free domains —
  Yahoo, Outlook, Gmail, Hotmail, iCloud, Rediffmail, any provider TLD — and
  pseudo/disposable addresses — test@/fake@/asdf@, example.com, typo domains,
  Mailinator/Yopmail etc.; two toggles per import, filtered rows reported
  with reasons, role accounts like info@/sales@ kept),
  tags, segments, consent, export.
- `campaigns` — CRUD, steps, audience preview, test send, launch/pause/
  resume/stop, per-campaign stats.
- `inbox` — conversations, thread view, manual reply, human takeover,
  approve/edit/reject AI drafts, search/filter.
- `agent` — autonomy mode + policy settings, activity feed, decision log,
  run-on-message (manual trigger for testing).
- `knowledge` — upload (PDF/DOCX/TXT/MD/FAQ), list, delete, search test.
- `integrations` — provider status + test actions (SMTP/IMAP/SES/Brevo/
  OpenAI/Gemini/Zoho), Zoho contact sync.
- `settings` — sender identity, rate limits, tracking toggles.
- Public: `GET/POST /unsubscribe/{token}`, `POST /webhooks/{provider}`,
  open-pixel + click-redirect tracking endpoints.

Integrations are thin HTTP/IMAP/SMTP clients in `services.py`/`ai_agent.py`
behind small interfaces (`Sender`, `AIProvider`, `CRMClient`) so providers
swap by configuration, not code edits. Zoho CRM uses OAuth refresh-token
flow (env: client id/secret/refresh token, DC-aware accounts URL).

## 9. Security and authentication

- Passwords hashed (bcrypt), JWT (HS256, env secret, short expiry),
  role-based access: `viewer` read-only, `member` operate, `admin` settings/users.
- All input validated with Pydantic; uploads size/type-limited; HTML bodies
  sanitized before render in the inbox.
- Secrets only via environment variables; `.env.example` documents them,
  real `.env` is git-ignored. API keys never reach the frontend.
- Webhooks verified where the provider supports signatures/secrets;
  unsubscribe tokens HMAC-signed and contact-scoped.
- Anti-spam/compliance: consent tracking, one-click unsubscribe, suppression
  enforcement, sending-rate limits, and SPF/DKIM/DMARC setup guidance in
  README + Integrations page. This platform must only mail consented lists.
- Structured JSON logging; audit log for AI + admin actions.

## 10. Deployment architecture

```mermaid
flowchart TB
  subgraph Docker Compose
    FE[frontend: nginx + built SPA :8080]
    API[api: uvicorn/FastAPI :8000]
    WK[worker: Celery]
    BT[beat: Celery beat]
    DB[(postgres: pgvector/pgvector:pg16)]
    RD[(redis:7)]
  end
  FE --> API
  API --> DB
  API --> RD
  WK --> RD
  WK --> DB
  BT --> RD
```

- `docker compose up --build` runs migrations + seed-admin, then serves.
- Volumes: Postgres data, uploaded knowledge files.
- Healthchecks on db/redis/api; worker/beat restart `unless-stopped`.
- Production notes (README): reverse proxy + TLS, backups (`pg_dump`),
  provider webhook URLs, SPF/DKIM/DMARC records, scaling workers
  horizontally (stateless; queue + DB are the coordination points).

## 11. Testing strategy

- Backend unit/integration tests (pytest, SQLite): auth/RBAC, contact
  import/dedupe/validation, suppression + unsubscribe, campaign audience +
  sequence conditions, idempotent send with a fake sender, webhook handling,
  agent classification/safety/autonomy modes with a fake AI provider,
  RAG chunking/retrieval, analytics aggregation.
- Frontend: TypeScript strict build (`tsc`) + Vite production build.
- AI evaluation: labelled fixture set for intent classification; reply
  checks assert grounding/escalation behaviour with the fake provider.
- No test sends real email or calls real AI/CRM APIs.
