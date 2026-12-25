# Praetor PII redactor sidecar (ADR 0029): Presidio (MIT) for detection, Tesseract (Apache-2.0)
# for OCR. Private network only; the Praetor API is its only client.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    REGEX_TIMEOUT_SECONDS=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu \
 && rm -rf /var/lib/apt/lists/*

LABEL org.opencontainers.image.title="Praetor LLM redactor" \
      org.opencontainers.image.source="https://github.com/Praetor-LLM/praetora" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /srv
COPY requirements.txt requirements-models.txt ./
RUN pip install -r requirements.txt && pip install -r requirements-models.txt

# Fails the build on a dependency or model whose licence has not been reviewed.
COPY LICENSE licences.py ./
RUN python licences.py --check

COPY app ./app

RUN useradd --system --uid 10001 redactor
USER redactor

EXPOSE 8080
# No access log: request lines are harmless, but nothing about requests is kept.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --workers ${WEB_CONCURRENCY:-1} --no-access-log"]
