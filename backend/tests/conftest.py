"""Pytest fixtures: temp SQLite DB, console sender, no AI key (fallback)."""
import os
import sys
import tempfile

# Env must be set before importing the app (engine is created at import).
_tmp = tempfile.mkdtemp(prefix="be-tests-")
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_tmp}/test.db")
os.environ["EMAIL_PROVIDER"] = "console"
os.environ["AI_PROVIDER"] = "none"
os.environ.pop("OPENAI_API_KEY", None)
os.environ.pop("GEMINI_API_KEY", None)
os.environ["JWT_SECRET"] = "test-secret"
os.environ["ADMIN_EMAIL"] = "admin@example.com"
os.environ["ADMIN_PASSWORD"] = "admin-password"
os.environ["SEND_RATE_PER_MINUTE"] = "10000"
os.environ["CELERY_TASK_ALWAYS_EAGER"] = "true"
os.environ.pop("REDIS_URL", None)
os.environ["PUBLIC_BASE_URL"] = "http://localhost:8000"

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import services  # noqa: E402
from app.main import app, hash_password  # noqa: E402
from app.models import Base, SessionLocal, User, engine  # noqa: E402

USERS = [
    ("admin@example.com", "Admin", "admin-password", "admin"),
    ("member@example.com", "Member", "member-password", "member"),
    ("viewer@example.com", "Viewer", "viewer-password", "viewer"),
]
# Precompute hashes once; bcrypt is deliberately slow.
_HASHES = {email: hash_password(password) for email, _, password, _ in USERS}


@pytest.fixture()
def db():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    session = SessionLocal()
    services.ensure_default_settings(session)
    for email, name, password, role in USERS:
        session.add(User(email=email, name=name,
                         password_hash=_HASHES[email], role=role))
    session.commit()
    yield session
    session.close()


@pytest.fixture()
def client(db):
    return TestClient(app)


def _headers(client, email, password):
    resp = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


@pytest.fixture()
def admin(client):
    return _headers(client, "admin@example.com", "admin-password")


@pytest.fixture()
def member(client):
    return _headers(client, "member@example.com", "member-password")


@pytest.fixture()
def viewer(client):
    return _headers(client, "viewer@example.com", "viewer-password")


def make_contact(client, headers, email="alice@example.com", **kwargs):
    payload = {"email": email, "name": "Alice Example", "company": "Example Co"}
    payload.update(kwargs)
    resp = client.post("/api/v1/contacts", headers=headers, json=payload)
    assert resp.status_code == 201, resp.text
    return resp.json()
