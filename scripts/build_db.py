import gzip
import hashlib
import json
import sqlite3
from pathlib import Path
import yaml

# --- 1. File locations ---
# __file__ is .../poem-search/scripts/build_db.py
# .parent is scripts/, and .parent.parent is the repo root.
ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "src"
SITE_DIR = ROOT / "site"

RAW_DB = SITE_DIR / "poems.sqlite"
GZ_DB = SITE_DIR / "poems.sqlite.gz"
META_FILE = SITE_DIR / "meta.json"


# --- 2. Date formatting helpers ---
# The YAML stores birth/death as separate pieces (era, known, num).
# These helpers turn them into one readable string like "525–455 BCE",
# "19th c.", or "b. 1846" — or "" when both dates are unknown.
def ordinal(n):
    # English exceptions: 11th, 12th, 13th (not 11st, 12nd, 13rd)
    if 10 <= (n % 100) <= 20:
        return f"{n}th"
    last_digit = n % 10
    if last_digit == 1:
        return f"{n}st"
    if last_digit == 2:
        return f"{n}nd"
    if last_digit == 3:
        return f"{n}rd"
    return f"{n}th"


def format_one_date(date_info, path, field_name):
    known = date_info["known"]
    era = date_info["era"]
    num = date_info["num"]

    # Unknown date shape seen in the corpus:
    #   known: UNKNOWN, era: NONE, num: null
    # Crash loudly if an UNKNOWN entry unexpectedly carries an era or number.
    if known == "UNKNOWN":
        if era != "NONE" or num is not None:
            raise ValueError(
                f"{path} ({field_name}): expected era='NONE' and num=None "
                f"for UNKNOWN, got era={era!r}, num={num!r}"
            )
        return None

    # For known dates, num must be present (not null).
    if num is None:
        raise ValueError(
            f"{path} ({field_name}): missing num for known={known!r}"
        )

    if known == "KNOWN_YEAR":
        text = str(num)
    elif known == "KNOWN_CENTURY":
        text = f"{ordinal(num)} c."
    else:
        raise ValueError(f"{path} ({field_name}): unknown 'known' value {known!r}")

    if era == "IS_BC":
        return f"{text} BCE"
    if era == "IS_AD":
        return text
    raise ValueError(f"{path} ({field_name}): unknown 'era' value {era!r}")


def format_dates(metadata, path):
    birth = format_one_date(metadata["birth"], path, "birth")
    death = format_one_date(metadata["death"], path, "death")

    # Both unknown -> empty string (index.html omits the parentheses).
    if birth is None and death is None:
        return ""

    # Only one known -> "b. 1846" or "d. 455 BCE".
    if death is None:
        return f"b. {birth}"
    if birth is None:
        return f"d. {death}"

    # Example: born and died in the 19th c. -> "19th c."
    if birth == death:
        return birth

    # Example: "525 BCE" and "455 BCE" -> "525–455 BCE"
    if birth.endswith(" BCE") and death.endswith(" BCE"):
        return f"{birth.removesuffix(' BCE')}\u2013{death}"

    # Example: "43 BCE" and "17" -> "43 BCE–17 CE"
    if birth.endswith(" BCE") and not death.endswith(" BCE"):
        return f"{birth}\u2013{death} CE"

    # Example: "530" and "582" -> "530–582"
    return f"{birth}\u2013{death}"


# --- 3. Find all YAML files ---
SITE_DIR.mkdir(parents=True, exist_ok=True)
yaml_files = sorted(SRC_DIR.rglob("*.yaml"))
if not yaml_files:
    raise SystemExit(f"No .yaml files found under {SRC_DIR}")


# --- 4. Start a fresh SQLite database and create its tables ---
# Delete any leftover raw .sqlite file so we never append onto old data.
if RAW_DB.exists():
    RAW_DB.unlink()

conn = sqlite3.connect(RAW_DB)

# Main table holding the actual poem data we display in search results.
conn.execute("""
    CREATE TABLE poems (
        id INTEGER PRIMARY KEY,
        poet_id TEXT NOT NULL,
        poem_id TEXT NOT NULL UNIQUE,
        poet TEXT NOT NULL,
        dates TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL
    )
""")

# FTS5 is SQLite's built-in keyword search index.
# content='poems' tells it to read text from the `poems` table instead of
# storing a second full copy of every poem inside the search index.
# tokenize='unicode61' splits on words cleanly without stemming ("die" won't match "dying").
conn.execute("""
    CREATE VIRTUAL TABLE poems_fts USING fts5(
        poet, title, text,
        content='poems',
        content_rowid='id',
        tokenize='unicode61'
    )
""")


# --- 5. Read every YAML file and insert its poems ---
# We use direct dict lookups (data["..."]) on purpose: if a field is missing
# or renamed, Python crashes immediately instead of silently skipping it.
seen_poets = set()
seen_poems = set()
poem_count = 0

for path in yaml_files:
    with open(path, "r", encoding="utf-8") as f:
        data = yaml.safe_load(f)

    poet_id = data["_poet"]
    if poet_id in seen_poets:
        raise ValueError(f"Duplicate _poet {poet_id!r} in {path}")
    seen_poets.add(poet_id)

    metadata = data["metadata"]
    poet_name = metadata["name"]
    dates = format_dates(metadata, path)

    for poem in data["poems"]:
        poem_id = poem["_poem"]
        if not poem_id:
            raise ValueError(f"Empty _poem in {path}")
        if poem_id in seen_poems:
            raise ValueError(f"Duplicate _poem {poem_id!r} in {path}")
        seen_poems.add(poem_id)

        title = poem["title"]
        text = "\n".join(poem["text"])

        conn.execute(
            "INSERT INTO poems (poet_id, poem_id, poet, dates, title, text) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (poet_id, poem_id, poet_name, dates, title, text),
        )
        poem_count += 1


# --- 6. Build and shrink the search index ---
# Because poems_fts points to `poems` (content='poems'), inserting into `poems`
# doesn't update the index automatically. 'rebuild' populates it in one go.
conn.execute("INSERT INTO poems_fts(poems_fts) VALUES('rebuild')")

# 'optimize' merges internal search index chunks for faster queries and smaller size.
conn.execute("INSERT INTO poems_fts(poems_fts) VALUES('optimize')")
conn.commit()

# DELETE journal mode makes sure SQLite doesn't expect extra -wal/-shm sidecar files,
# and VACUUM rewrites the database file to pack everything tightly with no wasted space.
conn.execute("PRAGMA journal_mode = DELETE")
conn.execute("VACUUM")
conn.close()


# --- 7. Gzip the database and write meta.json ---
# Compress the database ourselves so users download far fewer bytes.
# mtime=0 leaves out the current timestamp so identical data produces identical bytes.
db_bytes = RAW_DB.read_bytes()
GZ_DB.write_bytes(gzip.compress(db_bytes, compresslevel=9, mtime=0))

# Remove the uncompressed .sqlite file so only the .gz version gets deployed to Pages.
RAW_DB.unlink()

# Short hash lets index.html append ?v=<hash> to bust old browser caches on updates.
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