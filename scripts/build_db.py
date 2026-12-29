import contextlib
import gzip
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

import yaml

# --- 1. File locations and constants ---
# __file__ is .../poem-search/scripts/build_db.py
ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "src"
SITE_DIR = ROOT / "site"

RAW_DB = SITE_DIR / "poems.sqlite"
GZ_DB = SITE_DIR / "poems.sqlite.gz"
META_FILE = SITE_DIR / "meta.json"

# Use libyaml's C loader when installed for faster builds; fall back cleanly to pure Python.
YAML_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

# Reserved highlight sentinels wrapped around matches by search.worker.js and
# converted to <mark> tags by index.html after HTML escaping. Any occurrence in
# source poem text would corrupt highlight tags.
MARK_CHARS = ("\u0001", "\u0002")


# --- 2. Validation and warning helpers ---
def warn(message):
    # Print soft anomalies to stderr so builds still succeed while surfacing issues in CI logs.
    print(f"WARNING: {message}", file=sys.stderr)


def check_no_markers(text, path, context):
    for ch in MARK_CHARS:
        if ch in text:
            raise ValueError(
                f"{path} ({context}): contains reserved control character {ch!r}"
            )


def as_text(value, path, context, *, allow_empty=True, allow_number=False):
    if isinstance(value, str):
        if not allow_empty and not value.strip():
            raise ValueError(f"{path} ({context}): expected non-empty string")
        check_no_markers(value, path, context)
        return value

    # YAML 1.1 parses unquoted Yes/No/On/Off/True/False as booleans; fail loudly
    # rather than silently inserting "True"/"False" into poem titles or text.
    if isinstance(value, bool):
        raise ValueError(
            f"{path} ({context}): got boolean {value!r} "
            "(if literal Yes/No/On/Off/True/False, wrap it in quotes in YAML)"
        )

    # Unquoted numeric titles/lines such as 1914 are harmless once converted to str.
    if allow_number and isinstance(value, (int, float)):
        warn(f"{path} ({context}): unquoted numeric value {value!r}; converting to string")
        return str(value)

    raise TypeError(
        f"{path} ({context}): expected string, got {type(value).__name__} ({value!r})"
    )


# --- 3. Date formatting helpers ---
def ordinal(n):
    # English exceptions: 11th, 12th, 13th (not 11st, 12nd, 13rd).
    if 10 <= (n % 100) <= 20:
        return f"{n}th"
    suffixes = {1: "st", 2: "nd", 3: "rd"}
    return f"{n}{suffixes.get(n % 10, 'th')}"


def parse_one_date(date_info, path, field_name):
    if not isinstance(date_info, dict):
        raise TypeError(
            f"{path} ({field_name}): expected mapping, got {type(date_info).__name__}"
        )

    known = date_info["known"]
    era = date_info["era"]
    num = date_info["num"]

    # Unknown entries must carry no stray era or number.
    if known == "UNKNOWN":
        if era != "NONE" or num is not None:
            raise ValueError(
                f"{path} ({field_name}): expected era='NONE' and num=None "
                f"for UNKNOWN, got era={era!r}, num={num!r}"
            )
        return None, known, era, num

    # Guard against bool because bool is a subclass of int in Python.
    if not isinstance(num, int) or isinstance(num, bool) or num <= 0:
        raise ValueError(
            f"{path} ({field_name}): expected positive integer num for "
            f"known={known!r}, got {num!r}"
        )

    if known == "KNOWN_YEAR":
        text = str(num)
    elif known == "KNOWN_CENTURY":
        text = f"{ordinal(num)} c."
    else:
        raise ValueError(f"{path} ({field_name}): unknown 'known' value {known!r}")

    if era == "IS_BC":
        return f"{text} BCE", known, era, num
    if era == "IS_AD":
        return text, known, era, num
    raise ValueError(f"{path} ({field_name}): unknown 'era' value {era!r}")


def format_dates(metadata, path):
    birth, b_known, b_era, b_num = parse_one_date(metadata["birth"], path, "birth")
    death, d_known, d_era, d_num = parse_one_date(metadata["death"], path, "death")

    # Surface reversed date spans without aborting the build on historical typos.
    if birth is not None and death is not None:
        if b_era == "IS_AD" and d_era == "IS_BC":
            warn(f"{path}: birth ({birth}) is after death ({death})")
        elif b_known == d_known and b_era == d_era:
            if (b_era == "IS_AD" and b_num > d_num) or (
                b_era == "IS_BC" and b_num < d_num
            ):
                warn(f"{path}: birth ({birth}) is after death ({death})")

    if birth is None and death is None:
        return ""
    if death is None:
        return f"b. {birth}"
    if birth is None:
        return f"d. {death}"
    if birth == death:
        return birth
    if birth.endswith(" BCE") and death.endswith(" BCE"):
        return f"{birth.removesuffix(' BCE')}\u2013{death}"
    if birth.endswith(" BCE") and not death.endswith(" BCE"):
        return f"{birth}\u2013{death} CE"
    return f"{birth}\u2013{death}"


def main():
    # --- 4. Find all YAML files ---
    SITE_DIR.mkdir(parents=True, exist_ok=True)
    yaml_files = sorted(SRC_DIR.rglob("*.yaml"))
    if not yaml_files:
        raise SystemExit(f"No .yaml files found under {SRC_DIR}")

    RAW_DB.unlink(missing_ok=True)

    # try...finally guarantees the temporary raw .sqlite file is deleted
    # even if a YAML error crashes the build halfway through.
    try:
        # --- 5. Create the SQLite database and tables ---
        with contextlib.closing(sqlite3.connect(RAW_DB)) as conn:
            # `letter` stores the top-level folder under src/ (e.g. "A", "B") so
            # the "Browse by poet" tree mirrors the repo layout without guessing
            # surnames in JavaScript. Storing it on each poem row avoids adding a
            # second table and compresses away almost completely under gzip.
            # UNIQUE (poet_id, poem_id) also creates an index with `poet_id` as
            # its leading column, making per-poet browse lookups fast.
            conn.execute("""
                CREATE TABLE poems (
                    id INTEGER PRIMARY KEY,
                    letter TEXT NOT NULL,
                    poet_id TEXT NOT NULL,
                    poem_id TEXT NOT NULL,
                    poet TEXT NOT NULL,
                    dates TEXT NOT NULL,
                    title TEXT NOT NULL,
                    text TEXT NOT NULL,
                    UNIQUE (poet_id, poem_id)
                )
            """)

            # External-content FTS5 index (reads text from `poems` instead of duplicating it).
            # `letter` is intentionally omitted here so full-text search ignores folder
            # buckets and column indices stay 0=poet, 1=title, 2=text in search.worker.js.
            conn.execute("""
                CREATE VIRTUAL TABLE poems_fts USING fts5(
                    poet, title, text,
                    content='poems',
                    content_rowid='id',
                    tokenize='unicode61'
                )
            """)

            # --- 6. Read every YAML file and insert its poems ---
            seen_poets = set()
            poem_count = 0

            for path in yaml_files:
                with open(path, "r", encoding="utf-8") as f:
                    data = yaml.load(f, Loader=YAML_LOADER)

                if not isinstance(data, dict):
                    raise ValueError(f"{path}: expected top-level YAML mapping")

                # Derive the browse-tree letter directly from the file's top-level
                # directory under src/ (e.g. src/b/william_blake.yaml -> "B").
                # Files placed straight inside src/ without a letter folder fall under "#".
                rel_parts = path.relative_to(SRC_DIR).parts
                letter = rel_parts[0].upper() if len(rel_parts) > 1 else "#"

                poet_id = as_text(data["_poet"], path, "_poet", allow_empty=False)
                if poet_id != path.stem:
                    warn(f"{path}: _poet {poet_id!r} does not match filename stem {path.stem!r}")
                if poet_id in seen_poets:
                    raise ValueError(f"Duplicate _poet {poet_id!r} in {path}")
                seen_poets.add(poet_id)

                metadata = data["metadata"]
                if not isinstance(metadata, dict):
                    raise TypeError(f"{path} (metadata): expected mapping")

                poet_name = as_text(
                    metadata["name"], path, "metadata.name", allow_empty=False
                )
                dates = format_dates(metadata, path)

                poems = data["poems"]
                if not isinstance(poems, list):
                    raise TypeError(f"{path} (poems): expected list")
                if not poems:
                    warn(f"{path}: contains no poems")

                # Reset per poet so different poets may share a _poem slug.
                seen_poems = set()

                for poem in poems:
                    if not isinstance(poem, dict):
                        raise TypeError(f"{path} (poems entry): expected mapping")

                    poem_id = as_text(poem["_poem"], path, "_poem", allow_empty=False)
                    if poem_id in seen_poems:
                        raise ValueError(
                            f"Duplicate _poem {poem_id!r} for poet {poet_id!r} in {path}"
                        )
                    seen_poems.add(poem_id)

                    title = as_text(
                        poem["title"],
                        path,
                        f"{poem_id}.title",
                        allow_empty=True,
                        allow_number=True,
                    )
                    lines = poem["text"]
                    if not isinstance(lines, list):
                        raise TypeError(
                            f"{path} ({poem_id}): expected 'text' to be a list, "
                            f"got {type(lines).__name__}"
                        )
                    cleaned_lines = [
                        as_text(
                            line,
                            path,
                            f"{poem_id}.text[{i}]",
                            allow_empty=True,
                            allow_number=True,
                        )
                        for i, line in enumerate(lines, 1)
                    ]
                    text = "\n".join(cleaned_lines)

                    # Include `letter` alongside the poet and poem fields so the
                    # worker can assemble the A-Z browse tree straight from `poems`.
                    conn.execute(
                        "INSERT INTO poems (letter, poet_id, poem_id, poet, dates, title, text) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (letter, poet_id, poem_id, poet_name, dates, title, text),
                    )
                    poem_count += 1

            # --- 7. Build and shrink the search index ---
            conn.execute("INSERT INTO poems_fts(poems_fts) VALUES('rebuild')")
            conn.execute("INSERT INTO poems_fts(poems_fts) VALUES('optimize')")
            conn.commit()

            # Keep DELETE journal mode (no -wal/-shm sidecars), then VACUUM tightly.
            conn.execute("PRAGMA journal_mode = DELETE")
            conn.execute("VACUUM")

        db_bytes = RAW_DB.read_bytes()
    finally:
        RAW_DB.unlink(missing_ok=True)

    # --- 8. Gzip deterministically and write meta.json ---
    # mtime=0 omits the build timestamp so identical inputs produce identical bytes.
    GZ_DB.write_bytes(gzip.compress(db_bytes, compresslevel=9, mtime=0))

    digest = hashlib.sha256(db_bytes).hexdigest()[:12]
    meta = {
        "hash": digest,
        "poems": poem_count,
        "poets": len(seen_poets),
        "bytes_raw": len(db_bytes),
        "bytes_gz": GZ_DB.stat().st_size,
    }
    META_FILE.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")

    print(
        f"Built {poem_count} poems from {len(seen_poets)} poets: "
        f"{meta['bytes_gz']:,} bytes gz (hash {digest})"
    )


if __name__ == "__main__":
    main()