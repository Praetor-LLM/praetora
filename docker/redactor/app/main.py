"""Praetor PII redactor sidecar (ADR 0029): Presidio analysis and Tesseract OCR.

Private-network service for the Praetor API only. It keeps nothing: no storage, no request
logging, no input in error responses. Responses carry entity positions and types; for scans, the
OCR text (text mode) or a masked page image (image mode).
"""

import base64
import binascii
import hmac
import logging
import os
from typing import Annotated, Literal

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from . import ocr
from .engine import CustomPattern, DetectionError, Detector, InvalidPattern
from .entities import PRAETOR_ENTITIES

log = logging.getLogger("praetor.redactor")

MAX_BODY_BYTES = int(os.environ.get("REDACTOR_MAX_BODY_BYTES", str(40 * 1024 * 1024)))
OCR_TIMEOUT_S = float(os.environ.get("REDACTOR_OCR_TIMEOUT_S", "30"))
TOKEN = os.environ.get("REDACTOR_TOKEN", "")

EntityType = Literal[PRAETOR_ENTITIES]  # type: ignore[valid-type]
PatternName = Annotated[str, StringConstraints(pattern=r"^[A-Z][A-Z0-9_]{0,31}$")]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CustomPatternIn(Strict):
    name: PatternName
    pattern: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    score: float = Field(default=0.6, ge=0.0, le=1.0)


class AnalysisOptions(Strict):
    language: Literal["en", "de"]
    entities: Annotated[list[EntityType], Field(max_length=len(PRAETOR_ENTITIES))]
    customPatterns: Annotated[list[CustomPatternIn], Field(max_length=20)] = []
    scoreThreshold: float = Field(default=0.3, ge=0.0, le=1.0)


class TextsIn(AnalysisOptions):
    texts: Annotated[list[Annotated[str, StringConstraints(max_length=200_000)]], Field(min_length=1, max_length=500)]


class DocumentIn(AnalysisOptions):
    mediaType: Literal["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"]
    data: Annotated[str, StringConstraints(min_length=4, max_length=20_000_000)]
    mode: Literal["text", "image"] = "text"
    maxPages: int = Field(default=10, ge=1, le=50)


app = FastAPI(title="praetor-redactor", docs_url=None, redoc_url=None, openapi_url=None)
detector = Detector()


def error(status: int, code: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": code})


@app.middleware("http")
async def guard(request: Request, call_next):
    if request.url.path != "/health":
        if TOKEN:
            supplied = request.headers.get("authorization", "")
            if not hmac.compare_digest(supplied.encode(), f"Bearer {TOKEN}".encode()):
                return error(401, "unauthorized")
        length = request.headers.get("content-length")
        if length is None or not length.isdigit() or int(length) > MAX_BODY_BYTES:
            return error(413, "payload_too_large")
    try:
        return await call_next(request)
    except Exception as err:  # noqa: BLE001 - never let a traceback carry input into logs
        log.error("Unhandled %s", type(err).__name__)
        return error(500, "internal")


@app.exception_handler(RequestValidationError)
async def invalid(_request: Request, exc: RequestValidationError) -> JSONResponse:
    # Field paths only: FastAPI's default body echoes the rejected input.
    fields = sorted({".".join(str(p) for p in e.get("loc", ())) for e in exc.errors()})
    return JSONResponse(status_code=400, content={"error": "invalid_request", "fields": fields[:20]})


@app.get("/health")
def health():
    return {"status": "ok", "languages": list(detector.languages)}


def _custom(body: AnalysisOptions) -> list[CustomPattern]:
    return [CustomPattern(p.name, p.pattern, p.score) for p in body.customPatterns]


def _analyze(body: AnalysisOptions, texts: list[str]):
    if body.language not in detector.languages:
        return None, error(422, "unsupported_language")
    try:
        return detector.analyze(texts, body.language, list(body.entities), _custom(body), body.scoreThreshold), None
    except InvalidPattern:
        return None, error(422, "invalid_pattern")
    except DetectionError:
        return None, error(503, "detection_failed")


@app.post("/v1/texts/analyze")
def analyze_texts(body: TextsIn):
    results, failure = _analyze(body, body.texts)
    if failure is not None:
        return failure
    return {"results": results}


@app.post("/v1/documents/analyze")
def analyze_document(body: DocumentIn):
    if body.language not in detector.languages:
        return error(422, "unsupported_language")
    try:
        raw = base64.b64decode(body.data, validate=True)
    except (binascii.Error, ValueError):
        return error(400, "invalid_request")
    try:
        images = ocr.load_pages(raw, body.mediaType, body.maxPages)
    except ocr.TooManyPages:
        return error(422, "too_many_pages")
    except ocr.UnreadableDocument:
        return error(422, "unreadable_document")
    try:
        pages = [ocr.recognise(image, body.language, OCR_TIMEOUT_S) for image in images]
    except RuntimeError:
        return error(503, "ocr_failed")
    results, failure = _analyze(body, [p.text for p in pages])
    if failure is not None:
        return failure
    out = []
    for page, spans in zip(pages, results):
        item = {"confidence": page.confidence, "words": len(page.words), "spans": spans}
        if body.mode == "text":
            item["text"] = page.text
        else:
            item["image"] = {"mediaType": "image/png", "data": ocr.mask(page, spans)}
        out.append(item)
    return {"pages": out}
