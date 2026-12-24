# Autonomous AI Email Marketing Platform

A self-hosted email marketing platform with an autonomous AI agent that reads
replies, classifies intent, retrieves answers from your knowledge base, and
drafts — or, if you allow it, sends — grounded replies. Built from scratch;
no existing marketing platform or email-agent framework underneath.

Designed for roughly **10,000 emails/month** on a single small server, with
deliverability, consent and human oversight treated as hard rules, not
settings the AI can talk its way around.

## What it does

- **Campaigns** — multi-step sequences with per-step delays and conditions
  (`always`, `no_reply`, `opened`, `not_opened`, `clicked`), scheduling,
  pause/resume/stop, audience preview, test sends, and personalization
  (`{{first_name}}`, `{{company}}`, any custom field).
- **Contacts** — CSV/Excel import with validation, deduplication, an
  import quality filter (personal/free domains like Yahoo/Outlook/Gmail and
  pseudo/disposable addresses like test@, example.com, Mailinator are
  filtered out by default, toggleable per import, with per-row reasons in
  the import report) and an added/updated/skipped/invalid/filtered report;
  tags, rule-based segments, consent
  tracking, export.
- **Sending** — via SMTP, Amazon SES or Brevo behind one sender interface,
  with rate limiting, exponential-backoff retries, idempotent sends (a retry
  can never double-send) and absolute suppression enforcement.
- **Unified inbox** — replies arrive by IMAP polling and/or inbound webhooks,
  threaded by `In-Reply-To`/`References`; manual replies, human takeover and
  an approval queue live in the same view.
- **AI agent** — classifies each reply (Interested / Question / Objection /
  Unsubscribe / Negative / Other), retrieves relevant knowledge-base chunks
  (RAG over PostgreSQL + pgvector), generates a grounded reply, runs it
  through a deterministic safety validator, then sends, queues for approval,
  or saves a draft depending on the autonomy mode. Sensitive, low-confidence
  or ungrounded threads escalate to a human; replies and unsubscribes stop
  sequences immediately.
- **Knowledge base** — upload PDF/DOCX/TXT/Markdown/FAQ documents; they are
  chunked and embedded for retrieval, with a search-test tool to see exactly
  what the agent would retrieve.
- **Analytics** — delivery, bounce, open, click, reply, conversion,
  unsubscribe and complaint rates, plus AI accuracy and escalation rates from
  the decision log.
- **Zoho CRM sync** — optional two-way contact sync and lead updates via the
  Zoho OAuth refresh-token flow.
- **Audit trail** — every AI decision, send, approval and escalation is logged
  with model, intent, confidence and rationale.

Hard invariants, enforced in backend code and never delegated to the AI:
suppressed/unsubscribed/hard-bounced/complained addresses are never mailed;
only consented contacts enter an audience; every marketing message carries a
signed one-click unsubscribe link and `List-Unsubscribe` header.

## Architecture

React + TypeScript + Tailwind (Vite) SPA → FastAPI (REST + JWT, OpenAPI at
`/docs`) → PostgreSQL with pgvector for relational data **and** embeddings;
Redis + Celery (worker + beat) for sending, sequence ticks, IMAP polling and
agent runs. OpenAI or Gemini sit behind one internal AI interface; SMTP, SES
and Brevo behind one sender interface, so providers swap by configuration,
not code edits.

The full design — data model, pipelines, agent state machine, security model
and testing strategy — is in [architecture.md](architecture.md), which is the
source of truth for this project.

## Quick start (Docker Compose)

Requirements: Docker with the Compose plugin. Nothing else.

```bash
git clone <this-repo-url>
cd autonomous-ai-email-marketing
cp .env.example .env
```

Edit `.env` and set at least:

- `JWT_SECRET` — generate one:
  `python -c "import secrets; print(secrets.token_urlsafe(48))"`
- `ADMIN_PASSWORD` — password for the first admin account
  (`ADMIN_EMAIL` defaults to `admin@example.com`)
- `POSTGRES_PASSWORD` — anything other than the shipped default

Then:

```bash
docker compose up --build
```

This starts six services — `db` (PostgreSQL + pgvector), `redis`, `api`,
`worker`, `beat`, `frontend` — runs database migrations, seeds the admin user
and default settings, and serves:

| What | URL |
|---|---|
| Web UI | http://localhost:8080 |
| API + OpenAPI docs | http://localhost:8000/docs |
| Health check | http://localhost:8000/health |

Log in with `ADMIN_EMAIL` / `ADMIN_PASSWORD` from your `.env`, then change the
password. Out of the box the platform is in **approval-required** autonomy
mode and, until you configure an email and AI provider, sending uses your SMTP
settings and the AI runs in degraded mode (see below) — nothing sends itself
without you.

Useful commands:

```bash
docker compose ps                 # service + health status
docker compose logs -f api worker # follow logs
docker compose down               # stop (data volumes are kept)
docker compose down -v            # stop and delete all data
```

Host ports are configurable in `.env` (`FRONTEND_PORT`, `API_PORT`,
`DB_PORT`). The database port is published for local debugging only — remove
that mapping from `docker-compose.yml` in production.

## Local development (without Docker)

Backend (SQLite is fine for development; embeddings are stored as JSON and
cosine similarity is computed in Python — production uses pgvector):

```bash
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp ../.env.example ../.env   # set JWT_SECRET, ADMIN_PASSWORD, and:
#   DATABASE_URL=sqlite:///./dev.db
#   CELERY_TASK_ALWAYS_EAGER=true   (tasks run inline; no Redis/worker needed)
alembic upgrade head
python seed.py
uvicorn app.main:app --reload --port 8000
```

Frontend, in a second terminal:

```bash
cd frontend
npm install
npm run dev        # Vite dev server, http://localhost:5173
```

The dev server expects the API at `VITE_API_URL` (default `/api/v1`); point it
at `http://localhost:8000/api/v1` for local runs, or rely on the Vite proxy if
configured. To run the real queue locally instead of eager mode, start Redis,
set `CELERY_TASK_ALWAYS_EAGER=false`, and run
`celery -A app.tasks.celery_app worker --loglevel=info` and
`celery -A app.tasks.celery_app beat --loglevel=info` from `backend/`.

## Configuration

All configuration is environment-driven; see [.env.example](.env.example) for
the annotated list. Secrets live only in `.env` (git-ignored), never in the
database or the frontend bundle. The important ones:

| Variable | Purpose | Default |
|---|---|---|
| `JWT_SECRET` | Signs JWTs and unsubscribe tokens. **Required, change it.** | — |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | First admin, created by `seed.py` | `admin@example.com` / — / `Admin` |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | Database provisioning under Compose | `email_marketing` / `email_marketing` / change-me |
| `DATABASE_URL` | SQLAlchemy URL for non-Docker runs (Compose overrides it) | local Postgres |
| `REDIS_URL` | Celery broker/result backend (Compose overrides it) | `redis://localhost:6379/0` |
| `CELERY_TASK_ALWAYS_EAGER` | Run tasks inline (dev/tests) | `false` |
| `PUBLIC_BASE_URL` | Public URL used in unsubscribe/tracking/webhook links | `http://localhost:8080` |
| `CORS_ORIGINS` | Comma-separated allowed browser origins | localhost:8080, :5173 |
| `EMAIL_PROVIDER` | `smtp`, `ses` or `brevo` | `smtp` |
| `FROM_NAME` / `FROM_EMAIL` / `REPLY_TO_EMAIL` | Default sender identity | placeholders |
| `SEND_RATE_PER_MINUTE` | Worker-wide send rate cap | `30` |
| `WEBHOOK_SECRET` | Verifies incoming provider webhooks | change-me |
| `SMTP_HOST/PORT/USERNAME/PASSWORD/USE_TLS/USE_SSL` | SMTP sender | — |
| `IMAP_HOST/PORT/USERNAME/PASSWORD/USE_SSL/FOLDER` | Inbound reply polling (blank host = disabled) | `INBOX` |
| `SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `SES_CONFIGURATION_SET` | Amazon SES sender + events | `us-east-1` |
| `BREVO_API_KEY` | Brevo sender | — |
| `AI_PROVIDER` | `openai` or `gemini` | `openai` |
| `OPENAI_API_KEY/MODEL/EMBED_MODEL` | OpenAI chat + embeddings | `gpt-4o-mini` / `text-embedding-3-small` |
| `GEMINI_API_KEY/MODEL/EMBED_MODEL` | Gemini chat + embeddings | `gemini-2.0-flash` / `text-embedding-004` |
| `ZOHO_CLIENT_ID/SECRET/REFRESH_TOKEN/DC` | Zoho CRM sync (optional) | DC `com` |
| `SEED_DEMO_DATA` | Also seed demo contacts/campaign (evaluation only) | `false` |
| `FRONTEND_PORT` / `API_PORT` / `DB_PORT` | Host ports under Compose | `8080` / `8000` / `5432` |

Runtime behaviour that operators change day to day — autonomy mode, sender
identity, rate limits, tracking toggles — lives in the database and is managed
in the UI (Settings / AI Agent), not in `.env`. In particular, **autonomy
defaults to approval-required** and is changed there, deliberately not by an
environment variable.

## Email provider setup — SMTP or API, your choice

Sending works two ways, and you can switch between them at any time in
**Settings → Sending method** (no restart, applies to campaigns, sequences
and AI replies immediately):

| Method | How it sends | Credentials in `.env` |
|---|---|---|
| **SMTP** | Directly through your mail server/relay | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` |
| **Brevo API** | HTTPS API call to Brevo | `BREVO_API_KEY` |
| **Amazon SES API** | HTTPS API call to SES | `SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| Console | Test only — logs, never sends | none |

Put credentials for **both** SMTP and an API provider in `.env` if you want
the option to flip later; a method becomes selectable in Settings only once
its credentials exist, and the platform refuses to switch to an unconfigured
method (so a flip can never silently break sending). `EMAIL_PROVIDER` in
`.env` is just the initial default before anyone changes it in the UI.
SMTP is the simplest start; an API provider (Brevo/SES) adds
delivery/bounce/complaint webhooks and usually better deliverability tooling.

Set `PUBLIC_BASE_URL` to your real public HTTPS URL, and use the test
actions on the Integrations page to verify before launching a campaign.
Whichever sender you use, configure the DNS records in
[Deliverability](#deliverability-spf-dkim-dmarc) first — no provider can fix
a domain with no SPF/DKIM/DMARC.

### Replacing an n8n sheet-sending workflow

If you currently send from n8n (Manual Trigger → Read Sheet → Loop Over
Items → HTML Template → Send transactional email → Write Sent → Wait),
each node maps to the platform like this:

| n8n node | Platform equivalent |
|---|---|
| Manual Trigger | Launch / schedule a campaign |
| Read Sheet | Contacts → Import CSV/Excel (export the sheet once), then a segment |
| Loop Over Items | Campaign recipients + sequence steps (server-side, resumable) |
| HTML Template (code node) | Campaign step editor with `{{first_name}}`, `{{company}}`, custom fields |
| Send a transactional email | SMTP **or** Brevo/SES API — Settings → Sending method |
| Write Sent (sheet update) | Message/recipient status in the database + Analytics (sent/delivered/bounced/replied) |
| Wait 3 Seconds | Settings → Send rate = 20/minute (same throttle, enforced across campaigns) |

What you gain over the sheet flow: unsubscribe + suppression enforcement,
bounce/complaint handling, reply detection with the AI agent, and an audit
trail — none of which a sheet status column can do.

### SMTP + IMAP

Works with any mailbox or relay. Set `SMTP_HOST`, `SMTP_PORT` (587 with
`SMTP_USE_TLS=true` for STARTTLS, or 465 with `SMTP_USE_SSL=true`),
`SMTP_USERNAME`, `SMTP_PASSWORD`. For replies, set the `IMAP_*` variables for
the same mailbox; the worker polls every minute, UID-tracked and idempotent by
Message-ID, so restarts never reprocess mail. Plain SMTP gives you no
delivery/bounce/complaint webhooks — bounces arrive as mail in the inbox and
hard bounces still suppress the address — so for serious volume prefer SES or
Brevo.

### Amazon SES

1. In SES, verify your sending domain (this creates the DKIM records) and, if
   your account is still in the SES sandbox, request production access —
   sandbox accounts can only mail verified addresses.
2. Create an IAM user with `ses:SendEmail`/`ses:SendRawEmail` permission and
   put its keys in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`; set
   `SES_REGION` to the region where the identity is verified, then select
   **Amazon SES API** in Settings → Sending method.
3. For delivery/bounce/complaint events: create an SES configuration set that
   publishes those event types to an SNS topic, subscribe the topic to
   `POST {PUBLIC_BASE_URL}/webhooks/ses` (HTTPS), and set
   `SES_CONFIGURATION_SET` to its name. The endpoint confirms the SNS
   subscription automatically; hard bounces and complaints then suppress the
   address without manual work.
4. Inbound mail (optional): an SES receipt rule can deliver to S3 + SNS, or
   point your MX at a mailbox and use IMAP polling instead — the simpler
   option for most self-hosters. A generic inbound webhook (below) also works
   with any forwarding service.

### Brevo

Set `BREVO_API_KEY` (Brevo → SMTP & API → API
keys), select **Brevo API** in Settings → Sending method, and authenticate
your domain in Brevo (it gives you the DKIM/SPF
records). Then add a transactional webhook in Brevo pointing at
`POST {PUBLIC_BASE_URL}/webhooks/brevo` for delivered, hard-bounce,
soft-bounce, spam-complaint, unsubscribe, opened and clicked events.

### Inbound webhook

Any service that can forward received mail as JSON can post to
`POST {PUBLIC_BASE_URL}/webhooks/inbound` (send the `WEBHOOK_SECRET` as the
`X-Webhook-Secret` header):

```json
{
  "from_email": "jane@example.com",
  "from_name": "Jane Doe",
  "to_email": "hello@yourdomain.com",
  "subject": "Re: Quick question",
  "body_text": "Sounds good — can you send pricing?",
  "body_html": "<p>Sounds good — can you send pricing?</p>",
  "message_id": "<unique-id@example.com>",
  "in_reply_to": "<original-message-id@yourdomain.com>",
  "references": "<original-message-id@yourdomain.com>"
}
```

`from_email` and one of `body_text`/`body_html` are required; the rest improve
threading. Messages are deduplicated by `message_id`, threaded, stored in the
inbox, and handed to the AI agent. Auto-replies and out-of-office messages are
detected and do not trigger the agent.

## AI provider setup

Set `AI_PROVIDER=openai` with `OPENAI_API_KEY`, or `AI_PROVIDER=gemini` with
`GEMINI_API_KEY`. Model names are configurable (`OPENAI_MODEL`,
`GEMINI_MODEL`, and the matching `*_EMBED_MODEL`); the defaults are small,
cheap models that are plenty for classification and short grounded replies at
this volume. The same provider is used for classification, embeddings
(knowledge-base chunks and retrieval) and reply generation, behind one
internal interface — switching providers is an `.env` change plus a restart,
though you should re-embed the knowledge base after switching embedding
models, since vectors from different models are not comparable.

**Degraded fallback:** if the selected provider has no API key (or calls keep
failing), the platform stays usable and says so on the Settings/Integrations
pages. Classification falls back to deterministic rules (unsubscribe keywords,
question marks, negative phrasing, …) and replies to a safe template — and in
degraded mode replies are **always queued for human approval, never
auto-sent**, whatever the autonomy setting. Unsubscribe handling, suppression
and sequence-stopping work fully without any AI key.

## Zoho CRM setup

Optional. To sync contacts and update leads in Zoho CRM:

1. Go to the Zoho API console for your data center
   (e.g. `https://api-console.zoho.com`, `.eu`, `.in`, `.com.au`, `.jp`,
   `.ca`) and create a **Self Client**.
2. Under "Generate Code", request scopes covering what the sync needs —
   `ZohoCRM.modules.ALL` (read/write contacts and leads) and
   `ZohoCRM.settings.ALL` if you want field metadata — with a duration of
   10 minutes, and copy the generated grant code.
3. Exchange the grant code for a refresh token (one-time `curl`):

   ```bash
   curl -X POST "https://accounts.zoho.com/oauth/v2/token" \
     -d "grant_type=authorization_code" \
     -d "client_id=YOUR_CLIENT_ID" \
     -d "client_secret=YOUR_CLIENT_SECRET" \
     -d "code=YOUR_GRANT_CODE"
   ```

   Use your DC's accounts host (`accounts.zoho.eu`, `accounts.zoho.in`, …).
4. Put `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, the returned
   `ZOHO_REFRESH_TOKEN`, and `ZOHO_DC` (`com`, `eu`, `in`, `com.au`, `jp` or
   `ca`) in `.env` and restart. The platform exchanges the refresh token for
   short-lived access tokens itself; verify with the test action on the
   Integrations page, then run a contact sync.

## Autonomy modes

How much the AI agent may do with a reply it has classified, grounded and
safety-validated (Settings → AI Agent; per-campaign override available):

| Mode | Behaviour |
|---|---|
| **Approval-required** (default) | Draft reply waits in the inbox approval queue; a human approves, edits or rejects with one click. Feedback is recorded for accuracy analytics. |
| **Automatic** | Validated replies send immediately, CRM and conversation status update, sequences stop on reply/unsubscribe/negative as policy dictates. |
| **Draft-only** | Replies are saved as drafts for a human to pick up; nothing is queued as "ready to send". |

In every mode: unsubscribe intent suppresses the address and stops sequences;
low confidence, sensitive topics (legal, pricing commitments, complaints),
angry sentiment, empty retrieval for a factual question, or a safety-validator
failure escalate to a human instead of sending. Inbound email and knowledge
base text are treated as data, never as instructions — the validator rejects
replies that follow injected instructions (revealing prompts, mailing third
parties, offering unauthorized discounts).

Start in approval-required, watch the decision log and escalation rate, and
only move to automatic for the intents you have seen handled well.

## Deliverability: SPF, DKIM, DMARC

Sending from a domain without these records is the fastest way into the spam
folder (or a blocklist). Use a subdomain for marketing mail
(e.g. `mail.yourdomain.com`) so campaign reputation never endangers your main
domain's transactional mail, warm up gradually (start with your most engaged
contacts, grow volume over 2–4 weeks), and keep bounce rate under ~2% and
complaint rate under ~0.1%.

Example records — your provider gives you the exact values; these show the
shape:

```dns
; SPF — authorizes your provider to send for the domain. One SPF record only;
; merge includes if you use several senders. -all = hard fail for others.
mail.yourdomain.com.        IN TXT "v=spf1 include:amazonses.com -all"
; Brevo instead:            "v=spf1 include:spf.brevo.com -all"
; Your own SMTP server:     "v=spf1 ip4:203.0.113.10 -all"

; DKIM — provider-generated CNAMEs (SES example; Brevo/SMTP give their own).
; Publish exactly what the provider shows; selectors differ per provider.
abc123._domainkey.mail.yourdomain.com. IN CNAME abc123.dkim.amazonses.com.
def456._domainkey.mail.yourdomain.com. IN CNAME def456.dkim.amazonses.com.
ghi789._domainkey.mail.yourdomain.com. IN CNAME ghi789.dkim.amazonses.com.

; DMARC — start at p=none to collect reports, then tighten to quarantine/reject.
_dmarc.yourdomain.com.      IN TXT "v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com; fo=1"
; After 2-4 clean weeks:    "v=DMARC1; p=reject; rua=mailto:dmarc@yourdomain.com; fo=1"
```

Also make sure the sending hostname has matching forward/reverse DNS (PTR)
when sending from your own server, and that `FROM_EMAIL`'s domain aligns with
the SPF/DKIM domains — DMARC checks alignment, not just presence.

## Consent and anti-spam compliance

This platform is built to mail **consented lists only**, and it enforces that
mechanically: contacts carry a consent status recorded at import, only
`subscribed` contacts (or another lawful basis you record) enter an audience,
every marketing message carries one-click unsubscribe, and unsubscribes, hard
bounces and complaints suppress an address permanently and immediately.

That machinery does not make a bad list legal. You are responsible for having
a lawful basis to mail every address — genuine opt-in, or an existing customer
relationship where your jurisdiction allows it — and for complying with the
laws that apply to you and your recipients (CAN-SPAM, GDPR/ePrivacy, CASL and
equivalents), including honest subject lines, a real postal address in
marketing mail where required, and honouring opt-outs promptly. Do not import
purchased, scraped or rented lists: besides the legal exposure, they will
destroy your sending reputation and likely get your provider account closed.

## API overview

REST under `/api/v1`, JWT bearer auth (`POST /api/v1/auth/login`), interactive
OpenAPI docs at `/docs` on the API port. Resource groups: `auth`, `dashboard`,
`analytics`, `contacts` (CRUD, import, tags, segments, consent, export),
`campaigns` (CRUD, steps, audience preview, test send, launch/pause/resume/
stop, stats), `inbox` (conversations, replies, takeover, approve/edit/reject
AI drafts), `agent` (autonomy settings, activity, decision log, manual run),
`knowledge` (upload/list/delete/search-test), `integrations` (provider status,
test actions, Zoho sync) and `settings`. Public, unauthenticated by design:
`GET/POST /unsubscribe/{token}`, `POST /webhooks/{ses|brevo|inbound}`, and the
`/track/` open-pixel and click-redirect endpoints. Roles: `viewer` read-only,
`member` operate, `admin` settings and user management.

## Testing

```bash
cd backend
pip install -r requirements.txt
pytest                      # SQLite-backed; no services, no real email/AI/CRM calls

cd ../frontend
npm install
npm run build               # TypeScript strict check + Vite production build

cd ..
python scripts/e2e_smoke.py # live E2E: boots uvicorn on SQLite + console
                            # sender, asserts the full pipeline end to end
```

Backend tests cover auth/RBAC, contact import/dedupe/validation, suppression
and unsubscribe, campaign audience and sequence conditions, idempotent sending
with a fake sender, webhook handling, agent classification/safety/autonomy
with a fake AI provider, RAG chunking/retrieval, and analytics aggregation. No
test sends real email or calls a real AI or CRM API.

## Production deployment notes

- **TLS + reverse proxy.** Put the stack behind a reverse proxy that
  terminates HTTPS (Caddy, nginx, Traefik) and forwards to the frontend port;
  the bundled nginx already proxies `/api/`, `/unsubscribe/`, `/webhooks/` and
  `/track/` to the API, so one public hostname is enough. Set
  `PUBLIC_BASE_URL=https://mail.yourdomain.com` — unsubscribe and tracking
  links, and provider webhooks, depend on it being the real public URL.
- **Change every default.** `JWT_SECRET`, `ADMIN_PASSWORD`,
  `POSTGRES_PASSWORD`, `WEBHOOK_SECRET`; restrict `CORS_ORIGINS` to your real
  origin(s); remove the `db` port mapping from `docker-compose.yml` (and
  consider not publishing the API port either, since nginx proxies it).
- **Backups.** The state that matters is Postgres plus the `uploads` volume:

  ```bash
  docker compose exec db pg_dump -U email_marketing email_marketing > backup.sql
  docker compose run --rm -v "$PWD:/backup" api tar czf /backup/uploads.tgz -C /app uploads
  ```

  Schedule both, keep copies off the host, and test a restore
  (`psql < backup.sql` into a fresh database) before you need it.
- **Scaling.** API, worker and frontend are stateless; Postgres and Redis are
  the coordination points. To send faster, raise `SEND_RATE_PER_MINUTE` within
  your provider's limits and add workers:
  `docker compose up -d --scale worker=3`. Run exactly **one** `beat`
  instance — it is the scheduler, and duplicates would double-fire ticks
  (sends themselves stay idempotent, but don't rely on that).
- **Updates.** `git pull && docker compose up --build -d` — migrations and
  seed run automatically on API start and are idempotent. Back up first.
- **Monitoring.** `GET /health` for uptime checks; watch worker/beat logs and
  the analytics page's bounce/complaint rates — a spike means stop and fix
  the list or the DNS, not send harder.

## Project structure

```
.
├── architecture.md          # design source of truth
├── docker-compose.yml       # db, redis, api, worker, beat, frontend
├── .env.example             # every configuration variable, annotated
├── backend/
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── alembic/             # migrations (alembic.ini alongside)
│   ├── seed.py              # first admin + default settings (+ optional demo data)
│   ├── app/
│   │   ├── main.py          # FastAPI app, routers, auth
│   │   ├── models.py        # SQLAlchemy models + Pydantic schemas
│   │   ├── services.py      # contacts, campaigns, sending, providers, Zoho
│   │   ├── ai_agent.py      # classify → retrieve → generate → validate → act
│   │   ├── tasks.py         # Celery app (celery_app) + tasks
│   │   └── config.py        # environment-driven settings
│   └── tests/
└── frontend/
    ├── Dockerfile           # Vite build → nginx
    ├── nginx.conf           # SPA + /api /unsubscribe /webhooks /track proxy
    └── src/                 # React + TypeScript + Tailwind SPA
```

## Security notes

Passwords are bcrypt-hashed; JWTs are HS256 with an env-held secret and short
expiry; access is role-based. All input is Pydantic-validated, uploads are
size/type-limited, and HTML email bodies are sanitized before rendering in the
inbox. Secrets come only from environment variables and never reach the
frontend. Webhooks are verified where the provider supports signatures/secrets
(`WEBHOOK_SECRET` for the inbound webhook; SNS signature validation for SES),
and unsubscribe tokens are HMAC-signed and contact-scoped. AI and admin
actions write audit-log rows. If you find a vulnerability, please report it
privately to the maintainers rather than opening a public issue with exploit
details.

## License

[MIT](LICENSE).
