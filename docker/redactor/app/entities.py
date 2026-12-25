"""Praetor's PII vocabulary and its mapping from Presidio entity names (ADR 0029).

Presidio names stay inside this service: the API speaks Praetor entity types only.
"""

from presidio_analyzer import predefined_recognizers as pr

# English and German only: both spaCy pipelines are MIT licensed. The es/fr/it/pt pipelines are
# GPL-3.0, LGPL-LR, CC BY-NC-SA 3.0 and CC BY-SA 4.0 (ADR 0029).
LANGUAGES = ("en", "de")

# Tesseract language packs per supported language.
TESSERACT_LANGUAGES = {"en": "eng", "de": "deu"}

PRAETOR_ENTITIES = (
    "PERSON",
    "LOCATION",
    "ORGANIZATION",
    "NATIONALITY",
    "DATE_TIME",
    "EMAIL",
    "PHONE",
    "PAYMENT_CARD",
    "IBAN",
    "BANK_ACCOUNT",
    "IP_ADDRESS",
    "URL",
    "CRYPTO_WALLET",
    "NATIONAL_ID",
    "PASSPORT_NUMBER",
    "DRIVER_LICENSE",
    "TAX_ID",
    "MEDICAL_ID",
    "PASSPORT_MRZ",
    "DOCUMENT_NUMBER",
)

# spaCy NER labels (after Presidio's own label mapping) to Praetor types.
NER_ENTITIES = {
    "PERSON": "PERSON",
    "LOCATION": "LOCATION",
    "ORGANIZATION": "ORGANIZATION",
    "NRP": "NATIONALITY",
    "DATE_TIME": "DATE_TIME",
}

# Predefined Presidio recognizers per Praetor type. Pattern recognizers are registered for every
# supported language: identifiers keep their shape whatever language surrounds them.
RECOGNIZERS = {
    "EMAIL": [pr.EmailRecognizer],
    "PHONE": [pr.PhoneRecognizer],
    "PAYMENT_CARD": [pr.CreditCardRecognizer],
    "IBAN": [pr.IbanRecognizer],
    "BANK_ACCOUNT": [pr.UsBankRecognizer, pr.AbaRoutingRecognizer],
    "IP_ADDRESS": [pr.IpRecognizer],
    "URL": [pr.UrlRecognizer],
    "CRYPTO_WALLET": [pr.CryptoRecognizer],
    "DATE_TIME": [pr.DateRecognizer],
    "NATIONAL_ID": [
        pr.UsSsnRecognizer,
        pr.UkNinoRecognizer,
        pr.EsNifRecognizer,
        pr.EsNieRecognizer,
        pr.ItFiscalCodeRecognizer,
        pr.ItIdentityCardRecognizer,
        pr.DeIdCardRecognizer,
        pr.PlPeselRecognizer,
        pr.FiPersonalIdentityCodeRecognizer,
        pr.InAadhaarRecognizer,
    ],
    "PASSPORT_NUMBER": [
        pr.UsPassportRecognizer,
        pr.UkPassportRecognizer,
        pr.EsPassportRecognizer,
        pr.ItPassportRecognizer,
        pr.DePassportRecognizer,
        pr.InPassportRecognizer,
    ],
    "DRIVER_LICENSE": [pr.UsLicenseRecognizer, pr.UkDrivingLicenceRecognizer, pr.ItDriverLicenseRecognizer],
    "TAX_ID": [pr.UsItinRecognizer, pr.DeTaxIdRecognizer, pr.InPanRecognizer],
    "MEDICAL_ID": [pr.NhsRecognizer, pr.MedicalLicenseRecognizer],
}
