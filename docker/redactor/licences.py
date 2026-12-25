"""List the licence of every Python package installed in the redactor image.

  python licences.py            print a Markdown table
  python licences.py --check    fail on a licence that has not been reviewed

Run it inside the image, so models and transitive packages are included.
"""

import re
import sys
from importlib.metadata import distributions

# Licences reviewed for redistribution in the published image. MPL-2.0 applies per file and the
# packages are unmodified; their sources are on PyPI.
REVIEWED = re.compile(
    # "dependency licenses" is pypdfium2's summary for the notices of PDFium's own dependencies,
    # which its package includes: all permissive (Apache-2.0, BSD, MIT, Boost, zlib, FreeType).
    r"^(MIT|MIT-0|MIT-CMU|HPND|BSD|BSD-2-Clause|BSD-3-Clause|0BSD|Apache-2\.0|Apache 2\.0|ISC|PSF-2\.0|Python-2\.0"
    r"|CNRI-Python|MPL-2\.0|Zlib|CC0-1\.0|Unlicense|MIT License|BSD License|Apache Software License|ISC License.*"
    r"|Mozilla Public License 2\.0.*|Python Software Foundation License|Apache License 2\.0"
    r"|3-Clause BSD License|BSD 3-Clause License|The Unlicense.*|new BSD|dependency licenses)$",
    re.IGNORECASE,
)


def licence(meta) -> str:
    if meta.get("License-Expression"):
        return meta["License-Expression"]
    classifiers = [
        c.split(" :: ")[-1] for c in meta.get_all("Classifier") or [] if c.startswith("License ::") and "::" in c
    ]
    named = [c for c in classifiers if c != "OSI Approved"]
    if named:
        return " AND ".join(named)
    text = (meta.get("License") or "").strip()
    return text.splitlines()[0] if text else "UNKNOWN"


def main() -> None:
    rows = sorted({(d.metadata["Name"], d.version, licence(d.metadata)) for d in distributions()}, key=lambda r: r[0].lower())
    if "--check" not in sys.argv:
        print("| Package | Version | Licence |\n| --- | --- | --- |")
        print("\n".join(f"| {n} | {v} | {lic} |" for n, v, lic in rows))
        return
    bad = [r for r in rows if not all(REVIEWED.match(p.strip(" ()")) for p in re.split(r"\s+(?:AND|OR)\s+|,\s*", r[2]))]
    for n, v, lic in bad:
        print(f"not reviewed: {n} {v}: {lic}")
    print(f"{len(rows)} packages checked, {len(bad)} not reviewed")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
