"""Live E2E smoke test: boots uvicorn on SQLite with the console sender and
asserts the full pipeline (login -> import -> segment -> campaign -> webhooks
-> AI agent decisions -> approve -> analytics). No real email/AI/CRM calls.

Usage (from repo root, backend deps installed):
    python scripts/e2e_smoke.py
"""
import io, os, subprocess, sys, time, signal
import httpx

BASE = "http://127.0.0.1:18099"
DB = "/tmp/e2e.db"
for f in (DB,):
    if os.path.exists(f): os.remove(f)
env = {**os.environ,
    "DATABASE_URL": f"sqlite:///{DB}", "EMAIL_PROVIDER": "console",
    "ADMIN_EMAIL": "admin@example.com", "ADMIN_PASSWORD": "e2e-admin-pass-123",
    "ADMIN_NAME": "E2E Admin", "JWT_SECRET": "e2e-secret-key-at-least-32-characters-long",
    "CELERY_TASK_ALWAYS_EAGER": "true", "PUBLIC_BASE_URL": BASE,
    "AI_PROVIDER": "none", "SEED_DEMO_DATA": "false"}
proc = subprocess.Popen(
    [sys.executable, "-m", "uvicorn", "app.main:app", "--port", "18099"],
    cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"),
    env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

passed, failed = [], []
def check(name, cond, extra=""):
    (passed if cond else failed).append(name)
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {extra if not cond else ''}")

try:
    c = httpx.Client(base_url=BASE, timeout=30, trust_env=False)
    for _ in range(60):
        try:
            if c.get("/health").status_code == 200: break
        except Exception: pass
        time.sleep(0.5)
    check("health", c.get("/health").json().get("status") == "ok")
    check("openapi docs", c.get("/docs").status_code == 200)

    r = c.post("/api/v1/auth/login", json={"email": "admin@example.com", "password": "e2e-admin-pass-123"})
    check("login", r.status_code == 200, r.text[:300])
    tok = r.json()["access_token"]; H = {"Authorization": f"Bearer {tok}"}
    check("me admin", c.get("/api/v1/auth/me", headers=H).json().get("role") == "admin")
    check("bad login rejected", c.post("/api/v1/auth/login", json={"email": "admin@example.com", "password": "wrong"}).status_code in (400, 401, 403))

    # Knowledge base first (agent grounding)
    r = c.post("/api/v1/knowledge/faq", headers=H, json={"title": "Onboarding FAQ",
        "content": "Onboarding takes 2 days from signup. Support hours are 9am to 6pm IST, Monday to Friday. A dedicated success manager is included on every plan."})
    check("kb faq created", r.status_code in (200, 201), r.text[:300])
    r = c.post("/api/v1/knowledge/search", headers=H, json={"query": "how long does onboarding take", "top_k": 3})
    check("kb search retrieves chunk", len(r.json().get("results", [])) > 0, r.text[:300])

    # Import: duplicates, invalid, unsubscribed, tags
    csv_data = ("email,name,company,tags,consent_status\n"
        "alice@acme.com,Alice A,Acme,vip,subscribed\n"
        "bob@betacorp.com,Bob B,Beta Corp,vip,subscribed\n"
        "carol@core.io,Carol C,Core,newsletter,unsubscribed\n"
        "alice@acme.com,Alice Updated,Acme,vip,subscribed\n"
        "not-an-email,Bad Row,Nowhere,vip,subscribed\n"
        "eve@elm.com,Eve E,Elm,vip,subscribed\n"
        "dave@delta.com,Dave D,Delta,newsletter,subscribed\n"
        "priya@yahoo.in,Priya P,Personal,vip,subscribed\n"
        "rahul@outlook.com,Rahul R,Personal,vip,subscribed\n"
        "test@example.com,Test T,Fake,vip,subscribed\n"
        "someone@mailinator.com,Disposable D,Fake,vip,subscribed\n")
    r = c.post("/api/v1/contacts/import", headers=H,
               files={"file": ("contacts.csv", io.BytesIO(csv_data.encode()), "text/csv")})
    rep = r.json(); print("import report:", rep)
    check("import added>=4", rep.get("added", 0) >= 4, str(rep))
    check("import invalid>=1", rep.get("invalid", 0) >= 1, str(rep))
    check("import duplicate handled (updated/skipped>=1)", rep.get("updated", 0) + rep.get("skipped", 0) >= 1, str(rep))
    check("import filters personal domains", rep.get("filtered_personal") == 2, str(rep))
    check("import filters pseudo/disposable", rep.get("filtered_pseudo") == 2, str(rep))

    contacts = {x["email"]: x for x in c.get("/api/v1/contacts?page_size=100", headers=H).json()["items"]}
    check("contacts listed", {"alice@acme.com", "bob@betacorp.com", "carol@core.io"} <= set(contacts), str(list(contacts)))

    # Unsubscribe Eve -> must be excluded from audience
    r = c.post(f"/api/v1/contacts/{contacts['eve@elm.com']['id']}/unsubscribe", headers=H)
    check("unsubscribe eve", r.status_code == 200, r.text[:200])

    # Segment vip
    r = c.post("/api/v1/segments", headers=H, json={"name": "VIP", "rules": {"tags": ["vip"], "consent_status": "subscribed"}})
    check("segment created", r.status_code in (200, 201), r.text[:300])
    seg_id = r.json()["id"]
    r = c.post(f"/api/v1/segments/{seg_id}/preview", headers=H)
    check("segment preview = alice+bob only", r.json().get("count") == 2, r.text[:300])

    # Campaign 2 steps
    r = c.post("/api/v1/campaigns", headers=H, json={
        "name": "E2E Launch", "from_name": "Team", "from_email": "hello@example.com",
        "segment_id": seg_id,
        "steps": [
            {"delay_hours": 0, "subject": "Hi {{first_name}}", "body_html": "<p>Hello {{first_name}} at {{company}}</p>", "body_text": "Hello {{first_name}} at {{company}}", "condition": "always"},
            {"delay_hours": 48, "subject": "Following up {{first_name}}", "body_html": "<p>Just checking in</p>", "body_text": "Just checking in", "condition": "no_reply"},
        ]})
    check("campaign created", r.status_code in (200, 201), r.text[:400])
    camp_id = r.json()["id"]
    r = c.get(f"/api/v1/campaigns/{camp_id}/audience-preview", headers=H)
    check("audience preview excludes unsubscribed/suppressed (=2)", r.json().get("count") == 2, r.text[:300])
    r = c.post(f"/api/v1/campaigns/{camp_id}/test-send", headers=H, json={"email": "test@example.com"})
    check("test send via console", r.status_code == 200 and r.json().get("status") in ("sent", "queued", "ok"), r.text[:300])

    r = c.post(f"/api/v1/campaigns/{camp_id}/launch", headers=H)
    check("campaign launch", r.status_code == 200, r.text[:300])
    stats1 = c.get(f"/api/v1/campaigns/{camp_id}/stats", headers=H).json(); print("stats after launch:", stats1)
    check("step1 sent to exactly 2", stats1.get("sent") == 2, str(stats1))
    # Idempotency: launch again / tick again must not duplicate
    c.post(f"/api/v1/campaigns/{camp_id}/launch", headers=H)
    stats2 = c.get(f"/api/v1/campaigns/{camp_id}/stats", headers=H).json()
    check("idempotent re-launch, no duplicates", stats2.get("sent") == 2, str(stats2))

    # Webhooks: delivered for alice, hard bounce for bob
    r = c.post("/webhooks/generic", json={"type": "delivered", "email": "alice@acme.com"})
    check("delivery webhook ok", r.status_code == 200, r.text[:200])
    r = c.post("/webhooks/generic", json={"type": "bounce", "email": "bob@betacorp.com", "bounce_type": "hard", "reason": "mailbox not found"})
    check("bounce webhook ok", r.status_code == 200, r.text[:200])
    contacts = {x["email"]: x for x in c.get("/api/v1/contacts?page_size=100", headers=H).json()["items"]}
    check("hard bounce suppresses bob", contacts["bob@betacorp.com"].get("suppressed") is True, str(contacts["bob@betacorp.com"]))

    # Inbound Interested/Question from alice -> agent decision + approval item
    r = c.post("/webhooks/inbound", json={"from_email": "alice@acme.com", "from_name": "Alice A",
        "to_email": "hello@example.com", "subject": "Re: Hi Alice",
        "body_text": "Hi, I am interested in this. How long does onboarding take?"})
    print("inbound interested:", r.status_code, r.text[:400])
    check("inbound interested accepted", r.status_code == 200, r.text[:300])
    dec = (r.json().get("decision") or {})
    check("agent classified interested/question", dec.get("intent") in ("interested", "question"), str(dec))
    check("agent did NOT auto-send in approval/fallback mode", dec.get("action") in ("queued_approval", "draft", "escalated"), str(dec))
    conv_id = r.json().get("conversation_id")

    # Approve the AI draft in inbox
    conv = c.get(f"/api/v1/inbox/conversations/{conv_id}", headers=H).json()
    drafts = [m for m in conv.get("messages", []) if m.get("status") in ("pending_approval", "draft")]
    check("inbox has AI draft pending approval", len(drafts) >= 1, str([(m.get('direction'), m.get('status')) for m in conv.get('messages', [])]))
    if drafts:
        r = c.post(f"/api/v1/inbox/messages/{drafts[0]['id']}/approve", headers=H, json={})
        check("approve draft sends", r.status_code == 200 and r.json().get("status") in ("sent", "delivered", "queued"), r.text[:300])

    # Inbound Unsubscribe from alice -> suppress + stop
    r = c.post("/webhooks/inbound", json={"from_email": "alice@acme.com",
        "to_email": "hello@example.com", "subject": "Re: Hi Alice",
        "body_text": "Please unsubscribe me from all emails."})
    dec = (r.json().get("decision") or {}); print("inbound unsubscribe decision:", dec)
    check("unsubscribe classified", dec.get("intent") == "unsubscribe", str(dec))
    contacts = {x["email"]: x for x in c.get("/api/v1/contacts?page_size=100", headers=H).json()["items"]}
    a = contacts["alice@acme.com"]
    check("alice suppressed/unsubscribed after reply", a.get("suppressed") is True or a.get("consent_status") == "unsubscribed", str(a))

    # Analytics + dashboard reflect everything
    an = c.get("/api/v1/analytics?days=30", headers=H).json(); print("analytics totals:", an.get("totals"), "ai:", an.get("ai"))
    t = an.get("totals", {})
    check("analytics sent>=2", t.get("sent", 0) >= 2, str(t))
    check("analytics replies>=2", t.get("replies", 0) >= 2, str(t))
    check("analytics unsubscribes>=1", t.get("unsubscribes", 0) >= 1, str(t))
    check("analytics ai decisions>=2", an.get("ai", {}).get("decisions", 0) >= 2, str(an.get("ai")))
    dash = c.get("/api/v1/dashboard", headers=H).json()
    check("dashboard contacts>=5", dash.get("total_contacts", 0) >= 5, str(dash)[:300])

    # Integrations graceful not-configured
    items = {i["key"]: i for i in c.get("/api/v1/integrations", headers=H).json()["items"]}
    print("integrations:", {k: v.get("status") for k, v in items.items()})
    for key in ("smtp", "imap", "ses", "brevo", "openai", "gemini", "zoho"):
        check(f"integration {key} present", key in items)
    check("zoho not-configured graceful", items.get("zoho", {}).get("configured") is False)
    r = c.post("/api/v1/integrations/zoho/sync", headers=H)
    check("zoho sync graceful when unconfigured", r.status_code == 200 and r.json().get("ok") is False, r.text[:200])
    r = c.post("/api/v1/integrations/openai/test", headers=H)
    check("openai test graceful when unconfigured", r.status_code == 200 and r.json().get("ok") is False, r.text[:200])
    agent = c.get("/api/v1/agent/settings", headers=H).json(); print("agent settings:", agent)
    check("autonomy default approval", agent.get("autonomy_mode") == "approval", str(agent))
    # SMTP vs API sending-method switch: unconfigured API refused, console ok.
    r = c.put("/api/v1/settings", headers=H, json={"email_provider": "brevo"})
    check("switch to unconfigured Brevo API refused", r.status_code == 422, r.text)
    r = c.put("/api/v1/settings", headers=H, json={"email_provider": "console"})
    check("sending method selectable in settings",
          r.status_code == 200 and r.json().get("email_provider") == "console", r.text)
    provs = {p["key"]: p for p in r.json().get("email_providers", [])}
    check("smtp + api transports listed",
          provs.get("smtp", {}).get("transport") == "smtp"
          and provs.get("brevo", {}).get("transport") == "api"
          and provs.get("ses", {}).get("transport") == "api", str(provs))
finally:
    proc.send_signal(signal.SIGTERM)
    try: out, _ = proc.communicate(timeout=10)
    except Exception: proc.kill(); out, _ = proc.communicate()
    if failed: print("\n--- server log tail ---\n", "\n".join(out.splitlines()[-30:]))

print(f"\nE2E: {len(passed)} passed, {len(failed)} failed {failed}")
sys.exit(1 if failed else 0)
