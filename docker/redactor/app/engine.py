"""PII detection with Presidio (ADR 0029).

Returns entity positions and Praetor entity types only. Never logs text: Presidio's loggers are
kept at WARNING, and their warnings name patterns, never input.
"""

import contextvars
import logging
import os
from dataclasses import dataclass

import regex
import tldextract
from presidio_analyzer.predefined_recognizers.generic import email_recognizer as _email_module
from presidio_analyzer import (
    AnalyzerEngine,
    EntityRecognizer,
    Pattern,
    PatternRecognizer,
    RecognizerRegistry,
    RecognizerResult,
)
from presidio_analyzer.nlp_engine import NlpEngineProvider
from presidio_analyzer.predefined_recognizers import SpacyRecognizer

from .entities import LANGUAGES, NER_ENTITIES, RECOGNIZERS

# A regex that runs out of time is a failure, not a miss (fail closed). Presidio catches the
# timeout and logs a warning; the filter below turns that warning into a per-request flag.
REGEX_TIMEOUT_SECONDS = float(os.environ.get("REGEX_TIMEOUT_SECONDS", "1"))
_timed_out: contextvars.ContextVar[bool] = contextvars.ContextVar("redactor_timed_out", default=False)


class _TimeoutFlag(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if "timed out" in record.getMessage():
            _timed_out.set(True)
        return True


for _name in ("presidio-analyzer", "presidio_analyzer"):
    _logger = logging.getLogger(_name)
    _logger.setLevel(logging.WARNING)
    _logger.addFilter(_TimeoutFlag())


# Presidio's email validation calls tldextract, whose default instance downloads the public
# suffix list at runtime. This service makes no outbound calls: use the bundled snapshot.
_offline_tld = tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None)
_email_module.tldextract = type("OfflineTld", (), {"extract": staticmethod(_offline_tld)})


class DetectionError(Exception):
    """Detection could not complete; the caller must refuse the request."""


class InvalidPattern(Exception):
    """A tenant pattern does not compile."""


# Default spaCy pipelines (MIT); REDACTOR_SPACY_MODELS overrides, e.g. "en=en_core_web_sm,de=de_core_news_sm".
DEFAULT_MODELS = {"en": "en_core_web_lg", "de": "de_core_news_md"}

# ICAO 9303 machine-readable zone lines (TD1 30, TD2 36, TD3 44 characters), with at least one
# filler. Upper case only: the recognizer is compiled without IGNORECASE.
MRZ_PATTERN = r"(?<![A-Z0-9<])(?=[A-Z0-9<]*<)(?:[A-Z0-9<]{44}|[A-Z0-9<]{36}|[A-Z0-9<]{30})(?![A-Z0-9<])"

# A number that follows a document label in any supported language. Only the value is masked.
LABELLED_NUMBER = regex.compile(
    r"(?i)\b(?:passport|pasaporte|passeport|reisepass|passaporto|passaporte|document|documento|"
    r"identity|identidad|identit[eé]|ausweis|identit[aà]|identidade|id|cnic|nic|dni|nie|"
    r"student|estudiante|[eé]tudiant|matrikel|matricola|matr[ií]cula|matriculation|enrol?ment|"
    r"registration|roll|licen[cs]e|licencia|permis|f[uü]hrerschein|patente|carta)"
    r"(?:\s+(?:card|carte|karte|card))?"
    r"\s*(?:no\.?|n[oº°]\.?|nr\.?|num(?:ber|[eé]ro)?\.?|nummer|n[uú]mero|#|id)?\s*[:#.-]?\s*"
    r"(?P<value>[A-Z0-9](?:[A-Z0-9 /-]{3,22}[A-Z0-9]))\b"
)


class LabelledNumberRecognizer(EntityRecognizer):
    def __init__(self, language: str):
        super().__init__(
            supported_entities=["PRAETOR_DOCUMENT_NUMBER"],
            supported_language=language,
            name=f"PraetorLabelledNumber_{language}",
        )

    def load(self) -> None:
        pass

    def analyze(self, text, entities, nlp_artifacts=None):
        results = []
        try:
            for match in LABELLED_NUMBER.finditer(text, timeout=REGEX_TIMEOUT_SECONDS):
                value = match.group("value")
                # Needs a digit: words such as "card holder" are not document numbers.
                if not any(c.isdigit() for c in value):
                    continue
                start, end = match.span("value")
                results.append(RecognizerResult("PRAETOR_DOCUMENT_NUMBER", start, end, 0.6))
        except TimeoutError:
            _timed_out.set(True)
        return results


@dataclass(frozen=True)
class CustomPattern:
    name: str
    pattern: str
    score: float


def _models() -> dict[str, str]:
    override = os.environ.get("REDACTOR_SPACY_MODELS", "").strip()
    if not override:
        return dict(DEFAULT_MODELS)
    models = {}
    for item in override.split(","):
        lang, _, model = item.partition("=")
        if lang.strip() in LANGUAGES and model.strip():
            models[lang.strip()] = model.strip()
    return models


class Detector:
    def __init__(self) -> None:
        models = _models()
        self.languages = tuple(lang for lang in LANGUAGES if lang in models)
        if not self.languages:
            raise RuntimeError("No spaCy models configured")
        nlp_engine = NlpEngineProvider(
            nlp_configuration={
                "nlp_engine_name": "spacy",
                "models": [{"lang_code": lang, "model_name": models[lang]} for lang in self.languages],
                "ner_model_configuration": {
                    "model_to_presidio_entity_mapping": {
                        "PER": "PERSON",
                        "PERSON": "PERSON",
                        "NORP": "NRP",
                        "FAC": "LOCATION",
                        "LOC": "LOCATION",
                        "GPE": "LOCATION",
                        "ORG": "ORGANIZATION",
                        "DATE": "DATE_TIME",
                        "TIME": "DATE_TIME",
                    },
                    "labels_to_ignore": ["MISC", "CARDINAL", "ORDINAL", "PERCENT", "MONEY", "QUANTITY"],
                },
            }
        ).create_engine()
        registry = RecognizerRegistry(supported_languages=list(self.languages))
        # Presidio entity name -> Praetor type.
        self.to_praetor: dict[str, str] = {}
        for lang in self.languages:
            registry.add_recognizer(
                SpacyRecognizer(supported_language=lang, supported_entities=list(NER_ENTITIES))
            )
            for praetor_type, classes in RECOGNIZERS.items():
                for cls in classes:
                    recognizer = cls(supported_language=lang)
                    registry.add_recognizer(recognizer)
                    for name in recognizer.supported_entities:
                        self.to_praetor[name] = praetor_type
            registry.add_recognizer(
                PatternRecognizer(
                    supported_entity="PRAETOR_PASSPORT_MRZ",
                    name=f"PraetorMrz_{lang}",
                    supported_language=lang,
                    patterns=[Pattern("mrz", MRZ_PATTERN, 0.9)],
                    global_regex_flags=regex.MULTILINE,
                )
            )
            registry.add_recognizer(LabelledNumberRecognizer(lang))
        self.to_praetor.update(NER_ENTITIES)
        self.to_praetor["PRAETOR_PASSPORT_MRZ"] = "PASSPORT_MRZ"
        self.to_praetor["PRAETOR_DOCUMENT_NUMBER"] = "DOCUMENT_NUMBER"
        self.analyzer = AnalyzerEngine(
            registry=registry, nlp_engine=nlp_engine, supported_languages=list(self.languages)
        )

    def presidio_entities(self, praetor_types: list[str]) -> list[str]:
        wanted = set(praetor_types)
        return sorted(name for name, t in self.to_praetor.items() if t in wanted)

    def analyze(
        self,
        texts: list[str],
        language: str,
        entities: list[str],
        custom: list[CustomPattern],
        score_threshold: float,
    ) -> list[list[dict]]:
        if language not in self.languages:
            raise ValueError("unsupported language")
        ad_hoc = []
        custom_names = {}
        for pattern in custom:
            entity = f"PRAETOR_CUSTOM_{pattern.name}"
            try:
                regex.compile(pattern.pattern)
            except regex.error as err:
                raise InvalidPattern(pattern.name) from err
            ad_hoc.append(
                PatternRecognizer(
                    supported_entity=entity,
                    name=f"PraetorCustom_{pattern.name}",
                    supported_language=language,
                    patterns=[Pattern(pattern.name, pattern.pattern, pattern.score)],
                )
            )
            custom_names[entity] = f"CUSTOM_{pattern.name}"
        names = self.presidio_entities(entities) + list(custom_names)
        token = _timed_out.set(False)
        try:
            out = []
            for text in texts:
                found = self.analyzer.analyze(
                    text=text,
                    language=language,
                    entities=names,
                    ad_hoc_recognizers=ad_hoc,
                    score_threshold=score_threshold,
                )
                spans = []
                for r in found:
                    praetor_type = custom_names.get(r.entity_type) or self.to_praetor.get(r.entity_type)
                    if praetor_type is None or r.end <= r.start:
                        continue
                    spans.append(
                        {"type": praetor_type, "start": r.start, "end": r.end, "score": round(r.score, 3)}
                    )
                out.append(spans)
            if _timed_out.get():
                raise DetectionError("A pattern timed out")
            return out
        finally:
            _timed_out.reset(token)
