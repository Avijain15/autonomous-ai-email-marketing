"""SQLAlchemy models + Pydantic schemas.

Timestamps are stored as naive UTC datetimes (consistent across SQLite and
PostgreSQL); API serialization appends no offset but values are always UTC.
Embeddings: pgvector ``vector(1536)`` on PostgreSQL when the pgvector package
is installed, JSON list elsewhere (SQLite tests / dev).
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from pydantic import BaseModel, Field
from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker

from .config import get_settings

EMBED_DIM = 1536


def utcnow() -> datetime:
    """Naive UTC now (storage convention for this app)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def to_naive_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _embedding_type():
    try:
        from pgvector.sqlalchemy import Vector

        return JSON().with_variant(Vector(EMBED_DIM), "postgresql")
    except Exception:  # pgvector not installed -> JSON everywhere
        return JSON()


class Base(DeclarativeBase):
    pass


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow, nullable=False
    )


class User(Base, TimestampMixin):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(200), default="")
    password_hash: Mapped[str] = mapped_column(String(200), nullable=False)
    role: Mapped[str] = mapped_column(String(20), default="member")  # admin|member|viewer


class Contact(Base, TimestampMixin):
    __tablename__ = "contacts"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(200), default="")
    company: Mapped[str] = mapped_column(String(200), default="")
    phone: Mapped[str] = mapped_column(String(50), default="")
    tags: Mapped[list] = mapped_column(JSON, default=list)
    custom_fields: Mapped[dict] = mapped_column(JSON, default=dict)
    consent_status: Mapped[str] = mapped_column(String(20), default="subscribed")
    source: Mapped[str] = mapped_column(String(100), default="")
    zoho_id: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    converted: Mapped[bool] = mapped_column(Boolean, default=False)
    last_engaged_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


class Segment(Base, TimestampMixin):
    __tablename__ = "segments"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    rules: Mapped[dict] = mapped_column(JSON, default=dict)


class Campaign(Base, TimestampMixin):
    __tablename__ = "campaigns"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(300), nullable=False)
    status: Mapped[str] = mapped_column(String(20), default="draft")
    from_name: Mapped[str] = mapped_column(String(200), default="")
    from_email: Mapped[str] = mapped_column(String(320), default="")
    segment_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("segments.id", ondelete="SET NULL"), nullable=True
    )
    tag_filter: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    scheduled_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    autonomy_mode: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    steps: Mapped[list["CampaignStep"]] = relationship(
        back_populates="campaign", cascade="all, delete-orphan", order_by="CampaignStep.position"
    )
    recipients: Mapped[list["CampaignRecipient"]] = relationship(
        back_populates="campaign", cascade="all, delete-orphan"
    )


class CampaignStep(Base, TimestampMixin):
    __tablename__ = "campaign_steps"
    id: Mapped[int] = mapped_column(primary_key=True)
    campaign_id: Mapped[int] = mapped_column(
        ForeignKey("campaigns.id", ondelete="CASCADE"), index=True, nullable=False
    )
    position: Mapped[int] = mapped_column(Integer, default=0)
    delay_hours: Mapped[float] = mapped_column(Float, default=0)
    subject: Mapped[str] = mapped_column(String(500), default="")
    body_html: Mapped[str] = mapped_column(Text, default="")
    body_text: Mapped[str] = mapped_column(Text, default="")
    condition: Mapped[str] = mapped_column(String(30), default="always")
    campaign: Mapped[Campaign] = relationship(back_populates="steps")


class CampaignRecipient(Base, TimestampMixin):
    __tablename__ = "campaign_recipients"
    __table_args__ = (UniqueConstraint("campaign_id", "contact_id"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    campaign_id: Mapped[int] = mapped_column(
        ForeignKey("campaigns.id", ondelete="CASCADE"), index=True, nullable=False
    )
    contact_id: Mapped[int] = mapped_column(
        ForeignKey("contacts.id", ondelete="CASCADE"), index=True, nullable=False
    )
    current_step: Mapped[int] = mapped_column(Integer, default=-1)  # last sent position
    status: Mapped[str] = mapped_column(String(20), default="pending")
    next_send_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    campaign: Mapped[Campaign] = relationship(back_populates="recipients")
    contact: Mapped[Contact] = relationship()


class Conversation(Base, TimestampMixin):
    __tablename__ = "conversations"
    id: Mapped[int] = mapped_column(primary_key=True)
    contact_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("contacts.id", ondelete="SET NULL"), index=True, nullable=True
    )
    subject: Mapped[str] = mapped_column(String(500), default="")
    status: Mapped[str] = mapped_column(String(30), default="open")
    intent: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    assignee: Mapped[Optional[str]] = mapped_column(String(320), nullable=True)
    contact: Mapped[Optional[Contact]] = relationship()
    messages: Mapped[list["Message"]] = relationship(
        back_populates="conversation", order_by="Message.created_at"
    )


class Message(Base, TimestampMixin):
    __tablename__ = "messages"
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("conversations.id", ondelete="SET NULL"), index=True, nullable=True
    )
    contact_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("contacts.id", ondelete="SET NULL"), index=True, nullable=True
    )
    direction: Mapped[str] = mapped_column(String(10), default="out")  # in | out
    from_email: Mapped[str] = mapped_column(String(320), default="")
    to_email: Mapped[str] = mapped_column(String(320), default="")
    subject: Mapped[str] = mapped_column(String(500), default="")
    body_html: Mapped[str] = mapped_column(Text, default="")
    body_text: Mapped[str] = mapped_column(Text, default="")
    provider_message_id: Mapped[Optional[str]] = mapped_column(
        String(500), index=True, nullable=True
    )
    in_reply_to: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    references: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    # queued|sent|delivered|bounced|failed|received|draft|pending_approval|rejected
    status: Mapped[str] = mapped_column(String(30), default="queued", index=True)
    idempotency_key: Mapped[Optional[str]] = mapped_column(
        String(300), unique=True, nullable=True
    )
    campaign_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("campaigns.id", ondelete="SET NULL"), index=True, nullable=True
    )
    step_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("campaign_steps.id", ondelete="SET NULL"), nullable=True
    )
    intent: Mapped[Optional[str]] = mapped_column(String(30), nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    conversation: Mapped[Optional[Conversation]] = relationship(back_populates="messages")
    contact: Mapped[Optional[Contact]] = relationship()


class Suppression(Base, TimestampMixin):
    __tablename__ = "suppressions"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True, nullable=False)
    reason: Mapped[str] = mapped_column(String(50), default="manual")


class KnowledgeDoc(Base, TimestampMixin):
    __tablename__ = "knowledge_docs"
    id: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(500), default="")
    filename: Mapped[str] = mapped_column(String(500), default="")
    source_type: Mapped[str] = mapped_column(String(30), default="txt")
    chunks: Mapped[list["KnowledgeChunk"]] = relationship(
        back_populates="doc", cascade="all, delete-orphan"
    )


class KnowledgeChunk(Base, TimestampMixin):
    __tablename__ = "knowledge_chunks"
    id: Mapped[int] = mapped_column(primary_key=True)
    doc_id: Mapped[int] = mapped_column(
        ForeignKey("knowledge_docs.id", ondelete="CASCADE"), index=True, nullable=False
    )
    position: Mapped[int] = mapped_column(Integer, default=0)
    text: Mapped[str] = mapped_column(Text, default="")
    embedding: Mapped[Any] = mapped_column(_embedding_type(), nullable=True)
    doc: Mapped[KnowledgeDoc] = relationship(back_populates="chunks")


class AIDecision(Base, TimestampMixin):
    __tablename__ = "ai_decisions"
    id: Mapped[int] = mapped_column(primary_key=True)
    message_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("messages.id", ondelete="SET NULL"), index=True, nullable=True
    )
    intent: Mapped[str] = mapped_column(String(30), default="other")
    confidence: Mapped[float] = mapped_column(Float, default=0.0)
    retrieved_chunk_ids: Mapped[list] = mapped_column(JSON, default=list)
    draft_reply: Mapped[str] = mapped_column(Text, default="")
    # sent|queued_approval|draft|escalated|no_action
    action: Mapped[str] = mapped_column(String(30), default="escalated")
    model: Mapped[str] = mapped_column(String(100), default="")
    rationale: Mapped[str] = mapped_column(Text, default="")
    human_feedback: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)


class Setting(Base):
    __tablename__ = "settings"
    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="")


class AuditLog(Base):
    __tablename__ = "audit_logs"
    id: Mapped[int] = mapped_column(primary_key=True)
    actor: Mapped[str] = mapped_column(String(320), default="system")
    action: Mapped[str] = mapped_column(String(100), default="")
    entity: Mapped[str] = mapped_column(String(200), default="")
    detail: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, nullable=False)


class Event(Base):
    __tablename__ = "events"
    id: Mapped[int] = mapped_column(primary_key=True)
    message_id: Mapped[Optional[int]] = mapped_column(
        ForeignKey("messages.id", ondelete="SET NULL"), index=True, nullable=True
    )
    email: Mapped[str] = mapped_column(String(320), default="", index=True)
    # delivered|bounce|complaint|open|click|unsubscribe
    type: Mapped[str] = mapped_column(String(30), index=True, nullable=False)
    meta: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, nullable=False)


# --------------------------------------------------------------------------
# Engine / session
# --------------------------------------------------------------------------

def _make_engine():
    url = get_settings().database_url
    kwargs: dict[str, Any] = {"pool_pre_ping": True}
    if url.startswith("sqlite"):
        kwargs["connect_args"] = {"check_same_thread": False}
    return create_engine(url, **kwargs)


engine = _make_engine()
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# --------------------------------------------------------------------------
# Pydantic schemas (request bodies)
# --------------------------------------------------------------------------

class LoginIn(BaseModel):
    email: str
    password: str


class UserCreate(BaseModel):
    email: str
    name: str = ""
    password: str
    role: str = "member"


class UserPatch(BaseModel):
    name: Optional[str] = None
    role: Optional[str] = None
    password: Optional[str] = None


class ContactIn(BaseModel):
    email: str
    name: str = ""
    company: str = ""
    phone: str = ""
    tags: list[str] = Field(default_factory=list)
    custom_fields: dict[str, Any] = Field(default_factory=dict)
    consent_status: str = "subscribed"
    source: str = ""


class ContactPatch(BaseModel):
    email: Optional[str] = None
    name: Optional[str] = None
    company: Optional[str] = None
    phone: Optional[str] = None
    tags: Optional[list[str]] = None
    custom_fields: Optional[dict[str, Any]] = None
    consent_status: Optional[str] = None
    source: Optional[str] = None
    converted: Optional[bool] = None


class SegmentIn(BaseModel):
    name: str
    rules: dict[str, Any] = Field(default_factory=dict)


class SegmentPatch(BaseModel):
    name: Optional[str] = None
    rules: Optional[dict[str, Any]] = None


class StepIn(BaseModel):
    delay_hours: float = 0
    subject: str = ""
    body_html: str = ""
    body_text: str = ""
    condition: str = "always"


class CampaignIn(BaseModel):
    name: str
    from_name: str = ""
    from_email: str = ""
    segment_id: Optional[int] = None
    tag_filter: Optional[Any] = None  # str or list[str]
    scheduled_at: Optional[datetime] = None
    autonomy_mode: Optional[str] = None
    steps: Optional[list[StepIn]] = None


class CampaignPatch(BaseModel):
    name: Optional[str] = None
    from_name: Optional[str] = None
    from_email: Optional[str] = None
    segment_id: Optional[int] = None
    tag_filter: Optional[Any] = None
    scheduled_at: Optional[datetime] = None
    autonomy_mode: Optional[str] = None
    steps: Optional[list[StepIn]] = None


class TestSendIn(BaseModel):
    email: str


class ReplyIn(BaseModel):
    body_text: str
    body_html: Optional[str] = None


class ApproveIn(BaseModel):
    edited_body_text: Optional[str] = None


class AgentSettingsIn(BaseModel):
    autonomy_mode: Optional[str] = None
    confidence_threshold: Optional[float] = None


class SettingsIn(BaseModel):
    email_provider: Optional[str] = None  # smtp | brevo | ses | console
    sender_name: Optional[str] = None
    sender_email: Optional[str] = None
    send_rate_per_minute: Optional[int] = None
    tracking_enabled: Optional[bool] = None
    autonomy_mode: Optional[str] = None
    confidence_threshold: Optional[float] = None


class FAQIn(BaseModel):
    title: str
    content: str


class KnowledgeSearchIn(BaseModel):
    query: str
    top_k: int = 5


class InboundIn(BaseModel):
    from_email: str
    from_name: Optional[str] = None
    to_email: Optional[str] = None
    subject: str = ""
    body_text: str = ""
    body_html: Optional[str] = None
    message_id: Optional[str] = None
    in_reply_to: Optional[str] = None
    references: Optional[str] = None


class UnsubscribeIn(BaseModel):
    token: str
