"""Environment-driven configuration. Secrets come only from env vars.

Plain os.environ reading (no pydantic-settings) to keep deps minimal.
`get_settings()` re-reads env on every call so tests / workers can adjust
env without import-order surprises; it is cheap.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass

logger = logging.getLogger(__name__)


def _bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, "") or default)
    except ValueError:
        return default


@dataclass
class Settings:
    database_url: str = "sqlite:///./app.db"
    redis_url: str = ""
    jwt_secret: str = "dev-only-change-me"
    jwt_expire_minutes: int = 1440
    admin_email: str = "admin@example.com"
    admin_password: str = "change-me-admin-password"
    admin_name: str = "Admin"
    email_provider: str = "smtp"  # smtp | ses | brevo | console
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_use_tls: bool = True
    smtp_use_ssl: bool = False  # implicit SSL (port 465) instead of STARTTLS
    imap_host: str = ""
    imap_port: int = 993
    imap_user: str = ""
    imap_password: str = ""
    imap_use_ssl: bool = True
    ses_region: str = ""
    aws_access_key_id: str = ""
    aws_secret_access_key: str = ""
    brevo_api_key: str = ""
    ai_provider: str = ""  # openai | gemini | none (auto-detect if empty)
    openai_api_key: str = ""
    openai_model: str = "gpt-4o-mini"
    openai_embed_model: str = "text-embedding-3-small"
    gemini_api_key: str = ""
    gemini_model: str = "gemini-1.5-flash"
    gemini_embed_model: str = "text-embedding-004"
    zoho_client_id: str = ""
    zoho_client_secret: str = ""
    zoho_refresh_token: str = ""
    zoho_dc: str = "com"
    public_base_url: str = "http://localhost:8000"
    send_rate_per_minute: int = 60
    webhook_secret: str = ""
    seed_demo_data: bool = False
    celery_task_always_eager: bool = True
    upload_dir: str = "./uploads"
    max_upload_mb: int = 10
    cors_origins: str = "*"  # restrict in production, e.g. https://app.example.com

    @property
    def resolved_ai_provider(self) -> str:
        """Explicit AI_PROVIDER wins; otherwise auto-detect from keys."""
        p = (self.ai_provider or "").strip().lower()
        if p in {"openai", "gemini", "none"}:
            return p
        if self.openai_api_key:
            return "openai"
        if self.gemini_api_key:
            return "gemini"
        return "none"

    @property
    def ai_configured(self) -> bool:
        p = self.resolved_ai_provider
        return (p == "openai" and bool(self.openai_api_key)) or (
            p == "gemini" and bool(self.gemini_api_key)
        )

    @property
    def ai_model(self) -> str:
        p = self.resolved_ai_provider
        if p == "openai":
            return self.openai_model
        if p == "gemini":
            return self.gemini_model
        return "fallback-rules"


_warned_jwt = False


def get_settings() -> Settings:
    global _warned_jwt
    redis_url = os.getenv("REDIS_URL", "")
    eager_env = os.getenv("CELERY_TASK_ALWAYS_EAGER")
    if eager_env is not None:
        eager = eager_env.strip().lower() in {"1", "true", "yes", "on"}
    else:
        # No Redis configured -> run tasks synchronously so the app works
        # standalone (dev/tests/E2E) without extra services.
        eager = not redis_url
    jwt_secret = os.getenv("JWT_SECRET", "")
    if not jwt_secret and not _warned_jwt:
        logger.warning(
            "JWT_SECRET is not set; using an insecure dev default. "
            "Set JWT_SECRET in production."
        )
        _warned_jwt = True
    return Settings(
        database_url=os.getenv("DATABASE_URL", "sqlite:///./app.db"),
        redis_url=redis_url,
        jwt_secret=jwt_secret or "dev-only-change-me",
        jwt_expire_minutes=_int("JWT_EXPIRE_MINUTES", 1440),
        admin_email=os.getenv("ADMIN_EMAIL", "admin@example.com"),
        admin_password=os.getenv("ADMIN_PASSWORD", "change-me-admin-password"),
        admin_name=os.getenv("ADMIN_NAME", "Admin"),
        email_provider=os.getenv("EMAIL_PROVIDER", "smtp").strip().lower(),
        smtp_host=os.getenv("SMTP_HOST", ""),
        smtp_port=_int("SMTP_PORT", 587),
        smtp_user=os.getenv("SMTP_USER") or os.getenv("SMTP_USERNAME", ""),
        smtp_password=os.getenv("SMTP_PASSWORD", ""),
        smtp_use_tls=_bool("SMTP_USE_TLS", True),
        smtp_use_ssl=_bool("SMTP_USE_SSL", False),
        imap_host=os.getenv("IMAP_HOST", ""),
        imap_port=_int("IMAP_PORT", 993),
        imap_user=os.getenv("IMAP_USER") or os.getenv("IMAP_USERNAME", ""),
        imap_password=os.getenv("IMAP_PASSWORD", ""),
        imap_use_ssl=_bool("IMAP_USE_SSL", True),
        ses_region=os.getenv("SES_REGION", ""),
        aws_access_key_id=os.getenv("AWS_ACCESS_KEY_ID", ""),
        aws_secret_access_key=os.getenv("AWS_SECRET_ACCESS_KEY", ""),
        brevo_api_key=os.getenv("BREVO_API_KEY", ""),
        ai_provider=os.getenv("AI_PROVIDER", ""),
        openai_api_key=os.getenv("OPENAI_API_KEY", ""),
        openai_model=os.getenv("OPENAI_MODEL", "gpt-4o-mini"),
        openai_embed_model=os.getenv("OPENAI_EMBED_MODEL", "text-embedding-3-small"),
        gemini_api_key=os.getenv("GEMINI_API_KEY", ""),
        gemini_model=os.getenv("GEMINI_MODEL", "gemini-1.5-flash"),
        gemini_embed_model=os.getenv("GEMINI_EMBED_MODEL", "text-embedding-004"),
        zoho_client_id=os.getenv("ZOHO_CLIENT_ID", ""),
        zoho_client_secret=os.getenv("ZOHO_CLIENT_SECRET", ""),
        zoho_refresh_token=os.getenv("ZOHO_REFRESH_TOKEN", ""),
        zoho_dc=os.getenv("ZOHO_DC", "com"),
        public_base_url=os.getenv("PUBLIC_BASE_URL", "http://localhost:8000").rstrip("/"),
        send_rate_per_minute=_int("SEND_RATE_PER_MINUTE", 60),
        webhook_secret=os.getenv("WEBHOOK_SECRET", ""),
        seed_demo_data=_bool("SEED_DEMO_DATA", False),
        celery_task_always_eager=eager,
        upload_dir=os.getenv("UPLOAD_DIR", "./uploads"),
        max_upload_mb=_int("MAX_UPLOAD_MB", 10),
        cors_origins=os.getenv("CORS_ORIGINS", "*"),
    )
