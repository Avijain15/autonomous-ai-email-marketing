"""Business logic: contacts/audience, sending pipeline, campaigns/sequences,
webhooks, inbound threading, analytics, Zoho sync, IMAP polling.

Invariants enforced here (architecture §2): suppression is absolute,
idempotent sending, consent-first audiences, everything audited.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import hmac
import html
import imaplib
import io
import json
import logging
import re
import smtplib
import uuid
from datetime import datetime, timedelta
from email import message_from_bytes, policy
from email.message import EmailMessage
from email.utils import formataddr, parseaddr
from typing import Any, Optional

import httpx
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .config import get_settings
from .models import (
    AIDecision,
    AuditLog,
    Campaign,
    CampaignRecipient,
    CampaignStep,
    Contact,
    Conversation,
    Event,
    Message,
    Segment,
    Setting,
    Suppression,
    utcnow,
)

logger = logging.getLogger(__name__)

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
CONSENT_STATUSES = {"subscribed", "unsubscribed", "pending"}
AUTONOMY_MODES = {"automatic", "approval", "draft"}
# Sending transports the user can switch between at runtime (Settings UI).
# "smtp" = direct SMTP; "brevo"/"ses" = provider HTTP API calls;
# "console" = local test mode (logs instead of sending).
EMAIL_PROVIDERS = {
    "smtp": {"label": "SMTP", "transport": "smtp",
             "hint": "Set SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD in .env."},
    "brevo": {"label": "Brevo API", "transport": "api",
              "hint": "Set BREVO_API_KEY in .env."},
    "ses": {"label": "Amazon SES API", "transport": "api",
            "hint": "Set SES_REGION and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY in .env."},
    "console": {"label": "Console (test only)", "transport": "test",
                "hint": "No credentials needed; messages are logged, not sent."},
}
STEP_CONDITIONS = {"always", "no_reply", "opened", "not_opened", "clicked"}

DEFAULT_SETTINGS = {
    "autonomy_mode": "approval",
    "confidence_threshold": "0.7",
    "sender_name": "",
    "sender_email": "",
    "send_rate_per_minute": "",  # empty -> env SEND_RATE_PER_MINUTE
    "tracking_enabled": "true",
    "email_provider": "",  # empty -> env EMAIL_PROVIDER (default smtp)
}


def log_json(event: str, **fields: Any) -> None:
    logger.info(json.dumps({"event": event, **fields}, default=str))


# ---------------------------------------------------------------------------
# Runtime settings (DB-backed, secrets never stored here)
# ---------------------------------------------------------------------------

def ensure_default_settings(db: Session) -> None:
    for key, value in DEFAULT_SETTINGS.items():
        if db.get(Setting, key) is None:
            db.add(Setting(key=key, value=value))
    db.commit()


def get_setting(db: Session, key: str, default: str = "") -> str:
    row = db.get(Setting, key)
    if row is None or row.value == "":
        return DEFAULT_SETTINGS.get(key, default) or default
    return row.value


def set_setting(db: Session, key: str, value: Any) -> None:
    row = db.get(Setting, key)
    if row is None:
        db.add(Setting(key=key, value=str(value)))
    else:
        row.value = str(value)


def autonomy_mode(db: Session, campaign: Optional[Campaign] = None) -> str:
    if campaign is not None and campaign.autonomy_mode in AUTONOMY_MODES:
        return campaign.autonomy_mode
    mode = get_setting(db, "autonomy_mode", "approval")
    return mode if mode in AUTONOMY_MODES else "approval"


def confidence_threshold(db: Session) -> float:
    try:
        return float(get_setting(db, "confidence_threshold", "0.7"))
    except ValueError:
        return 0.7


def send_rate_per_minute(db: Session) -> int:
    raw = get_setting(db, "send_rate_per_minute", "")
    try:
        return int(raw) if raw else get_settings().send_rate_per_minute
    except ValueError:
        return get_settings().send_rate_per_minute


def email_provider(db: Session) -> str:
    """Active sending transport: Settings-UI choice wins over env default."""
    chosen = get_setting(db, "email_provider", "").strip().lower()
    if chosen in EMAIL_PROVIDERS:
        return chosen
    env = get_settings().email_provider
    return env if env in EMAIL_PROVIDERS else "smtp"


def provider_configured(provider: str) -> bool:
    cfg = get_settings()
    return {
        "smtp": bool(cfg.smtp_host),
        "brevo": bool(cfg.brevo_api_key),
        "ses": bool(cfg.ses_region),
        "console": True,
    }.get(provider, False)


def email_providers_status(db: Session) -> list[dict]:
    active = email_provider(db)
    return [
        {"key": key, "label": meta["label"], "transport": meta["transport"],
         "configured": provider_configured(key), "active": key == active,
         "hint": meta["hint"]}
        for key, meta in EMAIL_PROVIDERS.items()
    ]


def tracking_enabled(db: Session) -> bool:
    return get_setting(db, "tracking_enabled", "true").lower() in {"1", "true", "yes", "on"}


def audit(db: Session, actor: str, action: str, entity: str = "", detail: Optional[dict] = None) -> None:
    db.add(AuditLog(actor=actor, action=action, entity=entity, detail=detail or {}))


# ---------------------------------------------------------------------------
# Email validation / suppression / consent
# ---------------------------------------------------------------------------

def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def valid_email(email: str) -> bool:
    return bool(EMAIL_RE.match(normalize_email(email)))


# ---------------------------------------------------------------------------
# Email quality filter (import): personal/free, disposable, pseudo addresses
# ---------------------------------------------------------------------------
# Free/personal mailbox providers. A B2B list full of these is usually
# scraped or low-intent; the import filter can drop them (toggleable).
PERSONAL_EMAIL_DOMAINS = {
    "gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "yahoo.co.in",
    "yahoo.co.uk", "yahoo.ca", "yahoo.com.au", "ymail.com", "rocketmail.com",
    "outlook.com", "outlook.in", "hotmail.com", "hotmail.in", "hotmail.co.uk",
    "live.com", "live.in", "msn.com", "icloud.com", "me.com", "mac.com",
    "aol.com", "protonmail.com", "proton.me", "pm.me", "zoho.com",
    "rediffmail.com", "yandex.com", "yandex.ru", "mail.com", "gmx.com",
    "gmx.net", "gmx.de", "web.de", "t-online.de", "fastmail.com",
    "tutanota.com", "tuta.io", "qq.com", "163.com", "126.com", "sina.com",
    "naver.com", "daum.net", "seznam.cz", "wp.pl", "o2.pl", "interia.pl",
    "orange.fr", "free.fr", "laposte.net", "libero.it", "virgilio.it",
    "terra.com.br", "bol.com.br", "uol.com.br", "163.net", "yeah.net",
    "inbox.com", "hushmail.com", "mail.ru", "bk.ru", "list.ru",
    "rediff.com", "indiatimes.com", "sify.com", "vsnl.net", "airtelmail.in",
}
# Any TLD variant of these provider labels counts as personal
# (yahoo.fr, hotmail.de, outlook.com.br, ...).
PERSONAL_DOMAIN_LABELS = {"yahoo", "hotmail", "outlook", "live", "gmail",
                          "googlemail", "icloud", "rediffmail", "protonmail"}

DISPOSABLE_EMAIL_DOMAINS = {
    "mailinator.com", "guerrillamail.com", "guerrillamail.net",
    "10minutemail.com", "10minutemail.net", "tempmail.com", "temp-mail.org",
    "throwawaymail.com", "yopmail.com", "yopmail.net", "sharklasers.com",
    "getnada.com", "maildrop.cc", "dispostable.com", "fakeinbox.com",
    "trashmail.com", "trashmail.net", "mohmal.com", "emailondeck.com",
    "minuteinbox.com", "tempinbox.com", "burnermail.io", "mailnesia.com",
    "spamgourmet.com", "mytemp.email", "tempmailo.com", "mailcatch.com",
    "inboxkitten.com", "getairmail.com", "fakemail.net", "tempr.email",
    "discard.email", "mail-temp.com", "tmpmail.org", "tmpmail.net",
    "luxusmail.org", "vomoto.com", "33mail.com", "anonaddy.me",
}

# Placeholder / pseudo domains and local parts seen in scraped sheets.
PSEUDO_DOMAINS = {
    "example.com", "example.org", "example.net", "example.in", "test.com",
    "test.org", "testing.com", "sample.com", "demo.com", "fake.com",
    "invalid.com", "domain.com", "yourdomain.com", "yourcompany.com",
    "localhost", "localdomain", "asdf.com",
    "none.com", "na.com", "null.com", "placeholder.com",
}
# Common typos of real providers — almost always a bad address.
TYPO_DOMAINS = {
    "gmial.com", "gamil.com", "gmai.com", "gmail.co", "gmail.con",
    "gmail.cm", "gnail.com", "gmaill.com", "yahooo.com", "yaho.com",
    "yahoo.con", "outlok.com", "outlook.con", "hotmial.com", "hotmal.com",
    "hotmail.con", "iclod.com", "redifmail.com", "rediffmal.com",
}
PSEUDO_LOCAL_PARTS = {
    "test", "testing", "test123", "fake", "dummy", "sample", "demo",
    "example", "placeholder", "asdf", "asdfg", "qwerty", "abc", "abcd",
    "xyz", "aaa", "bbb", "xxx", "user", "username", "yourname", "name",
    "firstname", "lastname", "firstname.lastname", "first.last", "email",
    "mail", "noreply", "no-reply", "no_reply", "donotreply", "do-not-reply",
    "none", "na", "n/a", "null", "unknown", "anonymous", "temp", "temporary",
    "random", "someone", "anyone",
}
_KEYBOARD_RUNS = ("qwerty", "asdfgh", "zxcvbn", "123456", "abcdef", "qazwsx")


def classify_email(email: str) -> tuple[str, str]:
    """Classify an address for import filtering.

    Returns (category, reason): category is "ok", "personal" (free mailbox
    provider like Yahoo/Outlook/Gmail), "disposable" (throwaway domain) or
    "pseudo" (placeholder/fake-looking address). Role accounts
    (info@, sales@, support@) are "ok" — often the intended B2B contact.
    """
    email = normalize_email(email)
    if "@" not in email:
        return "pseudo", "not an email address"
    local, _, domain = email.partition("@")
    local_base = local.split("+")[0]
    labels = domain.split(".")
    if domain in DISPOSABLE_EMAIL_DOMAINS:
        return "disposable", f"disposable domain {domain}"
    if domain in PSEUDO_DOMAINS or labels[0] in {"example", "test", "sample",
                                                 "demo", "fake", "invalid"} \
            or domain.endswith((".invalid", ".local", ".test", ".example")):
        return "pseudo", f"placeholder domain {domain}"
    if domain in TYPO_DOMAINS:
        return "pseudo", f"likely typo domain {domain}"
    if domain in PERSONAL_EMAIL_DOMAINS or labels[0] in PERSONAL_DOMAIN_LABELS:
        return "personal", f"personal/free domain {domain}"
    if local_base in PSEUDO_LOCAL_PARTS:
        return "pseudo", f"placeholder local part '{local_base}'"
    compact = re.sub(r"[^a-z0-9]", "", local_base)
    if len(compact) <= 1 or compact.isdigit():
        return "pseudo", "local part too short/numeric"
    if len(set(compact)) == 1 and len(compact) >= 3:
        return "pseudo", "repeated-character local part"
    if any(run in compact for run in _KEYBOARD_RUNS):
        return "pseudo", "keyboard-sequence local part"
    if compact == labels[0] and len(compact) >= 4:
        return "pseudo", "local part equals domain"
    return "ok", ""


def is_suppressed(db: Session, email: str) -> bool:
    return (
        db.scalar(select(Suppression).where(Suppression.email == normalize_email(email)))
        is not None
    )


def suppress(db: Session, email: str, reason: str, actor: str = "system") -> Suppression:
    email = normalize_email(email)
    row = db.scalar(select(Suppression).where(Suppression.email == email))
    if row is None:
        row = Suppression(email=email, reason=reason)
        db.add(row)
    else:
        row.reason = reason
    contact = db.scalar(select(Contact).where(Contact.email == email))
    if contact is not None and reason in {"unsubscribe", "complaint", "hard_bounce"}:
        contact.consent_status = "unsubscribed"
    stop_sequences_for_email(db, email)
    audit(db, actor, "suppress", f"contact:{email}", {"reason": reason})
    return row


def stop_sequences_for_email(db: Session, email: str) -> int:
    contact = db.scalar(select(Contact).where(Contact.email == normalize_email(email)))
    if contact is None:
        return 0
    return stop_sequences_for_contact(db, contact.id)


def stop_sequences_for_contact(db: Session, contact_id: int) -> int:
    recipients = db.scalars(
        select(CampaignRecipient).where(
            CampaignRecipient.contact_id == contact_id,
            CampaignRecipient.status.in_(["pending", "sent"]),
        )
    ).all()
    for r in recipients:
        r.status = "stopped"
        r.next_send_at = None
    return len(recipients)


# ---------------------------------------------------------------------------
# Personalization, unsubscribe tokens, HTML safety
# ---------------------------------------------------------------------------

def personalize(template: str, contact: Optional[Contact], extra: Optional[dict] = None) -> str:
    """{{first_name}} {{name}} {{company}} {{email}} + custom fields.
    Unknown variables render empty."""
    values: dict[str, Any] = {}
    if contact is not None:
        values.update(
            {
                "first_name": (contact.name or "").split(" ")[0] if contact.name else "",
                "name": contact.name or "",
                "company": contact.company or "",
                "email": contact.email or "",
                "phone": contact.phone or "",
            }
        )
        values.update(contact.custom_fields or {})
    if extra:
        values.update(extra)

    def repl(m: re.Match) -> str:
        return str(values.get(m.group(1).strip(), "") or "")

    return re.sub(r"\{\{\s*([A-Za-z0-9_]+)\s*\}\}", repl, template or "")


def unsubscribe_token(email: str) -> str:
    email = normalize_email(email)
    sig = hmac.new(
        get_settings().jwt_secret.encode(), email.encode(), hashlib.sha256
    ).hexdigest()
    encoded = base64.urlsafe_b64encode(email.encode()).decode().rstrip("=")
    return f"{encoded}.{sig}"


def verify_unsubscribe_token(token: str) -> Optional[str]:
    try:
        encoded, sig = token.split(".", 1)
        padded = encoded + "=" * (-len(encoded) % 4)
        email = base64.urlsafe_b64decode(padded.encode()).decode()
    except Exception:
        return None
    expected = hmac.new(
        get_settings().jwt_secret.encode(), normalize_email(email).encode(), hashlib.sha256
    ).hexdigest()
    if hmac.compare_digest(sig, expected):
        return normalize_email(email)
    return None


def unsubscribe_url(email: str) -> str:
    return f"{get_settings().public_base_url}/unsubscribe/{unsubscribe_token(email)}"


def sanitize_html(raw: str) -> str:
    """Strip scripts/event handlers before storing/rendering inbound HTML."""
    if not raw:
        return ""
    try:
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(raw, "html.parser")
        for tag in soup(["script", "style", "iframe", "object", "embed", "form"]):
            tag.decompose()
        for tag in soup.find_all(True):
            for attr in list(tag.attrs):
                if attr.lower().startswith("on") or attr.lower() in {"srcdoc"}:
                    del tag.attrs[attr]
                elif attr.lower() in {"href", "src"} and str(tag.attrs[attr]).strip().lower().startswith(
                    ("javascript:", "data:text/html")
                ):
                    del tag.attrs[attr]
        return str(soup)
    except Exception:
        return re.sub(r"(?is)<(script|style).*?</\1>", "", raw)


def html_to_text(raw: str) -> str:
    if not raw:
        return ""
    try:
        from bs4 import BeautifulSoup

        return BeautifulSoup(raw, "html.parser").get_text("\n").strip()
    except Exception:
        return re.sub(r"<[^>]+>", " ", raw).strip()


def apply_tracking(db: Session, message: Message) -> None:
    """Open pixel + click-link rewriting when tracking is enabled."""
    if not message.body_html or not tracking_enabled(db):
        return
    base = get_settings().public_base_url

    def rewrite(m: re.Match) -> str:
        url = m.group(2)
        if url.startswith(("mailto:", "#")) or "/track/" in url or "/unsubscribe/" in url:
            return m.group(0)
        from urllib.parse import quote

        return f'{m.group(1)}"{base}/track/click/{message.id}?url={quote(url, safe="")}"'

    body = re.sub(r'(href=)"([^"]+)"', rewrite, message.body_html)
    pixel = f'<img src="{base}/track/open/{message.id}" width="1" height="1" alt="" />'
    message.body_html = body + pixel


def append_unsubscribe_footer(message: Message) -> None:
    url = unsubscribe_url(message.to_email)
    if url not in (message.body_text or ""):
        message.body_text = (message.body_text or "").rstrip() + f"\n\nUnsubscribe: {url}\n"
    if message.body_html and url not in message.body_html:
        message.body_html += (
            f'<p style="font-size:12px;color:#888">'
            f'<a href="{html.escape(url)}">Unsubscribe</a></p>'
        )


# ---------------------------------------------------------------------------
# Audience resolution
# ---------------------------------------------------------------------------

def _matches_rules(contact: Contact, rules: dict) -> bool:
    """Segment rules: {tags:[...], consent_status, company_contains, search}.
    Tags: contact must have ALL listed tags (empty list = no tag filter)."""
    tags = rules.get("tags") or []
    contact_tags = {str(t).lower() for t in (contact.tags or [])}
    if tags and not all(str(t).lower() in contact_tags for t in tags):
        return False
    if rules.get("consent_status") and contact.consent_status != rules["consent_status"]:
        return False
    if rules.get("company_contains"):
        if str(rules["company_contains"]).lower() not in (contact.company or "").lower():
            return False
    if rules.get("search"):
        q = str(rules["search"]).lower()
        haystack = f"{contact.email} {contact.name} {contact.company}".lower()
        if q not in haystack:
            return False
    return True


def campaign_rules(campaign: Campaign, db: Session) -> dict:
    if campaign.segment_id:
        segment = db.get(Segment, campaign.segment_id)
        if segment is not None:
            return dict(segment.rules or {})
    if campaign.tag_filter:
        tags = [t.strip() for t in str(campaign.tag_filter).split(",") if t.strip()]
        return {"tags": tags}
    return {}


def resolve_audience(
    db: Session, rules: dict
) -> tuple[list[Contact], dict[str, int]]:
    """Audience = subscribed + not suppressed + rules match.
    Returns (audience, excluded counts among rule-matching contacts)."""
    contacts = db.scalars(select(Contact)).all()
    suppressed = {s.email for s in db.scalars(select(Suppression)).all()}
    audience: list[Contact] = []
    excluded = {"unsubscribed": 0, "suppressed": 0}
    for contact in contacts:
        # Consent is enforced separately so excluded counts are meaningful;
        # a rules.consent_status filter still applies via _matches_rules on a
        # copy without it.
        rules_no_consent = {k: v for k, v in rules.items() if k != "consent_status"}
        if not _matches_rules(contact, rules_no_consent):
            continue
        if contact.email in suppressed:
            excluded["suppressed"] += 1
            continue
        if contact.consent_status != "subscribed":
            excluded["unsubscribed"] += 1
            continue
        if rules.get("consent_status") and contact.consent_status != rules["consent_status"]:
            excluded["unsubscribed"] += 1
            continue
        audience.append(contact)
    return audience, excluded


# ---------------------------------------------------------------------------
# Senders (SMTP / SES / Brevo / console) behind one interface
# ---------------------------------------------------------------------------

class SendError(Exception):
    pass


def _message_id_header(from_email: str) -> str:
    domain = from_email.split("@")[-1] if "@" in from_email else "localhost"
    return f"<{uuid.uuid4().hex}@{domain}>"


def _build_mime(message: Message, from_name: str) -> EmailMessage:
    mime = EmailMessage()
    mime["From"] = formataddr((from_name or "", message.from_email))
    mime["To"] = message.to_email
    mime["Subject"] = message.subject or ""
    mime["Message-ID"] = message.provider_message_id or _message_id_header(message.from_email)
    if message.in_reply_to:
        mime["In-Reply-To"] = message.in_reply_to
    if message.references:
        mime["References"] = message.references
    unsub = unsubscribe_url(message.to_email)
    mime["List-Unsubscribe"] = f"<{unsub}>"
    mime["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    mime.set_content(message.body_text or html_to_text(message.body_html) or " ")
    if message.body_html:
        mime.add_alternative(message.body_html, subtype="html")
    return mime


def deliver(message: Message, from_name: str = "",
            provider: Optional[str] = None) -> str:
    """Deliver via the selected transport (SMTP or provider API call);
    returns provider message id. Raises SendError on failure."""
    cfg = get_settings()
    provider = (provider or cfg.email_provider).strip().lower()
    if not message.provider_message_id:
        message.provider_message_id = _message_id_header(message.from_email)

    if provider == "console":
        log_json("console_send", to=message.to_email, subject=message.subject,
                 message_id=message.provider_message_id)
        return message.provider_message_id

    if provider == "smtp":
        if not cfg.smtp_host:
            raise SendError(
                "SMTP is not configured: set SMTP_HOST (and SMTP_USER/SMTP_PASSWORD) "
                "or set EMAIL_PROVIDER=console for local testing."
            )
        mime = _build_mime(message, from_name)
        try:
            smtp_cls = smtplib.SMTP_SSL if cfg.smtp_use_ssl else smtplib.SMTP
            with smtp_cls(cfg.smtp_host, cfg.smtp_port, timeout=30) as server:
                if cfg.smtp_use_tls and not cfg.smtp_use_ssl:
                    server.starttls()
                if cfg.smtp_user:
                    server.login(cfg.smtp_user, cfg.smtp_password)
                server.send_message(mime)
        except Exception as exc:
            raise SendError(f"SMTP send failed: {exc}") from exc
        return message.provider_message_id

    if provider == "ses":
        if not cfg.ses_region:
            raise SendError("SES is not configured: set SES_REGION and AWS credentials.")
        try:
            import boto3  # lazy: only needed for SES

            kwargs: dict[str, Any] = {"region_name": cfg.ses_region}
            if cfg.aws_access_key_id:
                kwargs["aws_access_key_id"] = cfg.aws_access_key_id
                kwargs["aws_secret_access_key"] = cfg.aws_secret_access_key
            client = boto3.client("ses", **kwargs)
            mime = _build_mime(message, from_name)
            resp = client.send_raw_email(
                Source=message.from_email,
                Destinations=[message.to_email],
                RawMessage={"Data": mime.as_bytes()},
            )
            return resp.get("MessageId") or message.provider_message_id
        except SendError:
            raise
        except Exception as exc:
            raise SendError(f"SES send failed: {exc}") from exc

    if provider == "brevo":
        if not cfg.brevo_api_key:
            raise SendError("Brevo is not configured: set BREVO_API_KEY.")
        payload = {
            "sender": {"email": message.from_email, "name": from_name or message.from_email},
            "to": [{"email": message.to_email}],
            "subject": message.subject or "",
            "textContent": message.body_text or html_to_text(message.body_html),
            "headers": {
                "List-Unsubscribe": f"<{unsubscribe_url(message.to_email)}>",
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                **({"In-Reply-To": message.in_reply_to} if message.in_reply_to else {}),
                **({"References": message.references} if message.references else {}),
            },
        }
        if message.body_html:
            payload["htmlContent"] = message.body_html
        try:
            resp = httpx.post(
                "https://api.brevo.com/v3/smtp/email",
                json=payload,
                headers={"api-key": cfg.brevo_api_key, "content-type": "application/json"},
                timeout=30,
            )
            resp.raise_for_status()
            return resp.json().get("messageId") or message.provider_message_id
        except Exception as exc:
            raise SendError(f"Brevo send failed: {exc}") from exc

    raise SendError(f"Unknown EMAIL_PROVIDER '{provider}' (use smtp|ses|brevo|console).")


def _rate_limited(db: Session) -> bool:
    limit = send_rate_per_minute(db)
    if limit <= 0:
        return False
    since = utcnow() - timedelta(minutes=1)
    sent = db.scalar(
        select(func.count(Message.id)).where(
            Message.direction == "out",
            Message.status.in_(["sent", "delivered"]),
            Message.updated_at >= since,
        )
    ) or 0
    return sent >= limit


def send_message(
    db: Session,
    *,
    to_email: str,
    subject: str,
    body_text: str = "",
    body_html: str = "",
    from_email: str = "",
    from_name: str = "",
    contact: Optional[Contact] = None,
    conversation_id: Optional[int] = None,
    campaign_id: Optional[int] = None,
    step_id: Optional[int] = None,
    idempotency_key: Optional[str] = None,
    in_reply_to: Optional[str] = None,
    references: Optional[str] = None,
    marketing: bool = True,
    existing: Optional[Message] = None,
    actor: str = "system",
) -> Message:
    """Create (or reuse) an outbound message and attempt delivery.

    - Idempotency: an existing message with the same key is returned as-is
      and never re-sent (unless it is a draft/pending being approved, passed
      via ``existing``).
    - Suppression is absolute: suppressed recipients get status=failed with
      an explanatory error and nothing is delivered.
    - Rate limit exceeded -> status stays queued for a later tick.
    """
    to_email = normalize_email(to_email)
    if existing is None and idempotency_key:
        found = db.scalar(
            select(Message).where(Message.idempotency_key == idempotency_key)
        )
        if found is not None:
            return found

    cfg = get_settings()
    if not from_email:
        from_email = get_setting(db, "sender_email", "") or cfg.smtp_user or "no-reply@example.com"
    if not from_name:
        from_name = get_setting(db, "sender_name", "")

    if existing is not None:
        message = existing
        message.from_email = message.from_email or from_email
        message.to_email = to_email or message.to_email
        if subject:
            message.subject = subject
        if body_text:
            message.body_text = body_text
        if body_html:
            message.body_html = body_html
    else:
        message = Message(
            conversation_id=conversation_id,
            contact_id=contact.id if contact else None,
            direction="out",
            from_email=from_email,
            to_email=to_email,
            subject=subject,
            body_text=body_text,
            body_html=body_html,
            status="queued",
            idempotency_key=idempotency_key,
            campaign_id=campaign_id,
            step_id=step_id,
            in_reply_to=in_reply_to,
            references=references,
        )
        db.add(message)
    if not message.provider_message_id:
        message.provider_message_id = _message_id_header(message.from_email)
    db.flush()  # need id for tracking links

    if is_suppressed(db, message.to_email):
        message.status = "failed"
        message.error = "Recipient is suppressed; send blocked."
        audit(db, actor, "send_blocked_suppressed", f"message:{message.id}",
              {"to": message.to_email})
        db.commit()
        return message

    if _rate_limited(db):
        message.status = "queued"
        message.error = "Rate limit reached; queued for later delivery."
        db.commit()
        return message

    if marketing:
        append_unsubscribe_footer(message)
    apply_tracking(db, message)
    try:
        provider_id = deliver(message, from_name=from_name,
                              provider=email_provider(db))
        message.provider_message_id = provider_id
        message.status = "sent"
        message.error = None
    except SendError as exc:
        message.status = "failed"
        message.error = str(exc)
    audit(db, actor, "send", f"message:{message.id}",
          {"to": message.to_email, "status": message.status, "campaign_id": campaign_id})
    db.commit()
    db.refresh(message)
    return message


# ---------------------------------------------------------------------------
# Campaigns & sequences
# ---------------------------------------------------------------------------

def campaign_stats(db: Session, campaign_id: int) -> dict:
    msgs = db.scalars(
        select(Message).where(
            Message.campaign_id == campaign_id, Message.direction == "out"
        )
    ).all()
    sent = sum(1 for m in msgs if m.status in {"sent", "delivered", "bounced"})
    delivered = sum(1 for m in msgs if m.status == "delivered")
    bounced = sum(1 for m in msgs if m.status == "bounced")
    failed = sum(1 for m in msgs if m.status == "failed")
    recipients = db.scalar(
        select(func.count(CampaignRecipient.id)).where(
            CampaignRecipient.campaign_id == campaign_id
        )
    ) or 0
    msg_ids = [m.id for m in msgs]
    opens = clicks = unsubscribed = 0
    if msg_ids:
        opens = db.scalar(select(func.count(Event.id)).where(
            Event.message_id.in_(msg_ids), Event.type == "open")) or 0
        clicks = db.scalar(select(func.count(Event.id)).where(
            Event.message_id.in_(msg_ids), Event.type == "click")) or 0
        unsubscribed = db.scalar(select(func.count(Event.id)).where(
            Event.message_id.in_(msg_ids), Event.type == "unsubscribe")) or 0
    # Replies: inbound messages in conversations that contain a campaign msg,
    # plus recipients marked replied.
    conv_ids = {m.conversation_id for m in msgs if m.conversation_id}
    replies = 0
    if conv_ids:
        replies = db.scalar(select(func.count(Message.id)).where(
            Message.conversation_id.in_(conv_ids), Message.direction == "in")) or 0
    replied_recipients = db.scalar(
        select(func.count(CampaignRecipient.id)).where(
            CampaignRecipient.campaign_id == campaign_id,
            CampaignRecipient.status == "replied",
        )
    ) or 0
    replies = max(replies, replied_recipients)
    return {
        "recipients": recipients,
        "sent": sent,
        "delivered": delivered,
        "bounced": bounced,
        "failed": failed,
        "replies": replies,
        "unsubscribed": unsubscribed,
        "opens": opens,
        "clicks": clicks,
        "reply_rate": round(replies / sent, 4) if sent else 0.0,
        "delivery_rate": round(delivered / sent, 4) if sent else 0.0,
        "bounce_rate": round(bounced / sent, 4) if sent else 0.0,
        "open_rate": round(opens / sent, 4) if sent else 0.0,
        "click_rate": round(clicks / sent, 4) if sent else 0.0,
    }


def launch_campaign(db: Session, campaign: Campaign, actor: str = "system") -> Campaign:
    """Materialize recipients from the audience (idempotent) and set status.
    Sending of due steps happens in sequence_tick / send_campaign_batch."""
    audience, _ = resolve_audience(db, campaign_rules(campaign, db))
    existing = {
        r.contact_id
        for r in db.scalars(
            select(CampaignRecipient).where(CampaignRecipient.campaign_id == campaign.id)
        ).all()
    }
    first_delay = campaign.steps[0].delay_hours if campaign.steps else 0
    start = campaign.scheduled_at or utcnow()
    for contact in audience:
        if contact.id in existing:
            continue
        db.add(
            CampaignRecipient(
                campaign_id=campaign.id,
                contact_id=contact.id,
                current_step=-1,
                status="pending",
                next_send_at=start + timedelta(hours=float(first_delay or 0)),
            )
        )
    if campaign.scheduled_at and campaign.scheduled_at > utcnow():
        campaign.status = "scheduled"
    else:
        campaign.status = "sending"
    audit(db, actor, "campaign_launch", f"campaign:{campaign.id}",
          {"audience": len(audience), "status": campaign.status})
    db.commit()
    db.refresh(campaign)
    return campaign


def _condition_holds(db: Session, campaign: Campaign, recipient: CampaignRecipient,
                     step: CampaignStep) -> Optional[bool]:
    """True = send, False = skip/stop, None = not yet (defer)."""
    condition = step.condition or "always"
    if condition == "always":
        return True
    contact = db.get(Contact, recipient.contact_id)
    if condition == "no_reply":
        replied = db.scalar(
            select(func.count(Message.id)).where(
                Message.contact_id == recipient.contact_id,
                Message.direction == "in",
            )
        ) or 0
        # Only replies after the campaign first mailed this contact count.
        first_sent = db.scalar(
            select(func.min(Message.created_at)).where(
                Message.campaign_id == campaign.id,
                Message.contact_id == recipient.contact_id,
                Message.direction == "out",
            )
        )
        if first_sent is None:
            return True
        replied_after = db.scalar(
            select(func.count(Message.id)).where(
                Message.contact_id == recipient.contact_id,
                Message.direction == "in",
                Message.created_at >= first_sent,
            )
        ) or 0
        return replied_after == 0
    msg_ids = [
        m.id
        for m in db.scalars(
            select(Message).where(
                Message.campaign_id == campaign.id,
                Message.contact_id == recipient.contact_id,
                Message.direction == "out",
            )
        ).all()
    ]
    if not msg_ids:
        return condition == "not_opened"
    opens = db.scalar(select(func.count(Event.id)).where(
        Event.message_id.in_(msg_ids), Event.type == "open")) or 0
    clicks = db.scalar(select(func.count(Event.id)).where(
        Event.message_id.in_(msg_ids), Event.type == "click")) or 0
    if condition == "opened":
        return opens > 0
    if condition == "not_opened":
        return opens == 0
    if condition == "clicked":
        return clicks > 0
    return True


def send_campaign_step(db: Session, campaign: Campaign,
                       recipient: CampaignRecipient, step: CampaignStep) -> Optional[Message]:
    contact = db.get(Contact, recipient.contact_id)
    if contact is None:
        recipient.status = "stopped"
        db.commit()
        return None
    if contact.consent_status != "subscribed" or is_suppressed(db, contact.email):
        recipient.status = "stopped"
        recipient.next_send_at = None
        db.commit()
        return None
    message = send_message(
        db,
        to_email=contact.email,
        subject=personalize(step.subject, contact),
        body_text=personalize(step.body_text, contact),
        body_html=personalize(step.body_html, contact),
        from_email=campaign.from_email,
        from_name=campaign.from_name,
        contact=contact,
        campaign_id=campaign.id,
        step_id=step.id,
        idempotency_key=f"campaign:{campaign.id}:contact:{contact.id}:step:{step.id}",
        marketing=True,
        actor="system",
    )
    if message.status == "queued":
        # Rate limited: retry on a later tick, do not advance.
        recipient.next_send_at = utcnow() + timedelta(minutes=1)
        db.commit()
        return message
    recipient.current_step = step.position
    next_steps = [s for s in campaign.steps if s.position > step.position]
    if next_steps:
        nxt = next_steps[0]
        recipient.status = "sent"
        recipient.next_send_at = utcnow() + timedelta(hours=float(nxt.delay_hours or 0))
    else:
        recipient.status = "completed"
        recipient.next_send_at = None
    db.commit()
    return message


def sequence_tick(db: Session, campaign_id: Optional[int] = None) -> dict:
    """Send all due steps for sending campaigns. Safe to run repeatedly:
    idempotency keys + recipient state make re-runs no-ops."""
    now = utcnow()
    # Promote due scheduled campaigns.
    scheduled = db.scalars(
        select(Campaign).where(Campaign.status == "scheduled")
    ).all()
    for campaign in scheduled:
        if campaign.scheduled_at and campaign.scheduled_at <= now:
            campaign.status = "sending"
    db.commit()

    query = select(Campaign).where(Campaign.status == "sending")
    if campaign_id:
        query = query.where(Campaign.id == campaign_id)
    campaigns = db.scalars(query).all()
    sent = skipped = 0
    for campaign in campaigns:
        if not campaign.steps:
            continue
        due = db.scalars(
            select(CampaignRecipient).where(
                CampaignRecipient.campaign_id == campaign.id,
                CampaignRecipient.status.in_(["pending", "sent"]),
                (CampaignRecipient.next_send_at.is_(None))
                | (CampaignRecipient.next_send_at <= now),
            )
        ).all()
        for recipient in due:
            next_steps = [s for s in campaign.steps if s.position > recipient.current_step]
            if not next_steps:
                recipient.status = "completed"
                recipient.next_send_at = None
                db.commit()
                continue
            step = next_steps[0]
            holds = _condition_holds(db, campaign, recipient, step)
            if holds is False:
                if step.condition == "no_reply":
                    recipient.status = "replied"
                    recipient.next_send_at = None
                else:
                    # Skip this step, advance to the following one.
                    recipient.current_step = step.position
                    following = [s for s in campaign.steps if s.position > step.position]
                    if following:
                        recipient.next_send_at = now + timedelta(
                            hours=float(following[0].delay_hours or 0))
                    else:
                        recipient.status = "completed"
                        recipient.next_send_at = None
                skipped += 1
                db.commit()
                continue
            message = send_campaign_step(db, campaign, recipient, step)
            if message is not None and message.status in {"sent", "delivered"}:
                sent += 1
        # Campaign completion: no active recipients left.
        active = db.scalar(
            select(func.count(CampaignRecipient.id)).where(
                CampaignRecipient.campaign_id == campaign.id,
                CampaignRecipient.status.in_(["pending", "sent"]),
            )
        ) or 0
        total = db.scalar(
            select(func.count(CampaignRecipient.id)).where(
                CampaignRecipient.campaign_id == campaign.id
            )
        ) or 0
        if total > 0 and active == 0 and campaign.status == "sending":
            campaign.status = "completed"
            audit(db, "system", "campaign_completed", f"campaign:{campaign.id}", {})
            db.commit()
    return {"sent": sent, "skipped": skipped}


def mark_contact_replied(db: Session, contact_id: int) -> None:
    """A reply stops no_reply sequences immediately (recipient -> replied
    for campaigns whose remaining steps are conditional on no reply; other
    sequences are stopped too — a human/AI conversation takes over)."""
    recipients = db.scalars(
        select(CampaignRecipient).where(
            CampaignRecipient.contact_id == contact_id,
            CampaignRecipient.status.in_(["pending", "sent"]),
        )
    ).all()
    for r in recipients:
        r.status = "replied"
        r.next_send_at = None


# ---------------------------------------------------------------------------
# Inbound processing & threading
# ---------------------------------------------------------------------------

AUTO_REPLY_MARKERS = (
    "out of office", "out-of-office", "automatic reply", "auto-reply",
    "auto reply", "autoreply", "on vacation", "away from my email",
    "delivery status notification", "undeliverable", "mail delivery failed",
)


def is_auto_reply(subject: str, body_text: str) -> bool:
    haystack = f"{subject}\n{body_text[:500]}".lower()
    return any(marker in haystack for marker in AUTO_REPLY_MARKERS)


def normalize_subject(subject: str) -> str:
    s = (subject or "").strip()
    while True:
        lowered = s.lower()
        stripped = re.sub(r"^(re|fwd|fw)\s*:\s*", "", lowered)
        if stripped == lowered:
            return stripped.strip()
        s = stripped


def _find_conversation(db: Session, contact: Optional[Contact], subject: str,
                       in_reply_to: Optional[str], references: Optional[str]) -> Optional[Conversation]:
    ref_ids = []
    if in_reply_to:
        ref_ids.append(in_reply_to.strip())
    if references:
        ref_ids.extend(references.split())
    for ref in ref_ids:
        parent = db.scalar(
            select(Message).where(Message.provider_message_id == ref)
        )
        if parent is not None and parent.conversation_id:
            return db.get(Conversation, parent.conversation_id)
        if parent is not None:
            # Campaign mail has no conversation yet; create one anchored to it.
            conv = Conversation(
                contact_id=parent.contact_id or (contact.id if contact else None),
                subject=parent.subject or subject,
                status="open",
            )
            db.add(conv)
            db.flush()
            parent.conversation_id = conv.id
            return conv
    if contact is not None:
        normalized = normalize_subject(subject)
        if normalized:
            for conv in db.scalars(
                select(Conversation).where(Conversation.contact_id == contact.id)
            ).all():
                if normalize_subject(conv.subject) == normalized and conv.status != "closed":
                    return conv
    return None


def process_inbound(
    db: Session,
    *,
    from_email: str,
    from_name: str = "",
    to_email: str = "",
    subject: str = "",
    body_text: str = "",
    body_html: str = "",
    message_id: Optional[str] = None,
    in_reply_to: Optional[str] = None,
    references: Optional[str] = None,
    run_agent: bool = True,
) -> dict:
    """Store + thread an inbound message, then run the AI agent (unless
    auto-reply). Dedupe by provider Message-ID."""
    from_email = normalize_email(from_email)
    if message_id:
        existing = db.scalar(
            select(Message).where(
                Message.provider_message_id == message_id, Message.direction == "in"
            )
        )
        if existing is not None:
            return {"conversation_id": existing.conversation_id,
                    "message_id": existing.id, "decision": None, "duplicate": True}

    contact = db.scalar(select(Contact).where(Contact.email == from_email))
    if contact is None:
        contact = Contact(
            email=from_email, name=from_name or "", consent_status="pending",
            source="inbound",
        )
        db.add(contact)
        db.flush()
    elif from_name and not contact.name:
        contact.name = from_name
    contact.last_engaged_at = utcnow()

    conversation = _find_conversation(db, contact, subject, in_reply_to, references)
    if conversation is None:
        conversation = Conversation(contact_id=contact.id, subject=subject or "(no subject)",
                                    status="open")
        db.add(conversation)
        db.flush()

    message = Message(
        conversation_id=conversation.id,
        contact_id=contact.id,
        direction="in",
        from_email=from_email,
        to_email=normalize_email(to_email) if to_email else get_setting(db, "sender_email", ""),
        subject=subject or "",
        body_text=body_text or html_to_text(body_html),
        body_html=sanitize_html(body_html) if body_html else "",
        provider_message_id=message_id,
        in_reply_to=in_reply_to,
        references=references,
        status="received",
    )
    db.add(message)
    mark_contact_replied(db, contact.id)
    audit(db, "system", "inbound_received", f"message:{message.id if message.id else ''}",
          {"from": from_email, "conversation_id": conversation.id})
    db.commit()
    db.refresh(message)
    db.refresh(conversation)

    decision_info = None
    if is_auto_reply(subject, message.body_text):
        audit(db, "system", "auto_reply_ignored", f"message:{message.id}", {})
        db.commit()
        return {"conversation_id": conversation.id, "message_id": message.id,
                "decision": None, "auto_reply": True}
    if run_agent:
        from . import ai_agent  # lazy: avoids circular import

        decision = ai_agent.run_agent(db, message.id)
        if decision is not None:
            decision_info = {"intent": decision.intent, "action": decision.action,
                             "confidence": decision.confidence, "id": decision.id}
    return {"conversation_id": conversation.id, "message_id": message.id,
            "decision": decision_info}


# ---------------------------------------------------------------------------
# Provider webhooks (delivery / bounce / complaint / open / click / unsub)
# ---------------------------------------------------------------------------

def _normalize_webhook(provider: str, payload: Any) -> list[dict]:
    """Best-effort normalization of SES SNS, Brevo and generic shapes into
    [{type, message_id, email, hard}]"""
    events: list[dict] = []
    if not isinstance(payload, dict):
        return events

    # SES via SNS: {"Type":"Notification","Message":"{...json...}"}
    if payload.get("Type") == "Notification" and isinstance(payload.get("Message"), str):
        try:
            inner = json.loads(payload["Message"])
            return _normalize_webhook("ses", inner)
        except Exception:
            return events

    # SES event: {"eventType"|"notificationType": "Bounce", "mail": {...}, "bounce": {...}}
    ses_type = payload.get("eventType") or payload.get("notificationType")
    if ses_type and isinstance(payload.get("mail"), dict):
        mail = payload["mail"]
        mapping = {"Delivery": "delivered", "Bounce": "bounce",
                   "Complaint": "complaint", "Open": "open", "Click": "click"}
        etype = mapping.get(str(ses_type).capitalize())
        if etype:
            hard = False
            recipients = mail.get("destination") or []
            detail = payload.get(str(ses_type).lower()) or {}
            if isinstance(detail, dict):
                if detail.get("bounceType") == "Permanent":
                    hard = True
                recips = detail.get("bouncedRecipients") or detail.get("complainedRecipients") or []
                if recips:
                    recipients = [r.get("emailAddress", "") for r in recips]
            for email in recipients or [""]:
                events.append({"type": etype, "message_id": mail.get("messageId"),
                               "email": email, "hard": hard})
            return events

    # Brevo: {"event":"hard_bounce"|"delivered"|..., "email":..., "message-id":...}
    brevo_event = payload.get("event")
    if brevo_event and ("message-id" in payload or provider == "brevo"):
        mapping = {
            "delivered": ("delivered", False), "hard_bounce": ("bounce", True),
            "soft_bounce": ("bounce", False), "blocked": ("bounce", False),
            "spam": ("complaint", True), "complaint": ("complaint", True),
            "opened": ("open", False), "unique_opened": ("open", False),
            "click": ("click", False), "unsubscribed": ("unsubscribe", True),
            "invalid_email": ("bounce", True), "error": ("bounce", False),
        }
        if brevo_event in mapping:
            etype, hard = mapping[brevo_event]
            events.append({"type": etype,
                           "message_id": payload.get("message-id") or payload.get("message_id"),
                           "email": payload.get("email", ""), "hard": hard})
            return events

    # Generic: {type|event_type, message_id|provider_message_id, email, hard?}
    raw_type = str(payload.get("type") or payload.get("event_type") or "").lower()
    mapping = {
        "delivered": "delivered", "delivery": "delivered",
        "bounce": "bounce", "bounced": "bounce", "hard_bounce": "bounce",
        "soft_bounce": "bounce", "complaint": "complaint", "spam": "complaint",
        "open": "open", "opened": "open", "click": "click", "clicked": "click",
        "unsubscribe": "unsubscribe", "unsubscribed": "unsubscribe",
    }
    if raw_type in mapping:
        bounce_kind = str(payload.get("bounce_type") or payload.get("bounceType") or "").lower()
        hard = (bool(payload.get("hard")) or raw_type == "hard_bounce"
                or bounce_kind in {"hard", "permanent", "hard_bounce"})
        events.append({
            "type": mapping[raw_type],
            "message_id": payload.get("message_id") or payload.get("provider_message_id"),
            "email": payload.get("email") or payload.get("to_email") or "",
            "hard": hard,
        })
    return events


def process_webhook(db: Session, provider: str, payload: Any) -> int:
    processed = 0
    for ev in _normalize_webhook(provider, payload):
        message = None
        if ev.get("message_id"):
            message = db.scalar(
                select(Message).where(Message.provider_message_id == str(ev["message_id"]))
            )
            if message is None:
                # Our Message-ID header may be stored with <> while providers
                # report the bare id (SES) — try both forms.
                bare = str(ev["message_id"]).strip("<>")
                message = db.scalar(
                    select(Message).where(Message.provider_message_id == f"<{bare}>")
                )
        email = normalize_email(ev.get("email") or (message.to_email if message else ""))
        if message is None and email:
            # Providers sometimes report only the recipient: match the most
            # recent outbound message to that address.
            message = db.scalar(
                select(Message).where(Message.to_email == email,
                                      Message.direction == "out")
                .order_by(Message.id.desc()))
        db.add(Event(message_id=message.id if message else None, email=email,
                     type=ev["type"], meta={"provider": provider, "hard": ev.get("hard", False)}))
        if message is not None:
            if ev["type"] == "delivered" and message.status in {"sent", "queued"}:
                message.status = "delivered"
            elif ev["type"] == "bounce":
                message.status = "bounced"
        if email:
            if ev["type"] == "bounce" and ev.get("hard"):
                suppress(db, email, "hard_bounce")
            elif ev["type"] == "complaint":
                suppress(db, email, "complaint")
            elif ev["type"] == "unsubscribe":
                suppress(db, email, "unsubscribe")
                contact = db.scalar(select(Contact).where(Contact.email == email))
                if contact is not None:
                    contact.consent_status = "unsubscribed"
        audit(db, "system", f"webhook_{ev['type']}", f"message:{message.id if message else ''}",
              {"email": email, "provider": provider})
        processed += 1
    db.commit()
    return processed


def perform_unsubscribe(db: Session, email: str, actor: str = "system") -> None:
    email = normalize_email(email)
    suppress(db, email, "unsubscribe", actor=actor)
    contact = db.scalar(select(Contact).where(Contact.email == email))
    if contact is not None:
        contact.consent_status = "unsubscribed"
    db.add(Event(message_id=None, email=email, type="unsubscribe", meta={"via": actor}))
    audit(db, actor, "unsubscribe", f"contact:{email}", {})
    db.commit()


# ---------------------------------------------------------------------------
# Contact import / export
# ---------------------------------------------------------------------------

KNOWN_IMPORT_COLUMNS = {"email", "name", "company", "phone", "tags", "consent_status"}


def import_contacts(db: Session, filename: str, content: bytes,
                    filter_personal: bool = True,
                    filter_pseudo: bool = True) -> dict:
    """CSV/XLSX import. Dedupe by normalized email (update existing),
    validate format, extra columns -> custom_fields. Suppressed addresses
    are imported but stay suppressed (suppression list is separate).

    Quality filter (both on by default, toggleable per import):
    filter_personal drops free-mailbox domains (Yahoo, Outlook, Gmail...);
    filter_pseudo drops disposable domains and pseudo/placeholder
    addresses (test@, fake@, example.com, typo domains...). Filtered rows
    are counted with reasons in the report — never silently dropped, and
    an existing contact is never deleted by a filtered row."""
    rows: list[dict] = []
    if filename.lower().endswith((".xlsx", ".xls")):
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
        sheet = wb.active
        iterator = sheet.iter_rows(values_only=True)
        header = [str(h).strip().lower() if h is not None else "" for h in next(iterator, [])]
        for values in iterator:
            rows.append({header[i]: ("" if v is None else str(v)) for i, v in enumerate(values)
                         if i < len(header) and header[i]})
    else:
        text = content.decode("utf-8-sig", errors="replace")
        reader = csv.DictReader(io.StringIO(text))
        for raw in reader:
            rows.append({(k or "").strip().lower(): (v or "") for k, v in raw.items() if k})

    added = updated = skipped = invalid = 0
    filtered = filtered_personal = filtered_pseudo = 0
    errors: list[dict] = []
    filtered_rows: list[dict] = []
    for idx, row in enumerate(rows):
        row_no = idx + 2  # header is row 1
        email = normalize_email(str(row.get("email", "")))
        if not email:
            skipped += 1
            continue
        if not valid_email(email):
            invalid += 1
            errors.append({"row": row_no, "error": f"Invalid email: {email}"})
            continue
        category, reason = classify_email(email)
        if (category == "personal" and filter_personal) or (
                category in {"pseudo", "disposable"} and filter_pseudo):
            filtered += 1
            if category == "personal":
                filtered_personal += 1
            else:
                filtered_pseudo += 1
            if len(filtered_rows) < 100:
                filtered_rows.append({"row": row_no, "email": email,
                                      "category": category, "reason": reason})
            continue
        tags = [t.strip() for t in re.split(r"[;,]", str(row.get("tags", ""))) if t.strip()]
        consent = str(row.get("consent_status", "")).strip().lower()
        if consent not in CONSENT_STATUSES:
            consent = "subscribed"
        custom = {k: v for k, v in row.items()
                  if k not in KNOWN_IMPORT_COLUMNS and str(v).strip() != ""}
        existing = db.scalar(select(Contact).where(Contact.email == email))
        if existing is None:
            db.add(Contact(
                email=email,
                name=str(row.get("name", "")).strip(),
                company=str(row.get("company", "")).strip(),
                phone=str(row.get("phone", "")).strip(),
                tags=tags,
                custom_fields=custom,
                consent_status=consent,
                source="import",
            ))
            added += 1
        else:
            if str(row.get("name", "")).strip():
                existing.name = str(row["name"]).strip()
            if str(row.get("company", "")).strip():
                existing.company = str(row["company"]).strip()
            if str(row.get("phone", "")).strip():
                existing.phone = str(row["phone"]).strip()
            if tags:
                existing.tags = sorted(set(existing.tags or []) | set(tags))
            if custom:
                merged = dict(existing.custom_fields or {})
                merged.update(custom)
                existing.custom_fields = merged
            # Never resurrect an unsubscribed contact via import.
            if existing.consent_status != "unsubscribed":
                existing.consent_status = consent
            updated += 1
        db.flush()
    db.commit()
    report = {"added": added, "updated": updated, "skipped": skipped,
              "invalid": invalid, "errors": errors,
              "filtered": filtered, "filtered_personal": filtered_personal,
              "filtered_pseudo": filtered_pseudo,
              "filtered_rows": filtered_rows,
              "filter_personal": filter_personal,
              "filter_pseudo": filter_pseudo}
    audit(db, "system", "contacts_import", "contacts",
          {k: report[k] for k in ("added", "updated", "invalid", "skipped",
                                  "filtered", "filtered_personal",
                                  "filtered_pseudo")})
    db.commit()
    return report


def export_contacts_csv(db: Session) -> str:
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["email", "name", "company", "phone", "tags",
                     "consent_status", "source", "converted", "created_at"])
    for c in db.scalars(select(Contact).order_by(Contact.id)).all():
        writer.writerow([c.email, c.name, c.company, c.phone,
                         ";".join(c.tags or []), c.consent_status, c.source,
                         str(c.converted).lower(),
                         c.created_at.isoformat() if c.created_at else ""])
    return output.getvalue()


# ---------------------------------------------------------------------------
# Analytics
# ---------------------------------------------------------------------------

def _series(db: Session, days: int) -> list[dict]:
    today = utcnow().date()
    buckets = {
        (today - timedelta(days=i)).isoformat(): {
            "date": (today - timedelta(days=i)).isoformat(),
            "sent": 0, "delivered": 0, "bounced": 0, "replies": 0, "unsubscribes": 0,
        }
        for i in range(days - 1, -1, -1)
    }
    since = datetime.combine(today - timedelta(days=days - 1), datetime.min.time())
    for m in db.scalars(select(Message).where(Message.created_at >= since)).all():
        key = m.created_at.date().isoformat()
        if key not in buckets:
            continue
        if m.direction == "out" and m.status in {"sent", "delivered", "bounced"}:
            buckets[key]["sent"] += 1
            if m.status == "delivered":
                buckets[key]["delivered"] += 1
            if m.status == "bounced":
                buckets[key]["bounced"] += 1
        elif m.direction == "in":
            buckets[key]["replies"] += 1
    for e in db.scalars(
        select(Event).where(Event.created_at >= since, Event.type == "unsubscribe")
    ).all():
        key = e.created_at.date().isoformat()
        if key in buckets:
            buckets[key]["unsubscribes"] += 1
    return list(buckets.values())


def analytics(db: Session, days: int = 30) -> dict:
    out = db.scalars(select(Message).where(Message.direction == "out")).all()
    inbound = db.scalars(select(Message).where(Message.direction == "in")).all()
    sent = sum(1 for m in out if m.status in {"sent", "delivered", "bounced"})
    delivered = sum(1 for m in out if m.status == "delivered")
    bounced = sum(1 for m in out if m.status == "bounced")
    failed = sum(1 for m in out if m.status == "failed")
    replies = len(inbound)
    positive = sum(1 for m in inbound if m.intent == "interested")
    conversions = db.scalar(
        select(func.count(Contact.id)).where(Contact.converted.is_(True))) or 0
    unsubscribes = db.scalar(
        select(func.count(Event.id)).where(Event.type == "unsubscribe")) or 0
    complaints = db.scalar(
        select(func.count(Event.id)).where(Event.type == "complaint")) or 0
    opens = db.scalar(select(func.count(Event.id)).where(Event.type == "open")) or 0
    clicks = db.scalar(select(func.count(Event.id)).where(Event.type == "click")) or 0

    decisions = db.scalars(select(AIDecision)).all()
    auto_sent = sum(1 for d in decisions if d.action == "sent")
    escalated = sum(1 for d in decisions if d.action == "escalated")
    approved = sum(1 for d in decisions if d.human_feedback == "approved")
    edited = sum(1 for d in decisions if d.human_feedback == "edited")
    rejected = sum(1 for d in decisions if d.human_feedback == "rejected")
    reviewed = approved + edited + rejected

    def rate(n: int, d: int) -> float:
        return round(n / d, 4) if d else 0.0

    campaigns = []
    for campaign in db.scalars(select(Campaign).order_by(Campaign.id.desc())).all():
        stats = campaign_stats(db, campaign.id)
        campaigns.append({
            "id": campaign.id, "name": campaign.name, "status": campaign.status,
            "sent": stats["sent"], "delivered": stats["delivered"],
            "bounced": stats["bounced"], "replies": stats["replies"],
            "reply_rate": stats["reply_rate"],
        })
    return {
        "totals": {
            "sent": sent, "delivered": delivered, "bounced": bounced,
            "failed": failed, "replies": replies, "positive_replies": positive,
            "conversions": conversions, "unsubscribes": unsubscribes,
            "complaints": complaints, "opens": opens, "clicks": clicks,
        },
        "rates": {
            "delivery_rate": rate(delivered, sent),
            "bounce_rate": rate(bounced, sent),
            "reply_rate": rate(replies, sent),
            "conversion_rate": rate(conversions, sent),
            "unsubscribe_rate": rate(unsubscribes, sent),
            "complaint_rate": rate(complaints, sent),
        },
        "series": _series(db, days),
        "campaigns": campaigns,
        "ai": {
            "decisions": len(decisions),
            "auto_sent": auto_sent,
            "approved": approved,
            "edited": edited,
            "rejected": rejected,
            "escalated": escalated,
            "escalation_rate": rate(escalated, len(decisions)),
            "accuracy_proxy": rate(approved + edited, reviewed),
        },
    }


# ---------------------------------------------------------------------------
# Zoho CRM (OAuth refresh-token flow, DC-aware)
# ---------------------------------------------------------------------------

class ZohoClient:
    def __init__(self):
        cfg = get_settings()
        self.cfg = cfg
        self.dc = cfg.zoho_dc or "com"

    @property
    def configured(self) -> bool:
        c = self.cfg
        return bool(c.zoho_client_id and c.zoho_client_secret and c.zoho_refresh_token)

    def access_token(self) -> str:
        resp = httpx.post(
            f"https://accounts.zoho.{self.dc}/oauth/v2/token",
            data={
                "refresh_token": self.cfg.zoho_refresh_token,
                "client_id": self.cfg.zoho_client_id,
                "client_secret": self.cfg.zoho_client_secret,
                "grant_type": "refresh_token",
            },
            timeout=30,
        )
        resp.raise_for_status()
        token = resp.json().get("access_token")
        if not token:
            raise SendError("Zoho token refresh returned no access_token.")
        return token

    def _headers(self) -> dict:
        return {"Authorization": f"Zoho-oauthtoken {self.access_token()}"}

    def list_records(self, module: str, page: int = 1) -> list[dict]:
        resp = httpx.get(
            f"https://www.zohoapis.{self.dc}/crm/v2/{module}",
            params={"page": page, "per_page": 200,
                    "fields": "Email,First_Name,Last_Name,Company,Phone,Account_Name"},
            headers=self._headers(), timeout=30,
        )
        if resp.status_code == 204:
            return []
        resp.raise_for_status()
        return resp.json().get("data", [])

    def update_record(self, module: str, record_id: str, fields: dict) -> None:
        resp = httpx.put(
            f"https://www.zohoapis.{self.dc}/crm/v2/{module}",
            json={"data": [{"id": record_id, **fields}]},
            headers=self._headers(), timeout=30,
        )
        resp.raise_for_status()


def zoho_sync(db: Session) -> dict:
    client = ZohoClient()
    if not client.configured:
        return {"ok": False, "synced": 0,
                "detail": "Zoho is not configured: set ZOHO_CLIENT_ID, "
                          "ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN."}
    synced = 0
    try:
        for module in ("Contacts", "Leads"):
            for record in client.list_records(module):
                email = normalize_email(str(record.get("Email") or ""))
                if not valid_email(email):
                    continue
                name = " ".join(
                    p for p in [record.get("First_Name"), record.get("Last_Name")] if p
                ).strip()
                company = str(record.get("Company") or record.get("Account_Name") or "")
                contact = db.scalar(select(Contact).where(Contact.email == email))
                if contact is None:
                    contact = Contact(email=email, name=name, company=company,
                                      phone=str(record.get("Phone") or ""),
                                      consent_status="pending", source="zoho",
                                      zoho_id=str(record.get("id") or ""))
                    db.add(contact)
                else:
                    contact.zoho_id = contact.zoho_id or str(record.get("id") or "")
                    if name and not contact.name:
                        contact.name = name
                    if company and not contact.company:
                        contact.company = company
                synced += 1
        db.commit()
        # Push converted contacts back as a Lead_Status/Description update
        # (best effort; field names vary per Zoho org).
        pushed = 0
        for contact in db.scalars(
            select(Contact).where(Contact.converted.is_(True), Contact.zoho_id.is_not(None))
        ).all():
            try:
                client.update_record("Leads", contact.zoho_id,
                                     {"Lead_Status": "Converted"})
                pushed += 1
            except Exception:
                pass
        audit(db, "system", "zoho_sync", "integrations",
              {"synced": synced, "pushed": pushed})
        db.commit()
        return {"ok": True, "synced": synced,
                "detail": f"Synced {synced} Zoho records; pushed {pushed} conversions."}
    except Exception as exc:
        db.rollback()
        return {"ok": False, "synced": synced, "detail": f"Zoho sync failed: {exc}"}


def zoho_mark_interested(db: Session, contact: Contact) -> None:
    """Best-effort CRM update on positive intent; never raises."""
    client = ZohoClient()
    if not client.configured or not contact.zoho_id:
        return
    try:
        client.update_record("Leads", contact.zoho_id, {"Lead_Status": "Interested"})
    except Exception as exc:
        log_json("zoho_update_failed", error=str(exc))


# ---------------------------------------------------------------------------
# IMAP polling
# ---------------------------------------------------------------------------

def poll_imap(db: Session) -> dict:
    cfg = get_settings()
    if not cfg.imap_host or not cfg.imap_user:
        return {"ok": False, "processed": 0,
                "detail": "IMAP is not configured: set IMAP_HOST, IMAP_USER, IMAP_PASSWORD."}
    processed = 0
    try:
        if cfg.imap_use_ssl:
            mailbox = imaplib.IMAP4_SSL(cfg.imap_host, cfg.imap_port)
        else:
            mailbox = imaplib.IMAP4(cfg.imap_host, cfg.imap_port)
        with mailbox:
            mailbox.login(cfg.imap_user, cfg.imap_password)
            mailbox.select("INBOX")
            _, data = mailbox.search(None, "UNSEEN")
            for num in (data[0].split() if data and data[0] else []):
                _, msg_data = mailbox.fetch(num, "(RFC822)")
                if not msg_data or not msg_data[0]:
                    continue
                parsed = message_from_bytes(msg_data[0][1], policy=policy.default)
                from_name, from_addr = parseaddr(str(parsed.get("From", "")))
                body_text = ""
                body_html = ""
                if parsed.is_multipart():
                    for part in parsed.walk():
                        ctype = part.get_content_type()
                        if ctype == "text/plain" and not body_text:
                            body_text = part.get_content()
                        elif ctype == "text/html" and not body_html:
                            body_html = part.get_content()
                else:
                    content = parsed.get_content()
                    if parsed.get_content_type() == "text/html":
                        body_html = content
                    else:
                        body_text = content
                process_inbound(
                    db,
                    from_email=from_addr,
                    from_name=from_name,
                    to_email=str(parsed.get("To", "")),
                    subject=str(parsed.get("Subject", "")),
                    body_text=body_text if isinstance(body_text, str) else "",
                    body_html=body_html if isinstance(body_html, str) else "",
                    message_id=str(parsed.get("Message-ID", "")).strip() or None,
                    in_reply_to=str(parsed.get("In-Reply-To", "")).strip() or None,
                    references=str(parsed.get("References", "")).strip() or None,
                )
                processed += 1
        return {"ok": True, "processed": processed, "detail": f"Processed {processed} messages."}
    except Exception as exc:
        return {"ok": False, "processed": processed, "detail": f"IMAP poll failed: {exc}"}
