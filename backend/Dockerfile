# Backend image: FastAPI API, Celery worker and beat all run from this image
# (docker-compose overrides the command for worker/beat, and for the api
# service to run migrations + seed before uvicorn).
# Build context is ./backend, so all COPY paths are relative to backend/.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Dependencies first, so this layer is cached until requirements.txt changes.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Application code.
COPY app/ ./app/
COPY alembic/ ./alembic/
COPY alembic.ini ./
COPY seed.py ./

# Uploaded knowledge-base files live here (named volume in compose).
RUN mkdir -p /app/uploads \
    && useradd --create-home --uid 10001 appuser \
    && chown -R appuser:appuser /app
USER appuser

EXPOSE 8000

# Default: serve the API. Compose overrides this for worker/beat, and wraps
# it with `alembic upgrade head && python seed.py` for the api service.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
