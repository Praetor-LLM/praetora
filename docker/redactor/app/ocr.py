"""OCR with Tesseract and masking of scans (ADR 0029).

Pages are rasterised in memory and never written to disk or logged.
"""

import base64
import io
from dataclasses import dataclass, field

import pypdfium2 as pdfium
import pytesseract
from PIL import Image, ImageDraw, ImageSequence

from .entities import TESSERACT_LANGUAGES

PDF_DPI = 300
MAX_SIDE = 6000
MASK_PADDING = 3


class UnreadableDocument(Exception):
    """The bytes are not a readable image or PDF."""


class TooManyPages(Exception):
    pass


@dataclass
class Word:
    start: int
    end: int
    box: tuple[int, int, int, int]  # left, top, width, height


@dataclass
class Page:
    image: Image.Image
    text: str = ""
    confidence: float | None = None
    words: list[Word] = field(default_factory=list)


def load_pages(data: bytes, media_type: str, max_pages: int) -> list[Image.Image]:
    try:
        if media_type == "application/pdf":
            pdf = pdfium.PdfDocument(data)
            try:
                if len(pdf) > max_pages:
                    raise TooManyPages()
                return [_bounded(pdf[i].render(scale=PDF_DPI / 72).to_pil().convert("RGB")) for i in range(len(pdf))]
            finally:
                pdf.close()
        image = Image.open(io.BytesIO(data))
        # Animated images: every frame is a page, so no frame reaches the model unread.
        frames = [frame.convert("RGB") for frame in ImageSequence.Iterator(image)]
        if len(frames) > max_pages:
            raise TooManyPages()
        return [_bounded(f) for f in frames]
    except TooManyPages:
        raise
    except Exception as err:  # noqa: BLE001 - any decoder failure means the document is unreadable
        raise UnreadableDocument() from err


def _bounded(image: Image.Image) -> Image.Image:
    if max(image.size) <= MAX_SIDE:
        return image
    image = image.copy()
    image.thumbnail((MAX_SIDE, MAX_SIDE))
    return image


def recognise(image: Image.Image, language: str, timeout_s: float) -> Page:
    langs = TESSERACT_LANGUAGES[language]
    if language != "en":
        langs = f"{langs}+eng"
    data = pytesseract.image_to_data(
        image, lang=langs, output_type=pytesseract.Output.DICT, timeout=timeout_s
    )
    page = Page(image=image)
    parts: list[str] = []
    length = 0
    confidences: list[float] = []
    line_key = None
    for i, word in enumerate(data["text"]):
        word = (word or "").strip()
        conf = float(data["conf"][i])
        if not word or conf < 0:
            continue
        key = (data["block_num"][i], data["par_num"][i], data["line_num"][i])
        if parts:
            sep = " " if key == line_key else "\n"
            parts.append(sep)
            length += len(sep)
        line_key = key
        parts.append(word)
        page.words.append(
            Word(
                start=length,
                end=length + len(word),
                box=(data["left"][i], data["top"][i], data["width"][i], data["height"][i]),
            )
        )
        length += len(word)
        confidences.append(conf)
    page.text = "".join(parts)
    page.confidence = round(sum(confidences) / len(confidences), 1) if confidences else None
    return page


def mask(page: Page, spans: list[dict]) -> str:
    """Black boxes over every OCR word that overlaps a detected span; returns base64 PNG."""
    image = page.image.copy()
    draw = ImageDraw.Draw(image)
    for span in spans:
        for word in page.words:
            if word.start < span["end"] and span["start"] < word.end:
                left, top, width, height = word.box
                draw.rectangle(
                    (
                        left - MASK_PADDING,
                        top - MASK_PADDING,
                        left + width + MASK_PADDING,
                        top + height + MASK_PADDING,
                    ),
                    fill="black",
                )
    out = io.BytesIO()
    image.save(out, format="PNG")
    return base64.b64encode(out.getvalue()).decode("ascii")
