"""Celery app + tasks. Runs eagerly (synchronously, no Redis) when
CELERY_TASK_ALWAYS_EAGER is true or REDIS_URL is unset, so the API works
end-to-end standalone; with Redis, worker + beat take over."""
from __future__ import annotations

import logging

from celery import Celery

from . import services
from .config import get_settings
from .models import SessionLocal

logger = logging.getLogger(__name__)

_cfg = get_settings()
celery_app = Celery(
    "email_marketing",
    broker=_cfg.redis_url or "redis://localhost:6379/0",
    backend=_cfg.redis_url or "redis://localhost:6379/0",
)
celery_app.conf.update(
    task_always_eager=_cfg.celery_task_always_eager,
    task_eager_propagates=True,
    task_serializer="json",
    accept_content=["json"],
    timezone="UTC",
    beat_schedule={
        "sequence-tick": {"task": "app.tasks.sequence_tick", "schedule": 60.0},
        "imap-poll": {"task": "app.tasks.poll_imap", "schedule": 60.0},
        "scheduled-campaigns": {"task": "app.tasks.scheduled_campaigns", "schedule": 60.0},
    },
)


def _with_db(fn):
    db = SessionLocal()
    try:
        return fn(db)
    finally:
        db.close()


@celery_app.task(name="app.tasks.send_campaign_batch", bind=True, max_retries=5)
def send_campaign_batch(self, campaign_id: int):
    try:
        return _with_db(lambda db: services.sequence_tick(db, campaign_id=campaign_id))
    except Exception as exc:  # retry with exponential backoff when not eager
        if get_settings().celery_task_always_eager:
            raise
        raise self.retry(exc=exc, countdown=min(300, 2 ** self.request.retries * 10))


@celery_app.task(name="app.tasks.sequence_tick")
def sequence_tick():
    return _with_db(lambda db: services.sequence_tick(db))


@celery_app.task(name="app.tasks.scheduled_campaigns")
def scheduled_campaigns():
    # sequence_tick promotes due scheduled campaigns before sending.
    return _with_db(lambda db: services.sequence_tick(db))


@celery_app.task(name="app.tasks.poll_imap")
def poll_imap():
    return _with_db(lambda db: services.poll_imap(db))


@celery_app.task(name="app.tasks.run_agent", bind=True, max_retries=5)
def run_agent(self, message_id: int):
    from . import ai_agent

    def _run(db):
        decision = ai_agent.run_agent(db, message_id)
        return {"decision_id": decision.id if decision else None,
                "action": decision.action if decision else None}

    try:
        return _with_db(_run)
    except Exception as exc:
        if get_settings().celery_task_always_eager:
            raise
        raise self.retry(exc=exc, countdown=min(300, 2 ** self.request.retries * 10))


# Dispatch helpers: plain-function execution in eager mode (same process,
# synchronous — tests/E2E rely on this), Celery enqueue otherwise.

def dispatch_campaign(campaign_id: int) -> None:
    if get_settings().celery_task_always_eager:
        _with_db(lambda db: services.sequence_tick(db, campaign_id=campaign_id))
    else:
        send_campaign_batch.delay(campaign_id)


def dispatch_agent(message_id: int) -> None:
    if get_settings().celery_task_always_eager:
        run_agent.run(message_id)  # type: ignore[attr-defined]
    else:
        run_agent.delay(message_id)
