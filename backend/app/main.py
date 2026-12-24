"""FastAPI app: routers, auth/RBAC, request validation.

API contract: base /api/v1, JWT Bearer, JSON, errors as {detail}.
Roles: admin > member > viewer (viewer read-only).
"""
from __future__ import annotations

import html as html_lib
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import bcrypt
import jwt
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import ai_agent, services
from .config import get_settings
from .models import (
    AgentSettingsIn,
    AIDecision,
    ApproveIn,
    AuditLog,
    Base,
    Campaign,
    CampaignIn,
    CampaignPatch,
    CampaignStep,
    Contact,
    ContactIn,
    ContactPatch,
    Conversation,
    Event,
    FAQIn,
    InboundIn,
    KnowledgeDoc,
    KnowledgeSearchIn,
    LoginIn,
    Message,
    ReplyIn,
    Segment,
    SegmentIn,
    SegmentPatch,
    SessionLocal,
    SettingsIn,
    Suppression,
    TestSendIn,
    UnsubscribeIn,
    User,
    UserCreate,
    UserPatch,
    engine,
    get_db,
    to_naive_utc,
    utcnow,
)

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO)

ROLE_RANK = {"viewer": 1, "member": 2, "admin": 3}
# 1x1 transparent GIF
PIXEL_GIF = bytes.fromhex(
    "47494638396101000100800000000000ffffff21f90401000000002c00000000"
    "010001000002024401003b"
)


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------

def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode()[:72], bcrypt.gensalt()).decode()


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode()[:72], password_hash.encode())
    except Exception:
        return False


def create_token(user: User) -> str:
    cfg = get_settings()
    payload = {
        "sub": str(user.id),
        "email": user.email,
        "role": user.role,
        "exp": datetime.now(timezone.utc) + timedelta(minutes=cfg.jwt_expire_minutes),
    }
    return jwt.encode(payload, cfg.jwt_secret, algorithm="HS256")


def get_current_user(request: Request, db: Session = Depends(get_db)) -> User:
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401, "Missing bearer token")
    token = auth[7:].strip()
    try:
        payload = jwt.decode(token, get_settings().jwt_secret, algorithms=["HS256"])
    except Exception:
        raise HTTPException(401, "Invalid or expired token")
    user = db.get(User, int(payload.get("sub", 0)))
    if user is None:
        raise HTTPException(401, "User not found")
    return user


def require_role(minimum: str):
    def dependency(user: User = Depends(get_current_user)) -> User:
        if ROLE_RANK.get(user.role, 0) < ROLE_RANK[minimum]:
            raise HTTPException(403, f"Requires {minimum} role")
        return user

    return dependency


require_member = require_role("member")
require_admin = require_role("admin")


def bootstrap() -> None:
    """Dev convenience: on SQLite create tables; always ensure default
    settings + first admin (from env) when the DB is reachable. Production
    schema comes from Alembic migrations; this only seeds rows."""
    cfg = get_settings()
    try:
        if cfg.database_url.startswith("sqlite"):
            Base.metadata.create_all(bind=engine)
        db = SessionLocal()
        try:
            services.ensure_default_settings(db)
            if db.scalar(select(func.count(User.id))) == 0:
                if cfg.admin_password == "change-me-admin-password":
                    logger.warning(
                        "Creating admin %s with the placeholder password. "
                        "Set ADMIN_EMAIL/ADMIN_PASSWORD and change it.",
                        cfg.admin_email,
                    )
                db.add(User(email=services.normalize_email(cfg.admin_email),
                            name=cfg.admin_name,
                            password_hash=hash_password(cfg.admin_password),
                            role="admin"))
                db.commit()
        finally:
            db.close()
    except Exception as exc:
        logger.warning("Bootstrap skipped (DB not ready?): %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    bootstrap()
    yield


app = FastAPI(title="Autonomous AI Email Marketing Platform", lifespan=lifespan)
# CORS: allow all in dev; restrict via CORS_ORIGINS in production.
_origins = [o.strip() for o in get_settings().cors_origins.split(",") if o.strip()] or ["*"]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Also bootstrap at import so the app is usable even when the ASGI lifespan
# is not driven (e.g. bare TestClient). Idempotent; failures are logged.
bootstrap()


# ---------------------------------------------------------------------------
# Serializers
# ---------------------------------------------------------------------------

def iso(dt: Optional[datetime]) -> Optional[str]:
    return dt.isoformat() if dt else None


def user_out(user: User) -> dict:
    return {"id": user.id, "email": user.email, "name": user.name, "role": user.role,
            "created_at": iso(user.created_at)}


def contact_out(db: Session, contact: Contact) -> dict:
    return {
        "id": contact.id, "email": contact.email, "name": contact.name,
        "company": contact.company, "phone": contact.phone,
        "tags": contact.tags or [], "custom_fields": contact.custom_fields or {},
        "consent_status": contact.consent_status, "source": contact.source,
        "converted": bool(contact.converted), "zoho_id": contact.zoho_id,
        "last_engaged_at": iso(contact.last_engaged_at),
        "created_at": iso(contact.created_at),
        "suppressed": services.is_suppressed(db, contact.email),
    }


def segment_out(segment: Segment) -> dict:
    return {"id": segment.id, "name": segment.name, "rules": segment.rules or {},
            "created_at": iso(segment.created_at)}


def step_out(step: CampaignStep) -> dict:
    return {"id": step.id, "position": step.position, "delay_hours": step.delay_hours,
            "subject": step.subject, "body_html": step.body_html,
            "body_text": step.body_text, "condition": step.condition}


def campaign_out(db: Session, campaign: Campaign, include_steps: bool = False) -> dict:
    data = {
        "id": campaign.id, "name": campaign.name, "status": campaign.status,
        "from_name": campaign.from_name, "from_email": campaign.from_email,
        "segment_id": campaign.segment_id, "tag_filter": campaign.tag_filter,
        "scheduled_at": iso(campaign.scheduled_at),
        "autonomy_mode": campaign.autonomy_mode,
        "created_at": iso(campaign.created_at),
        "stats": services.campaign_stats(db, campaign.id),
    }
    if include_steps:
        data["steps"] = [step_out(s) for s in campaign.steps]
    return data


def message_out(message: Message) -> dict:
    return {
        "id": message.id, "conversation_id": message.conversation_id,
        "contact_id": message.contact_id, "direction": message.direction,
        "from_email": message.from_email, "to_email": message.to_email,
        "subject": message.subject, "body_html": message.body_html,
        "body_text": message.body_text, "status": message.status,
        "intent": message.intent, "error": message.error,
        "provider_message_id": message.provider_message_id,
        "campaign_id": message.campaign_id,
        "created_at": iso(message.created_at),
    }


def decision_out(db: Session, decision: AIDecision) -> dict:
    contact_email = None
    if decision.message_id:
        message = db.get(Message, decision.message_id)
        if message is not None:
            contact_email = message.from_email
    return {
        "id": decision.id, "message_id": decision.message_id,
        "contact_email": contact_email,
        "intent": decision.intent, "confidence": decision.confidence,
        "retrieved_chunk_ids": decision.retrieved_chunk_ids or [],
        "draft_reply": decision.draft_reply, "action": decision.action,
        "model": decision.model, "rationale": decision.rationale,
        "human_feedback": decision.human_feedback,
        "created_at": iso(decision.created_at),
    }


def paginate(items: list, total: int, page: int, page_size: int) -> dict:
    return {"items": items, "total": total, "page": page, "page_size": page_size}


# ---------------------------------------------------------------------------
# Health + auth
# ---------------------------------------------------------------------------

@app.get("/health")
@app.get("/api/v1/health")
def health():
    return {"status": "ok"}


@app.post("/api/v1/auth/login")
def login(body: LoginIn, db: Session = Depends(get_db)):
    user = db.scalar(
        select(User).where(User.email == services.normalize_email(body.email)))
    if user is None or not verify_password(body.password, user.password_hash):
        raise HTTPException(401, "Invalid email or password")
    return {"access_token": create_token(user), "token_type": "bearer",
            "user": user_out(user)}


@app.get("/api/v1/auth/me")
def me(user: User = Depends(get_current_user)):
    return user_out(user)


@app.get("/api/v1/auth/users")
def list_users(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    return {"items": [user_out(u) for u in db.scalars(select(User).order_by(User.id)).all()]}


@app.post("/api/v1/auth/users", status_code=201)
def create_user(body: UserCreate, db: Session = Depends(get_db),
                actor: User = Depends(require_admin)):
    email = services.normalize_email(body.email)
    if not services.valid_email(email):
        raise HTTPException(422, "Invalid email")
    if body.role not in ROLE_RANK:
        raise HTTPException(422, "Role must be admin, member or viewer")
    if db.scalar(select(User).where(User.email == email)):
        raise HTTPException(409, "User already exists")
    user = User(email=email, name=body.name,
                password_hash=hash_password(body.password), role=body.role)
    db.add(user)
    services.audit(db, actor.email, "user_create", f"user:{email}", {"role": body.role})
    db.commit()
    db.refresh(user)
    return user_out(user)


@app.patch("/api/v1/auth/users/{user_id}")
def patch_user(user_id: int, body: UserPatch, db: Session = Depends(get_db),
               actor: User = Depends(require_admin)):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(404, "User not found")
    if body.name is not None:
        user.name = body.name
    if body.role is not None:
        if body.role not in ROLE_RANK:
            raise HTTPException(422, "Role must be admin, member or viewer")
        user.role = body.role
    if body.password:
        user.password_hash = hash_password(body.password)
    services.audit(db, actor.email, "user_update", f"user:{user.email}", {})
    db.commit()
    db.refresh(user)
    return user_out(user)


@app.delete("/api/v1/auth/users/{user_id}")
def delete_user(user_id: int, db: Session = Depends(get_db),
                actor: User = Depends(require_admin)):
    if actor.id == user_id:
        raise HTTPException(400, "You cannot delete yourself")
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(404, "User not found")
    services.audit(db, actor.email, "user_delete", f"user:{user.email}", {})
    db.delete(user)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------

@app.get("/api/v1/dashboard")
def dashboard(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    data = services.analytics(db, days=14)
    totals = data["totals"]
    recent = db.scalars(
        select(AuditLog).order_by(AuditLog.id.desc()).limit(20)).all()
    return {
        "total_contacts": db.scalar(select(func.count(Contact.id))) or 0,
        "active_campaigns": db.scalar(
            select(func.count(Campaign.id)).where(
                Campaign.status.in_(["sending", "scheduled", "paused"]))) or 0,
        "emails_sent": totals["sent"],
        "delivered": totals["delivered"],
        "bounced": totals["bounced"],
        "failed": totals["failed"],
        "replies": totals["replies"],
        "positive_replies": totals["positive_replies"],
        "conversions": totals["conversions"],
        "unsubscribes": totals["unsubscribes"],
        "ai": {
            "decisions": data["ai"]["decisions"],
            "auto_sent": data["ai"]["auto_sent"],
            "pending_approval": db.scalar(
                select(func.count(Message.id)).where(
                    Message.status == "pending_approval")) or 0,
            "escalated": data["ai"]["escalated"],
            "escalation_rate": data["ai"]["escalation_rate"],
        },
        "recent_activity": [
            {"id": a.id, "actor": a.actor, "action": a.action, "entity": a.entity,
             "detail": a.detail or {}, "created_at": iso(a.created_at)}
            for a in recent
        ],
        "series": [
            {"date": s["date"], "sent": s["sent"], "delivered": s["delivered"],
             "replies": s["replies"]}
            for s in data["series"]
        ],
    }


# ---------------------------------------------------------------------------
# Contacts
# ---------------------------------------------------------------------------

@app.get("/api/v1/contacts")
def list_contacts(search: str = "", tag: str = "", consent_status: str = "",
                  page: int = 1, page_size: int = 50,
                  db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    contacts = db.scalars(select(Contact).order_by(Contact.id.desc())).all()
    if search:
        q = search.lower()
        contacts = [c for c in contacts
                    if q in f"{c.email} {c.name} {c.company}".lower()]
    if tag:
        contacts = [c for c in contacts
                    if tag.lower() in {str(t).lower() for t in (c.tags or [])}]
    if consent_status:
        contacts = [c for c in contacts if c.consent_status == consent_status]
    total = len(contacts)
    start = (page - 1) * page_size
    page_items = contacts[start:start + page_size]
    return paginate([contact_out(db, c) for c in page_items], total, page, page_size)


@app.post("/api/v1/contacts", status_code=201)
def create_contact(body: ContactIn, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    email = services.normalize_email(body.email)
    if not services.valid_email(email):
        raise HTTPException(422, "Invalid email")
    if body.consent_status not in services.CONSENT_STATUSES:
        raise HTTPException(422, "Invalid consent_status")
    if db.scalar(select(Contact).where(Contact.email == email)):
        raise HTTPException(409, "Contact with this email already exists")
    contact = Contact(email=email, name=body.name, company=body.company,
                      phone=body.phone, tags=body.tags,
                      custom_fields=body.custom_fields,
                      consent_status=body.consent_status, source=body.source)
    db.add(contact)
    services.audit(db, actor.email, "contact_create", f"contact:{email}", {})
    db.commit()
    db.refresh(contact)
    return contact_out(db, contact)


@app.get("/api/v1/contacts/export")
def export_contacts(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return PlainTextResponse(
        services.export_contacts_csv(db), media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=contacts.csv"})


@app.get("/api/v1/contacts/tags")
def contact_tags(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    counts: dict[str, int] = {}
    for contact in db.scalars(select(Contact)).all():
        for tag in contact.tags or []:
            counts[str(tag)] = counts.get(str(tag), 0) + 1
    return {"tags": [{"tag": t, "count": c} for t, c in sorted(counts.items())]}


@app.post("/api/v1/contacts/import")
async def import_contacts(file: UploadFile = File(...),
                          filter_personal: bool = Form(True),
                          filter_pseudo: bool = Form(True),
                          db: Session = Depends(get_db),
                          actor: User = Depends(require_member)):
    content = await file.read()
    max_bytes = get_settings().max_upload_mb * 1024 * 1024
    if len(content) > max_bytes:
        raise HTTPException(413, f"File exceeds {get_settings().max_upload_mb} MB limit")
    try:
        report = services.import_contacts(
            db, file.filename or "contacts.csv", content,
            filter_personal=filter_personal, filter_pseudo=filter_pseudo)
    except Exception as exc:
        raise HTTPException(422, f"Could not import file: {exc}")
    services.audit(db, actor.email, "contacts_import", "contacts",
                   {k: v for k, v in report.items()
                    if k not in {"errors", "filtered_rows"}})
    db.commit()
    return report


def _get_contact(db: Session, contact_id: int) -> Contact:
    contact = db.get(Contact, contact_id)
    if contact is None:
        raise HTTPException(404, "Contact not found")
    return contact


@app.get("/api/v1/contacts/{contact_id}")
def get_contact(contact_id: int, db: Session = Depends(get_db),
                _: User = Depends(get_current_user)):
    return contact_out(db, _get_contact(db, contact_id))


@app.patch("/api/v1/contacts/{contact_id}")
def patch_contact(contact_id: int, body: ContactPatch, db: Session = Depends(get_db),
                  actor: User = Depends(require_member)):
    contact = _get_contact(db, contact_id)
    data = body.model_dump(exclude_unset=True)
    if "email" in data and data["email"]:
        email = services.normalize_email(data["email"])
        if not services.valid_email(email):
            raise HTTPException(422, "Invalid email")
        clash = db.scalar(select(Contact).where(Contact.email == email))
        if clash is not None and clash.id != contact.id:
            raise HTTPException(409, "Contact with this email already exists")
        data["email"] = email
    if data.get("consent_status") and data["consent_status"] not in services.CONSENT_STATUSES:
        raise HTTPException(422, "Invalid consent_status")
    for key, value in data.items():
        setattr(contact, key, value)
    services.audit(db, actor.email, "contact_update", f"contact:{contact.email}", {})
    db.commit()
    db.refresh(contact)
    return contact_out(db, contact)


@app.delete("/api/v1/contacts/{contact_id}")
def delete_contact(contact_id: int, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    contact = _get_contact(db, contact_id)
    services.audit(db, actor.email, "contact_delete", f"contact:{contact.email}", {})
    db.delete(contact)
    db.commit()
    return {"ok": True}


@app.post("/api/v1/contacts/{contact_id}/unsubscribe")
def unsubscribe_contact(contact_id: int, db: Session = Depends(get_db),
                        actor: User = Depends(require_member)):
    contact = _get_contact(db, contact_id)
    services.perform_unsubscribe(db, contact.email, actor=actor.email)
    db.refresh(contact)
    return contact_out(db, contact)


@app.post("/api/v1/contacts/{contact_id}/resubscribe")
def resubscribe_contact(contact_id: int, db: Session = Depends(get_db),
                        actor: User = Depends(require_member)):
    contact = _get_contact(db, contact_id)
    contact.consent_status = "subscribed"
    suppression = db.scalar(
        select(Suppression).where(Suppression.email == contact.email))
    if suppression is not None:
        db.delete(suppression)
    services.audit(db, actor.email, "contact_resubscribe", f"contact:{contact.email}", {})
    db.commit()
    db.refresh(contact)
    return contact_out(db, contact)


@app.post("/api/v1/contacts/{contact_id}/convert")
def convert_contact(contact_id: int, db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    contact = _get_contact(db, contact_id)
    contact.converted = True
    services.audit(db, actor.email, "contact_convert", f"contact:{contact.email}", {})
    db.commit()
    db.refresh(contact)
    return contact_out(db, contact)


# ---------------------------------------------------------------------------
# Segments
# ---------------------------------------------------------------------------

@app.get("/api/v1/segments")
def list_segments(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return {"items": [segment_out(s) for s in
                      db.scalars(select(Segment).order_by(Segment.id.desc())).all()]}


@app.post("/api/v1/segments", status_code=201)
def create_segment(body: SegmentIn, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    segment = Segment(name=body.name, rules=body.rules)
    db.add(segment)
    services.audit(db, actor.email, "segment_create", f"segment:{body.name}", {})
    db.commit()
    db.refresh(segment)
    return segment_out(segment)


@app.get("/api/v1/segments/{segment_id}")
def get_segment(segment_id: int, db: Session = Depends(get_db),
                _: User = Depends(get_current_user)):
    segment = db.get(Segment, segment_id)
    if segment is None:
        raise HTTPException(404, "Segment not found")
    return segment_out(segment)


@app.patch("/api/v1/segments/{segment_id}")
def patch_segment(segment_id: int, body: SegmentPatch, db: Session = Depends(get_db),
                  actor: User = Depends(require_member)):
    segment = db.get(Segment, segment_id)
    if segment is None:
        raise HTTPException(404, "Segment not found")
    if body.name is not None:
        segment.name = body.name
    if body.rules is not None:
        segment.rules = body.rules
    db.commit()
    db.refresh(segment)
    return segment_out(segment)


@app.delete("/api/v1/segments/{segment_id}")
def delete_segment(segment_id: int, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    segment = db.get(Segment, segment_id)
    if segment is None:
        raise HTTPException(404, "Segment not found")
    db.delete(segment)
    db.commit()
    return {"ok": True}


@app.post("/api/v1/segments/{segment_id}/preview")
def preview_segment(segment_id: int, db: Session = Depends(get_db),
                    _: User = Depends(get_current_user)):
    segment = db.get(Segment, segment_id)
    if segment is None:
        raise HTTPException(404, "Segment not found")
    audience, excluded = services.resolve_audience(db, dict(segment.rules or {}))
    return {"count": len(audience),
            "sample": [contact_out(db, c) for c in audience[:10]],
            "excluded": excluded}


# ---------------------------------------------------------------------------
# Campaigns
# ---------------------------------------------------------------------------

def _normalize_tag_filter(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, list):
        return ",".join(str(v).strip() for v in value if str(v).strip()) or None
    return str(value) or None


def _validate_steps(steps) -> None:
    for step in steps or []:
        if step.condition not in services.STEP_CONDITIONS:
            raise HTTPException(422, f"Invalid step condition: {step.condition}")


def _set_steps(db: Session, campaign: Campaign, steps) -> None:
    for old in list(campaign.steps):
        db.delete(old)
    db.flush()
    for i, step in enumerate(steps):
        db.add(CampaignStep(
            campaign_id=campaign.id, position=i, delay_hours=step.delay_hours,
            subject=step.subject, body_html=step.body_html,
            body_text=step.body_text, condition=step.condition))


@app.get("/api/v1/campaigns")
def list_campaigns(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return {"items": [campaign_out(db, c) for c in
                      db.scalars(select(Campaign).order_by(Campaign.id.desc())).all()]}


@app.post("/api/v1/campaigns", status_code=201)
def create_campaign(body: CampaignIn, db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    if body.autonomy_mode and body.autonomy_mode not in services.AUTONOMY_MODES:
        raise HTTPException(422, "Invalid autonomy_mode")
    _validate_steps(body.steps)
    campaign = Campaign(
        name=body.name, from_name=body.from_name, from_email=body.from_email,
        segment_id=body.segment_id, tag_filter=_normalize_tag_filter(body.tag_filter),
        scheduled_at=to_naive_utc(body.scheduled_at),
        autonomy_mode=body.autonomy_mode, status="draft")
    db.add(campaign)
    db.flush()
    if body.steps:
        _set_steps(db, campaign, body.steps)
    else:
        db.add(CampaignStep(campaign_id=campaign.id, position=0, delay_hours=0,
                            subject="", body_html="", body_text="", condition="always"))
    services.audit(db, actor.email, "campaign_create", f"campaign:{campaign.id}", {})
    db.commit()
    db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


def _get_campaign(db: Session, campaign_id: int) -> Campaign:
    campaign = db.get(Campaign, campaign_id)
    if campaign is None:
        raise HTTPException(404, "Campaign not found")
    return campaign


@app.get("/api/v1/campaigns/{campaign_id}")
def get_campaign(campaign_id: int, db: Session = Depends(get_db),
                 _: User = Depends(get_current_user)):
    return campaign_out(db, _get_campaign(db, campaign_id), include_steps=True)


@app.patch("/api/v1/campaigns/{campaign_id}")
def patch_campaign(campaign_id: int, body: CampaignPatch, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    data = body.model_dump(exclude_unset=True)
    steps = data.pop("steps", None)
    if "tag_filter" in data:
        data["tag_filter"] = _normalize_tag_filter(data["tag_filter"])
    if data.get("scheduled_at") is not None:
        data["scheduled_at"] = to_naive_utc(data["scheduled_at"])
    if data.get("autonomy_mode") and data["autonomy_mode"] not in services.AUTONOMY_MODES:
        raise HTTPException(422, "Invalid autonomy_mode")
    for key, value in data.items():
        setattr(campaign, key, value)
    if steps is not None:
        if campaign.status not in {"draft", "paused"}:
            raise HTTPException(409, "Steps can only be edited while draft or paused")
        _validate_steps(body.steps)
        _set_steps(db, campaign, body.steps)
    services.audit(db, actor.email, "campaign_update", f"campaign:{campaign.id}", {})
    db.commit()
    db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


@app.delete("/api/v1/campaigns/{campaign_id}")
def delete_campaign(campaign_id: int, db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    if campaign.status == "sending":
        raise HTTPException(409, "Cannot delete a campaign while it is sending")
    services.audit(db, actor.email, "campaign_delete", f"campaign:{campaign.id}", {})
    db.delete(campaign)
    db.commit()
    return {"ok": True}


@app.get("/api/v1/campaigns/{campaign_id}/audience-preview")
def audience_preview(campaign_id: int, db: Session = Depends(get_db),
                     _: User = Depends(get_current_user)):
    campaign = _get_campaign(db, campaign_id)
    audience, excluded = services.resolve_audience(
        db, services.campaign_rules(campaign, db))
    return {"count": len(audience),
            "sample": [contact_out(db, c) for c in audience[:10]],
            "excluded": excluded}


@app.post("/api/v1/campaigns/{campaign_id}/launch")
def launch_campaign(campaign_id: int, db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    if campaign.status == "sending":
        # Idempotent re-launch: materialize any new audience + tick.
        pass
    elif campaign.status in {"stopped", "completed"}:
        raise HTTPException(409, f"Cannot launch a {campaign.status} campaign")
    services.launch_campaign(db, campaign, actor=actor.email)
    db.commit()
    if campaign.status == "sending":
        from . import tasks

        tasks.dispatch_campaign(campaign.id)
    db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


@app.post("/api/v1/campaigns/{campaign_id}/pause")
def pause_campaign(campaign_id: int, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    if campaign.status in {"sending", "scheduled"}:
        campaign.status = "paused"
    services.audit(db, actor.email, "campaign_pause", f"campaign:{campaign.id}", {})
    db.commit()
    db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


@app.post("/api/v1/campaigns/{campaign_id}/resume")
def resume_campaign(campaign_id: int, db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    if campaign.status == "paused":
        campaign.status = "sending"
        services.audit(db, actor.email, "campaign_resume", f"campaign:{campaign.id}", {})
        db.commit()
        from . import tasks

        tasks.dispatch_campaign(campaign.id)
        db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


@app.post("/api/v1/campaigns/{campaign_id}/stop")
def stop_campaign(campaign_id: int, db: Session = Depends(get_db),
                  actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    campaign.status = "stopped"
    services.audit(db, actor.email, "campaign_stop", f"campaign:{campaign.id}", {})
    db.commit()
    db.refresh(campaign)
    return campaign_out(db, campaign, include_steps=True)


@app.post("/api/v1/campaigns/{campaign_id}/test-send")
def test_send(campaign_id: int, body: TestSendIn, db: Session = Depends(get_db),
              actor: User = Depends(require_member)):
    campaign = _get_campaign(db, campaign_id)
    email = services.normalize_email(body.email)
    if not services.valid_email(email):
        raise HTTPException(422, "Invalid email")
    if services.is_suppressed(db, email):
        return {"status": "blocked",
                "detail": "Recipient is on the suppression list; test send blocked."}
    step = campaign.steps[0] if campaign.steps else None
    sample = Contact(email=email, name="Test User", company="Example Co",
                     custom_fields={})
    message = services.send_message(
        db,
        to_email=email,
        subject="[TEST] " + services.personalize(step.subject if step else campaign.name, sample),
        body_text=services.personalize(step.body_text if step else "", sample),
        body_html=services.personalize(step.body_html if step else "", sample),
        from_email=campaign.from_email,
        from_name=campaign.from_name,
        campaign_id=None,  # test sends must not pollute campaign stats
        marketing=True,
        actor=actor.email,
    )
    detail = message.error or f"Test email {message.status} to {email}."
    return {"status": message.status, "detail": detail, "message_id": message.id}


@app.get("/api/v1/campaigns/{campaign_id}/stats")
def campaign_stats(campaign_id: int, db: Session = Depends(get_db),
                   _: User = Depends(get_current_user)):
    campaign = _get_campaign(db, campaign_id)
    return services.campaign_stats(db, campaign.id)


# ---------------------------------------------------------------------------
# Inbox
# ---------------------------------------------------------------------------

def _conversation_summary(db: Session, conversation: Conversation) -> dict:
    contact = conversation.contact
    messages = sorted(conversation.messages, key=lambda m: (m.created_at, m.id))
    last = messages[-1] if messages else None
    return {
        "id": conversation.id,
        "contact": (
            {"id": contact.id, "email": contact.email, "name": contact.name,
             "company": contact.company}
            if contact else None
        ),
        "subject": conversation.subject,
        "status": conversation.status,
        "intent": conversation.intent,
        "assignee": conversation.assignee,
        "last_message_at": iso(last.created_at) if last else iso(conversation.created_at),
        "message_count": len(messages),
        "unread": sum(1 for m in messages if m.direction == "in"),
        "preview": (last.body_text or "")[:160] if last else "",
    }


@app.get("/api/v1/inbox/conversations")
def list_conversations(search: str = "", status: str = "", intent: str = "",
                       page: int = 1, page_size: int = 50,
                       db: Session = Depends(get_db),
                       _: User = Depends(get_current_user)):
    conversations = db.scalars(
        select(Conversation).order_by(Conversation.updated_at.desc())).all()
    if status:
        conversations = [c for c in conversations if c.status == status]
    if intent:
        conversations = [c for c in conversations if c.intent == intent]
    if search:
        q = search.lower()
        conversations = [
            c for c in conversations
            if q in (c.subject or "").lower()
            or (c.contact and q in f"{c.contact.email} {c.contact.name}".lower())
        ]
    total = len(conversations)
    start = (page - 1) * page_size
    items = [_conversation_summary(db, c) for c in conversations[start:start + page_size]]
    return paginate(items, total, page, page_size)


def _get_conversation(db: Session, conversation_id: int) -> Conversation:
    conversation = db.get(Conversation, conversation_id)
    if conversation is None:
        raise HTTPException(404, "Conversation not found")
    return conversation


@app.get("/api/v1/inbox/conversations/{conversation_id}")
def get_conversation(conversation_id: int, db: Session = Depends(get_db),
                     _: User = Depends(get_current_user)):
    conversation = _get_conversation(db, conversation_id)
    contact = conversation.contact
    messages = sorted(conversation.messages, key=lambda m: (m.created_at, m.id))
    message_ids = [m.id for m in messages]
    decisions = []
    if message_ids:
        decisions = db.scalars(
            select(AIDecision).where(AIDecision.message_id.in_(message_ids))
            .order_by(AIDecision.id)).all()
    return {
        "id": conversation.id,
        "contact": contact_out(db, contact) if contact else None,
        "subject": conversation.subject,
        "status": conversation.status,
        "intent": conversation.intent,
        "assignee": conversation.assignee,
        "messages": [message_out(m) for m in messages],
        "decisions": [decision_out(db, d) for d in decisions],
    }


@app.post("/api/v1/inbox/conversations/{conversation_id}/reply")
def reply_conversation(conversation_id: int, body: ReplyIn,
                       db: Session = Depends(get_db),
                       actor: User = Depends(require_member)):
    conversation = _get_conversation(db, conversation_id)
    contact = conversation.contact
    if contact is None:
        raise HTTPException(400, "Conversation has no contact")
    last_inbound = db.scalar(
        select(Message).where(Message.conversation_id == conversation.id,
                              Message.direction == "in")
        .order_by(Message.id.desc()))
    subject = conversation.subject or ""
    if not subject.lower().startswith("re:"):
        subject = f"Re: {subject}" if subject else "Re: your email"
    references = None
    if last_inbound is not None:
        parts = [p for p in [last_inbound.references,
                             last_inbound.provider_message_id] if p]
        references = " ".join(parts) or None
    message = services.send_message(
        db,
        to_email=contact.email,
        subject=subject,
        body_text=body.body_text,
        body_html=body.body_html or "",
        contact=contact,
        conversation_id=conversation.id,
        in_reply_to=last_inbound.provider_message_id if last_inbound else None,
        references=references,
        marketing=False,
        actor=actor.email,
    )
    conversation.status = "open"
    conversation.assignee = actor.email
    services.audit(db, actor.email, "inbox_reply", f"conversation:{conversation.id}", {})
    db.commit()
    return message_out(message)


@app.post("/api/v1/inbox/conversations/{conversation_id}/takeover")
def takeover_conversation(conversation_id: int, db: Session = Depends(get_db),
                          actor: User = Depends(require_member)):
    conversation = _get_conversation(db, conversation_id)
    conversation.status = "open"
    conversation.assignee = actor.email
    services.audit(db, actor.email, "inbox_takeover", f"conversation:{conversation.id}", {})
    db.commit()
    db.refresh(conversation)
    return _conversation_summary(db, conversation)


@app.post("/api/v1/inbox/conversations/{conversation_id}/close")
def close_conversation(conversation_id: int, db: Session = Depends(get_db),
                       actor: User = Depends(require_member)):
    conversation = _get_conversation(db, conversation_id)
    conversation.status = "closed"
    services.audit(db, actor.email, "inbox_close", f"conversation:{conversation.id}", {})
    db.commit()
    db.refresh(conversation)
    return _conversation_summary(db, conversation)


def _latest_decision_for_outbound(db: Session, message: Message) -> Optional[AIDecision]:
    """Find the AI decision that produced this draft via idempotency key."""
    if message.idempotency_key and message.idempotency_key.startswith("agent:"):
        try:
            inbound_id = int(message.idempotency_key.split(":")[1])
        except (IndexError, ValueError):
            return None
        return db.scalar(
            select(AIDecision).where(AIDecision.message_id == inbound_id)
            .order_by(AIDecision.id.desc()))
    return None


@app.post("/api/v1/inbox/messages/{message_id}/approve")
def approve_message(message_id: int, body: ApproveIn = ApproveIn(),
                    db: Session = Depends(get_db),
                    actor: User = Depends(require_member)):
    message = db.get(Message, message_id)
    if message is None:
        raise HTTPException(404, "Message not found")
    if message.status not in {"pending_approval", "draft"}:
        raise HTTPException(409, f"Message is {message.status}, not awaiting approval")
    edited = bool(body.edited_body_text and body.edited_body_text != message.body_text)
    decision = _latest_decision_for_outbound(db, message)
    contact = db.get(Contact, message.contact_id) if message.contact_id else None
    sent = services.send_message(
        db,
        to_email=message.to_email,
        subject=message.subject,
        body_text=body.edited_body_text or message.body_text,
        body_html=message.body_html,
        contact=contact,
        conversation_id=message.conversation_id,
        in_reply_to=message.in_reply_to,
        references=message.references,
        marketing=False,
        existing=message,
        actor=actor.email,
    )
    if decision is not None:
        decision.human_feedback = "edited" if edited else "approved"
    if message.conversation_id:
        conversation = db.get(Conversation, message.conversation_id)
        if conversation is not None and conversation.status == "awaiting_approval":
            conversation.status = "open"
    services.audit(db, actor.email, "message_approve", f"message:{message.id}",
                   {"edited": edited, "status": sent.status})
    db.commit()
    db.refresh(sent)
    return message_out(sent)


@app.post("/api/v1/inbox/messages/{message_id}/reject")
def reject_message(message_id: int, db: Session = Depends(get_db),
                   actor: User = Depends(require_member)):
    message = db.get(Message, message_id)
    if message is None:
        raise HTTPException(404, "Message not found")
    if message.status not in {"pending_approval", "draft"}:
        raise HTTPException(409, f"Message is {message.status}, not awaiting approval")
    message.status = "rejected"
    decision = _latest_decision_for_outbound(db, message)
    if decision is not None:
        decision.human_feedback = "rejected"
    if message.conversation_id:
        conversation = db.get(Conversation, message.conversation_id)
        if conversation is not None and conversation.status == "awaiting_approval":
            conversation.status = "open"
    services.audit(db, actor.email, "message_reject", f"message:{message.id}", {})
    db.commit()
    db.refresh(message)
    return message_out(message)


# ---------------------------------------------------------------------------
# AI agent
# ---------------------------------------------------------------------------

@app.get("/api/v1/agent/settings")
def agent_settings(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    cfg = get_settings()
    return {
        "autonomy_mode": services.autonomy_mode(db),
        "confidence_threshold": services.confidence_threshold(db),
        "ai_provider": cfg.resolved_ai_provider,
        "ai_configured": cfg.ai_configured,
        "model": cfg.ai_model,
    }


@app.put("/api/v1/agent/settings")
def update_agent_settings(body: AgentSettingsIn, db: Session = Depends(get_db),
                          actor: User = Depends(require_admin)):
    if body.autonomy_mode is not None:
        if body.autonomy_mode not in services.AUTONOMY_MODES:
            raise HTTPException(422, "Invalid autonomy_mode")
        services.set_setting(db, "autonomy_mode", body.autonomy_mode)
    if body.confidence_threshold is not None:
        if not 0 <= body.confidence_threshold <= 1:
            raise HTTPException(422, "confidence_threshold must be between 0 and 1")
        services.set_setting(db, "confidence_threshold", body.confidence_threshold)
    services.audit(db, actor.email, "agent_settings_update", "agent",
                   body.model_dump(exclude_none=True))
    db.commit()
    return agent_settings(db)


@app.get("/api/v1/agent/activity")
def agent_activity(limit: int = 50, db: Session = Depends(get_db),
                   _: User = Depends(get_current_user)):
    rows = db.scalars(
        select(AuditLog).where(AuditLog.actor.in_(["ai", "system"]))
        .order_by(AuditLog.id.desc()).limit(limit)).all()
    return {"items": [
        {"id": a.id, "actor": a.actor, "action": a.action, "entity": a.entity,
         "detail": a.detail or {}, "created_at": iso(a.created_at)}
        for a in rows
    ]}


@app.get("/api/v1/agent/decisions")
def agent_decisions(limit: int = 50, db: Session = Depends(get_db),
                    _: User = Depends(get_current_user)):
    rows = db.scalars(
        select(AIDecision).order_by(AIDecision.id.desc()).limit(limit)).all()
    return {"items": [decision_out(db, d) for d in rows]}


@app.post("/api/v1/agent/run/{message_id}")
def agent_run(message_id: int, db: Session = Depends(get_db),
              actor: User = Depends(require_member)):
    message = db.get(Message, message_id)
    if message is None:
        raise HTTPException(404, "Message not found")
    if message.direction != "in":
        raise HTTPException(400, "Agent can only run on inbound messages")
    decision = ai_agent.run_agent(db, message_id, force=True)
    if decision is None:
        raise HTTPException(400, "Agent run produced no decision")
    return decision_out(db, decision)


# ---------------------------------------------------------------------------
# Knowledge base
# ---------------------------------------------------------------------------

def _doc_out(doc: KnowledgeDoc) -> dict:
    return {"id": doc.id, "title": doc.title, "filename": doc.filename,
            "source_type": doc.source_type, "chunk_count": len(doc.chunks),
            "created_at": iso(doc.created_at)}


@app.get("/api/v1/knowledge/docs")
def list_docs(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return {"items": [_doc_out(d) for d in
                      db.scalars(select(KnowledgeDoc).order_by(KnowledgeDoc.id.desc())).all()]}


@app.post("/api/v1/knowledge/upload", status_code=201)
async def upload_doc(file: UploadFile = File(...), db: Session = Depends(get_db),
                     actor: User = Depends(require_member)):
    filename = file.filename or "document.txt"
    if not filename.lower().endswith((".pdf", ".docx", ".txt", ".md")):
        raise HTTPException(422, "Only PDF, DOCX, TXT and MD files are supported")
    content = await file.read()
    if len(content) > get_settings().max_upload_mb * 1024 * 1024:
        raise HTTPException(413, f"File exceeds {get_settings().max_upload_mb} MB limit")
    try:
        text, source_type = ai_agent.extract_text(filename, content)
    except Exception as exc:
        raise HTTPException(422, f"Could not extract text: {exc}")
    if not text.strip():
        raise HTTPException(422, "No text could be extracted from the file")
    doc = ai_agent.ingest_document(db, filename, filename, source_type, text)
    services.audit(db, actor.email, "knowledge_upload", f"doc:{doc.id}", {})
    db.commit()
    return _doc_out(doc)


@app.post("/api/v1/knowledge/faq", status_code=201)
def create_faq(body: FAQIn, db: Session = Depends(get_db),
               actor: User = Depends(require_member)):
    doc = ai_agent.ingest_document(db, body.title, "", "faq", body.content)
    services.audit(db, actor.email, "knowledge_faq", f"doc:{doc.id}", {})
    db.commit()
    return _doc_out(doc)


@app.delete("/api/v1/knowledge/docs/{doc_id}")
def delete_doc(doc_id: int, db: Session = Depends(get_db),
               actor: User = Depends(require_member)):
    doc = db.get(KnowledgeDoc, doc_id)
    if doc is None:
        raise HTTPException(404, "Document not found")
    db.delete(doc)
    services.audit(db, actor.email, "knowledge_delete", f"doc:{doc_id}", {})
    db.commit()
    return {"ok": True}


@app.post("/api/v1/knowledge/search")
def search_knowledge(body: KnowledgeSearchIn, db: Session = Depends(get_db),
                     _: User = Depends(get_current_user)):
    return {"results": ai_agent.retrieve(db, body.query, top_k=max(1, body.top_k))}


# ---------------------------------------------------------------------------
# Analytics / integrations / settings
# ---------------------------------------------------------------------------

@app.get("/api/v1/analytics")
def analytics(days: int = 30, db: Session = Depends(get_db),
              _: User = Depends(get_current_user)):
    return services.analytics(db, days=max(1, min(days, 365)))


def _integration_status(db: Session | None = None) -> list[dict]:
    cfg = get_settings()
    items = [
        ("smtp", "SMTP (sending)", bool(cfg.smtp_host),
         "Set SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD."),
        ("imap", "IMAP (receiving)", bool(cfg.imap_host and cfg.imap_user),
         "Set IMAP_HOST, IMAP_USER, IMAP_PASSWORD."),
        ("ses", "Amazon SES API", bool(cfg.ses_region),
         "Set SES_REGION and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, then select it in Settings."),
        ("brevo", "Brevo API", bool(cfg.brevo_api_key),
         "Set BREVO_API_KEY, then select it in Settings."),
        ("openai", "OpenAI", bool(cfg.openai_api_key),
         "Set OPENAI_API_KEY (and AI_PROVIDER=openai)."),
        ("gemini", "Google Gemini", bool(cfg.gemini_api_key),
         "Set GEMINI_API_KEY (and AI_PROVIDER=gemini)."),
        ("zoho", "Zoho CRM",
         bool(cfg.zoho_client_id and cfg.zoho_client_secret and cfg.zoho_refresh_token),
         "Set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN."),
    ]
    active = services.email_provider(db) if db is not None else cfg.email_provider
    result = []
    for key, name, configured, hint in items:
        detail = "Configured via environment." if configured else hint
        if key == active and key in services.EMAIL_PROVIDERS:
            detail += " Currently selected as the sending method (Settings)."
        result.append({"key": key, "name": name, "configured": configured,
                       "status": "configured" if configured else "not_configured",
                       "active": key == active,
                       "detail": detail})
    return result


@app.get("/api/v1/integrations")
def integrations(db: Session = Depends(get_db),
                 _: User = Depends(get_current_user)):
    return {"items": _integration_status(db),
            "email_provider": services.email_provider(db),
            "email_providers": services.email_providers_status(db)}


@app.post("/api/v1/integrations/zoho/sync")
def zoho_sync(db: Session = Depends(get_db), actor: User = Depends(require_member)):
    result = services.zoho_sync(db)
    services.audit(db, actor.email, "zoho_sync", "integrations", result)
    db.commit()
    return result


@app.post("/api/v1/integrations/{key}/test")
def test_integration(key: str, db: Session = Depends(get_db),
                     _: User = Depends(require_member)):
    cfg = get_settings()
    status = {i["key"]: i for i in _integration_status(db)}
    if key not in status:
        raise HTTPException(404, "Unknown integration")
    if not status[key]["configured"]:
        return {"key": key, "ok": False, "detail": status[key]["detail"]}
    try:
        if key == "smtp":
            import smtplib

            smtp_cls = smtplib.SMTP_SSL if cfg.smtp_use_ssl else smtplib.SMTP
            with smtp_cls(cfg.smtp_host, cfg.smtp_port, timeout=15) as server:
                if cfg.smtp_use_tls and not cfg.smtp_use_ssl:
                    server.starttls()
                if cfg.smtp_user:
                    server.login(cfg.smtp_user, cfg.smtp_password)
            detail = "SMTP connection and login succeeded."
        elif key == "imap":
            import imaplib

            mailbox = (imaplib.IMAP4_SSL(cfg.imap_host, cfg.imap_port)
                       if cfg.imap_use_ssl else imaplib.IMAP4(cfg.imap_host, cfg.imap_port))
            with mailbox:
                mailbox.login(cfg.imap_user, cfg.imap_password)
            detail = "IMAP login succeeded."
        elif key == "ses":
            import boto3

            kwargs: dict[str, Any] = {"region_name": cfg.ses_region}
            if cfg.aws_access_key_id:
                kwargs["aws_access_key_id"] = cfg.aws_access_key_id
                kwargs["aws_secret_access_key"] = cfg.aws_secret_access_key
            quota = boto3.client("ses", **kwargs).get_send_quota()
            detail = f"SES reachable. 24h quota: {quota.get('Max24HourSend')}."
        elif key == "brevo":
            import httpx

            resp = httpx.get("https://api.brevo.com/v3/account",
                             headers={"api-key": cfg.brevo_api_key}, timeout=15)
            resp.raise_for_status()
            detail = "Brevo API key accepted."
        elif key == "openai":
            import httpx

            resp = httpx.get("https://api.openai.com/v1/models",
                             headers={"Authorization": f"Bearer {cfg.openai_api_key}"},
                             timeout=15)
            resp.raise_for_status()
            detail = "OpenAI API key accepted."
        elif key == "gemini":
            import httpx

            resp = httpx.get(
                "https://generativelanguage.googleapis.com/v1beta/models",
                params={"key": cfg.gemini_api_key}, timeout=15)
            resp.raise_for_status()
            detail = "Gemini API key accepted."
        elif key == "zoho":
            services.ZohoClient().access_token()
            detail = "Zoho OAuth token refresh succeeded."
        else:  # pragma: no cover
            detail = "Configured."
        return {"key": key, "ok": True, "detail": detail}
    except Exception as exc:
        return {"key": key, "ok": False, "detail": f"Test failed: {exc}"}


@app.get("/api/v1/settings")
def get_settings_endpoint(db: Session = Depends(get_db),
                          _: User = Depends(get_current_user)):
    cfg = get_settings()
    return {
        "sender_name": services.get_setting(db, "sender_name", ""),
        "sender_email": services.get_setting(db, "sender_email", ""),
        "send_rate_per_minute": services.send_rate_per_minute(db),
        "tracking_enabled": services.tracking_enabled(db),
        "autonomy_mode": services.autonomy_mode(db),
        "confidence_threshold": services.confidence_threshold(db),
        "email_provider": services.email_provider(db),
        "email_providers": services.email_providers_status(db),
        "ai_provider": cfg.resolved_ai_provider,
    }


@app.put("/api/v1/settings")
def update_settings(body: SettingsIn, db: Session = Depends(get_db),
                    actor: User = Depends(require_admin)):
    data = body.model_dump(exclude_unset=True, exclude_none=True)
    if data.get("autonomy_mode") and data["autonomy_mode"] not in services.AUTONOMY_MODES:
        raise HTTPException(422, "Invalid autonomy_mode")
    if data.get("sender_email") and not services.valid_email(data["sender_email"]):
        raise HTTPException(422, "Invalid sender_email")
    if data.get("email_provider"):
        provider = str(data["email_provider"]).strip().lower()
        if provider not in services.EMAIL_PROVIDERS:
            raise HTTPException(
                422, "Invalid email_provider (use smtp, brevo, ses or console)")
        if not services.provider_configured(provider):
            # Refuse to switch sending to an unconfigured transport: every
            # send would fail until its credentials exist in .env.
            raise HTTPException(
                422,
                f"{services.EMAIL_PROVIDERS[provider]['label']} is not "
                f"configured yet. {services.EMAIL_PROVIDERS[provider]['hint']}")
        data["email_provider"] = provider
    for key, value in data.items():
        if key == "tracking_enabled":
            value = "true" if value else "false"
        services.set_setting(db, key, value)
    services.audit(db, actor.email, "settings_update", "settings", data)
    db.commit()
    return get_settings_endpoint(db)


# ---------------------------------------------------------------------------
# Public: unsubscribe, webhooks, tracking
# ---------------------------------------------------------------------------

@app.get("/unsubscribe/{token}", response_class=HTMLResponse)
def unsubscribe_page(token: str):
    email = services.verify_unsubscribe_token(token)
    if email is None:
        return HTMLResponse("<h1>Invalid unsubscribe link</h1>", status_code=400)
    safe = html_lib.escape(email)
    return HTMLResponse(
        f"""<!doctype html><html><head><title>Unsubscribe</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:60px auto">
<h1>Unsubscribe</h1>
<p>Stop receiving emails at <strong>{safe}</strong>?</p>
<form method="post"><button type="submit" style="padding:10px 20px">
Unsubscribe</button></form></body></html>"""
    )


@app.post("/unsubscribe/{token}")
def unsubscribe_action(token: str, db: Session = Depends(get_db)):
    email = services.verify_unsubscribe_token(token)
    if email is None:
        return HTMLResponse("<h1>Invalid unsubscribe link</h1>", status_code=400)
    services.perform_unsubscribe(db, email, actor="public")
    return HTMLResponse(
        "<h1>You have been unsubscribed</h1>"
        "<p>You will no longer receive marketing emails from us.</p>"
    )


@app.post("/api/v1/public/unsubscribe")
def public_unsubscribe(body: UnsubscribeIn, db: Session = Depends(get_db)):
    email = services.verify_unsubscribe_token(body.token)
    if email is None:
        raise HTTPException(400, "Invalid unsubscribe token")
    services.perform_unsubscribe(db, email, actor="public")
    return {"ok": True, "email": email}


def _check_webhook_secret(request: Request) -> None:
    secret = get_settings().webhook_secret
    if secret and request.headers.get("x-webhook-secret") != secret:
        raise HTTPException(401, "Invalid webhook secret")


@app.post("/webhooks/inbound")
@app.post("/api/v1/webhooks/inbound")
def inbound_webhook(body: InboundIn, request: Request, db: Session = Depends(get_db)):
    _check_webhook_secret(request)
    if not services.valid_email(body.from_email):
        raise HTTPException(422, "Invalid from_email")
    result = services.process_inbound(
        db,
        from_email=body.from_email,
        from_name=body.from_name or "",
        to_email=body.to_email or "",
        subject=body.subject,
        body_text=body.body_text,
        body_html=body.body_html or "",
        message_id=body.message_id,
        in_reply_to=body.in_reply_to,
        references=body.references,
        run_agent=False,
    )
    decision = None
    if not result.get("duplicate") and not result.get("auto_reply"):
        if get_settings().celery_task_always_eager:
            # Synchronous in eager mode so callers/tests see the decision.
            from . import tasks

            tasks.dispatch_agent(result["message_id"])
            row = db.scalar(
                select(AIDecision).where(AIDecision.message_id == result["message_id"])
                .order_by(AIDecision.id.desc()))
            if row is not None:
                decision = {"intent": row.intent, "action": row.action,
                            "confidence": row.confidence, "id": row.id}
        else:
            from . import tasks

            tasks.dispatch_agent(result["message_id"])
    return {"ok": True, "conversation_id": result["conversation_id"],
            "message_id": result["message_id"], "decision": decision}


@app.post("/webhooks/{provider}")
async def provider_webhook(provider: str, request: Request,
                           db: Session = Depends(get_db)):
    _check_webhook_secret(request)
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    processed = services.process_webhook(db, provider, payload)
    return {"ok": True, "processed": processed}


@app.get("/track/open/{message_id}")
def track_open(message_id: int, db: Session = Depends(get_db)):
    message = db.get(Message, message_id)
    if message is not None:
        db.add(Event(message_id=message.id, email=message.to_email,
                     type="open", meta={}))
        db.commit()
    return Response(content=PIXEL_GIF, media_type="image/gif")


@app.get("/track/click/{message_id}")
def track_click(message_id: int, url: str = Query(...),
                db: Session = Depends(get_db)):
    if not url.lower().startswith(("http://", "https://")):
        raise HTTPException(400, "Invalid redirect URL")
    message = db.get(Message, message_id)
    if message is not None:
        db.add(Event(message_id=message.id, email=message.to_email,
                     type="click", meta={"url": url}))
        db.commit()
    return RedirectResponse(url=url, status_code=302)
