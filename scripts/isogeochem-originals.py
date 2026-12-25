"""Offline operator search for source audits. Never published or sent to a model."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import zipfile

ROOT = Path(__file__).resolve().parents[1] / ".local-data"
AUDIT = ROOT / "knowledge-audits/20261223-coverage"
CATALOG = ROOT / "knowledge-pilots/isogeochem-characterization-v1/catalog.sqlite"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("query", nargs="?")
    parser.add_argument("--open", metavar="RECORD")
    parser.add_argument("--interactive", action="store_true", help="Keep the index in memory for follow-up searches")
    parser.add_argument("--limit", type=int, default=12, choices=range(1, 51))
    args = parser.parse_args()
    if not args.query and not args.open:
        parser.error("Supply a query or --open RECORD")
    archive = AUDIT / "individual-originals.zip"
    expected = json.loads((AUDIT / "verified.json").read_text("utf8"))["files"][archive.name]
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected:
            raise ValueError("Archive checksum mismatch")
    with sqlite3.connect(CATALOG.as_uri() + "?mode=ro", uri=True) as catalog:
        rows = catalog.execute(
            "SELECT idx,record,sha,prior_stage,raw_thread FROM original WHERE disposition='candidate' ORDER BY idx"
        ).fetchall()
    with zipfile.ZipFile(archive) as raw, sqlite3.connect(":memory:") as db:
        index = [json.loads(line) for line in raw.read("originals.jsonl").splitlines()]

        def read(i, digest):
            item = index[i]
            data = raw.read("forum_content/" + item["filename"])
            if hashlib.sha256(data).hexdigest() != digest or item["sha256"] != digest:
                raise ValueError("Original digest mismatch")
            text = data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
            match = re.match(r"^Subject:([^\n]*)\nAuthor:[^\n]*\nDate:([^\n]*)\n={50}[ \t]*\n?", text)
            if not match:
                raise ValueError("Unexpected message header")
            return match[1].strip(), re.sub(r"\n={50}\s*\Z", "", text[match.end():]), match[2].strip()

        if args.open:
            item = next((row for row in rows if row[1] == args.open), None)
            if not item:
                parser.error("No text for that record")
            i, record, digest, stage, thread = item
            subject, text, date = read(i, digest)
            print(json.dumps(dict(record=record, sha256=digest, stage=stage, date=date, subject=subject,
                                  related=[row[1] for row in rows if thread and row[4] == thread and row[1] != record],
                                  body=text), ensure_ascii=True))
            return
        db.execute("PRAGMA temp_store=memory")
        db.execute("CREATE VIRTUAL TABLE search USING fts5(subject,body,record UNINDEXED,stage UNINDEXED,tokenize='porter unicode61')")
        for i, record, digest, stage, _ in rows:
            subject, body, _ = read(i, digest)
            db.execute("INSERT INTO search VALUES (?,?,?,?)", (subject, body, record, stage))

        def search(question):
            tokens = re.findall(r'"([^"]+)"|(\w+)', question)
            terms = ['"' + (phrase or word) + '"' for phrase, word in tokens if phrase or len(word) > 1]
            if not terms:
                return
            for row in db.execute(
                    "SELECT record,stage,subject,snippet(search,1,'[',']','...',36) FROM search "
                    "WHERE search MATCH ? ORDER BY bm25(search,2,1),rowid LIMIT ?",
                    (" OR ".join(terms[:16]), args.limit)):
                print(json.dumps(dict(zip(("record", "stage", "subject", "excerpt"), row)), ensure_ascii=True))

        search(args.query)
        if args.interactive:
            while True:
                try:
                    question = input("Refine search (blank to finish) > ").strip()
                except EOFError:
                    break
                if not question:
                    break
                search(question)


if __name__ == "__main__":
    main()
