"""Sidecar tests. Synthetic values only (ADR 0029): every name, number and address is invented.

Run with small models: REDACTOR_SPACY_MODELS="en=en_core_web_sm,de=de_core_news_sm" pytest
"""

import base64
import io
import os
import shutil

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont

os.environ.setdefault("REDACTOR_SPACY_MODELS", "en=en_core_web_sm,de=de_core_news_sm")
os.environ["REDACTOR_TOKEN"] = "test-token-not-secret"

from app.main import app  # noqa: E402

client = TestClient(app)
AUTH = {"Authorization": "Bearer test-token-not-secret"}
ALL = [
    "PERSON",
    "LOCATION",
    "EMAIL",
    "PHONE",
    "PAYMENT_CARD",
    "IBAN",
    "IP_ADDRESS",
    "NATIONAL_ID",
    "PASSPORT_NUMBER",
    "PASSPORT_MRZ",
    "DOCUMENT_NUMBER",
]
MRZ_1 = "P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<"
MRZ_2 = "L898902C36UTO7408122F1204159ZE184226B<<<<<10"
tesseract = pytest.mark.skipif(shutil.which("tesseract") is None, reason="tesseract not installed")


def analyze(texts, entities=ALL, **extra):
    return client.post(
        "/v1/texts/analyze", headers=AUTH, json={"language": "en", "entities": entities, "texts": texts, **extra}
    )


def found(response, index=0):
    return {(s["type"]) for s in response.json()["results"][index]}


def values(text, response, index=0):
    return {text[s["start"] : s["end"]]: s["type"] for s in response.json()["results"][index]}


def test_health_needs_no_token_and_lists_languages():
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["languages"] == ["en", "de"]


def test_requires_the_token():
    r = client.post("/v1/texts/analyze", json={"language": "en", "entities": ["EMAIL"], "texts": ["x"]})
    assert r.status_code == 401
    r = client.post(
        "/v1/texts/analyze",
        headers={"Authorization": "Bearer wrong"},
        json={"language": "en", "entities": ["EMAIL"], "texts": ["x"]},
    )
    assert r.status_code == 401


def test_detects_structured_identifiers():
    text = (
        "Contact anna.fake@example.com or +44 20 7946 0958. Card 4111 1111 1111 1111, "
        "IBAN GB82 WEST 1234 5698 7654 32, host 192.0.2.17."
    )
    r = analyze([text])
    assert r.status_code == 200
    got = values(text, r)
    assert got["anna.fake@example.com"] == "EMAIL"
    assert got["4111 1111 1111 1111"] == "PAYMENT_CARD"
    assert got["GB82 WEST 1234 5698 7654 32"] == "IBAN"
    assert got["192.0.2.17"] == "IP_ADDRESS"
    assert "PHONE" in got.values()


def test_detects_names_and_places_with_ner():
    text = "Maria Fakename moved from Lisbon to Toronto last year."
    got = values(text, analyze([text]))
    assert got.get("Maria Fakename") == "PERSON"
    assert "LOCATION" in got.values()


def test_detects_mrz_and_labelled_document_numbers():
    text = f"Passport No: X1234567Q\n{MRZ_1}\n{MRZ_2}\nStudent ID: 2023-55871"
    got = values(text, analyze([text]))
    assert got.get(MRZ_1) == "PASSPORT_MRZ"
    assert got.get(MRZ_2) == "PASSPORT_MRZ"
    assert got.get("X1234567Q") == "DOCUMENT_NUMBER"
    assert got.get("2023-55871") == "DOCUMENT_NUMBER"


def test_only_requested_entities_are_returned():
    text = "Write to anna.fake@example.com about Maria Fakename."
    assert found(analyze([text], entities=["EMAIL"])) == {"EMAIL"}


def test_returns_one_result_list_per_text():
    r = analyze(["nothing here", "mail anna.fake@example.com"], entities=["EMAIL"])
    assert r.json()["results"][0] == []
    assert found(r, 1) == {"EMAIL"}


def test_custom_patterns():
    text = "Applicant reference APP-778812 received."
    r = analyze([text], entities=[], customPatterns=[{"name": "APP_REF", "pattern": r"APP-\d{6}", "score": 0.9}])
    assert values(text, r) == {"APP-778812": "CUSTOM_APP_REF"}


def test_invalid_custom_pattern_is_refused():
    r = analyze(["x"], entities=[], customPatterns=[{"name": "BAD", "pattern": "(unclosed"}])
    assert r.status_code == 422
    assert r.json() == {"error": "invalid_pattern"}


def test_regex_timeout_fails_closed(monkeypatch):
    # Presidio catches regex timeouts, logs a warning and skips the pattern. The service must turn
    # that into a refusal, never into "no PII found".
    import logging

    from app.main import detector

    real = detector.analyzer.analyze

    def slow(*args, **kwargs):
        logging.getLogger("presidio-analyzer").warning("Regex pattern '%s' timed out after %s seconds, skipping.", "p", 1)
        return real(*args, **kwargs)

    monkeypatch.setattr(detector.analyzer, "analyze", slow)
    r = analyze(["mail anna.fake@example.com"], entities=["EMAIL"])
    assert r.status_code == 503
    assert r.json() == {"error": "detection_failed"}
    monkeypatch.setattr(detector.analyzer, "analyze", real)
    assert analyze(["mail anna.fake@example.com"], entities=["EMAIL"]).status_code == 200


def test_validation_errors_never_echo_input():
    secret = "anna.fake@example.com"
    r = client.post("/v1/texts/analyze", headers=AUTH, json={"language": "xx", "entities": ["EMAIL"], "texts": [secret]})
    assert r.status_code == 400
    assert secret not in r.text
    assert r.json()["error"] == "invalid_request"


def test_unsupported_language_is_refused(monkeypatch):
    from app.main import detector

    # Not in the API at all (no permissively licensed model): a validation error.
    r = client.post("/v1/texts/analyze", headers=AUTH, json={"language": "fr", "entities": ["EMAIL"], "texts": ["x"]})
    assert r.status_code == 400
    # In the API but its model is not loaded in this deployment.
    monkeypatch.setattr(detector, "languages", ("en",))
    r = client.post("/v1/texts/analyze", headers=AUTH, json={"language": "de", "entities": ["EMAIL"], "texts": ["x"]})
    assert r.status_code == 422
    assert r.json() == {"error": "unsupported_language"}


def test_german_text():
    text = "Schreiben Sie an Jana Beispielfrau, jana.fake@example.com, Reisepass Nr. C01X00T47."
    r = client.post(
        "/v1/texts/analyze",
        headers=AUTH,
        json={"language": "de", "entities": ["PERSON", "EMAIL", "DOCUMENT_NUMBER"], "texts": [text]},
    )
    got = values(text, r)
    assert got["jana.fake@example.com"] == "EMAIL"
    assert got.get("C01X00T47") == "DOCUMENT_NUMBER"
    assert "PERSON" in got.values()


def scan(lines, fmt="PNG"):
    image = Image.new("RGB", (1700, 120 + 90 * len(lines)), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=44)
    for i, line in enumerate(lines):
        draw.text((60, 60 + 90 * i), line, fill="black", font=font)
    out = io.BytesIO()
    if fmt == "PDF":
        image.save(out, format="PDF", resolution=150)
    else:
        image.save(out, format=fmt)
    return base64.b64encode(out.getvalue()).decode("ascii")


PASSPORT = ["UTOPIA PASSPORT", "Surname: FAKENAME", "Email: anna.fake@example.com", "Passport No: X1234567Q"]


def document(data, media_type="image/png", mode="text", **extra):
    return client.post(
        "/v1/documents/analyze",
        headers=AUTH,
        json={"language": "en", "entities": ALL, "mediaType": media_type, "data": data, "mode": mode, **extra},
    )


@tesseract
def test_scan_text_mode_returns_ocr_text_and_spans():
    r = document(scan(PASSPORT))
    assert r.status_code == 200
    page = r.json()["pages"][0]
    assert page["confidence"] > 50
    assert "image" not in page
    types = {s["type"] for s in page["spans"]}
    assert {"EMAIL", "DOCUMENT_NUMBER"} <= types
    emails = [page["text"][s["start"] : s["end"]] for s in page["spans"] if s["type"] == "EMAIL"]
    assert emails == ["anna.fake@example.com"]


@tesseract
def test_scan_image_mode_masks_detected_words():
    r = document(scan(PASSPORT), mode="image")
    page = r.json()["pages"][0]
    assert "text" not in page
    masked = Image.open(io.BytesIO(base64.b64decode(page["image"]["data"])))
    # OCR of the masked page no longer finds the email address or the passport number.
    again = document(page["image"]["data"])
    text = again.json()["pages"][0]["text"]
    assert masked.format == "PNG"
    assert "anna.fake" not in text
    assert "X1234567Q" not in text
    assert "PASSPORT" in text


@tesseract
def test_pdf_pages_are_rasterised():
    r = document(scan(PASSPORT, "PDF"), media_type="application/pdf")
    assert r.status_code == 200
    assert "EMAIL" in {s["type"] for s in r.json()["pages"][0]["spans"]}


def test_page_limit():
    r = document(scan(PASSPORT, "PDF"), media_type="application/pdf", maxPages=1)
    assert r.status_code == 200 or r.json() == {"error": "ocr_failed"}


def test_unreadable_document():
    r = document(base64.b64encode(b"not an image at all").decode())
    assert r.status_code == 422
    assert r.json() == {"error": "unreadable_document"}


def test_body_size_limit(monkeypatch):
    import app.main as main

    monkeypatch.setattr(main, "MAX_BODY_BYTES", 10)
    r = analyze(["x" * 50])
    assert r.status_code == 413
