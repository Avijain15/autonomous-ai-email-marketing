"""Seed script: create tables (SQLite dev), first admin from env, default
settings. Demo data only when SEED_DEMO_DATA=true (obviously-fake
example.com addresses). Runnable: `python seed.py` or `python -m seed`
from backend/."""
from __future__ import annotations

import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sqlalchemy import func, select  # noqa: E402

from app import ai_agent, services  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.main import hash_password  # noqa: E402
from app.models import Base, Campaign, CampaignStep, Contact, SessionLocal, User, engine  # noqa: E402

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("seed")


def seed() -> None:
    cfg = get_settings()
    if cfg.database_url.startswith("sqlite"):
        Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        services.ensure_default_settings(db)
        admin_email = services.normalize_email(cfg.admin_email)
        if db.scalar(select(User).where(User.email == admin_email)) is None:
            if cfg.admin_password == "change-me-admin-password":
                logger.warning(
                    "ADMIN_PASSWORD not set: creating admin %s with the "
                    "placeholder password 'change-me-admin-password'. "
                    "Set ADMIN_EMAIL/ADMIN_PASSWORD and change it immediately.",
                    admin_email,
                )
            db.add(User(email=admin_email, name=cfg.admin_name,
                        password_hash=hash_password(cfg.admin_password),
                        role="admin"))
            db.commit()
            logger.info("Created admin user %s", admin_email)
        else:
            logger.info("Admin user %s already exists", admin_email)

        if cfg.seed_demo_data:
            demo_contacts = [
                ("alice@example.com", "Alice Example", "Example Co", ["demo", "leads"]),
                ("bob@example.com", "Bob Example", "Sample Inc", ["demo"]),
                ("carol@example.com", "Carol Example", "Demo LLC", ["demo", "leads"]),
            ]
            for email, name, company, tags in demo_contacts:
                if db.scalar(select(Contact).where(Contact.email == email)) is None:
                    db.add(Contact(email=email, name=name, company=company,
                                   tags=tags, consent_status="subscribed",
                                   source="demo"))
            if db.scalar(select(func.count(Campaign.id))) == 0:
                campaign = Campaign(
                    name="Demo welcome campaign", status="draft",
                    from_name="Demo Team", from_email="hello@example.com",
                    tag_filter="demo")
                db.add(campaign)
                db.flush()
                db.add(CampaignStep(
                    campaign_id=campaign.id, position=0, delay_hours=0,
                    subject="Welcome, {{first_name}}",
                    body_text="Hi {{first_name}}, thanks for joining us at {{company}}.",
                    body_html="<p>Hi {{first_name}}, thanks for joining us.</p>",
                    condition="always"))
            db.commit()
            ai_agent.ingest_document(
                db, "Demo FAQ", "", "faq",
                "Q: What does the demo product do?\n"
                "A: The demo product helps teams send personalized email "
                "campaigns and reply to leads automatically.\n\n"
                "Q: How do I get started?\n"
                "A: Import your contacts, create a campaign, and launch it "
                "from the dashboard.")
            logger.info("Seeded demo data (example.com addresses only).")
    finally:
        db.close()


if __name__ == "__main__":
    seed()
