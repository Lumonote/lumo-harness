package sandbox

// Each adapter runs in the selected container. Only these fixed scripts are
// passed as arguments. The submitted document is always read from stdin.
func extraInterpreter(language string) []string {
	var script string
	switch language {
	case "sql":
		script = sqliteExplorer
	case "python-check":
		script = checkPython
	case "wat":
		script = runWAT
	case "html-check":
		script = checkHTML
	default:
		return nil
	}
	return []string{"python3", "-I", "-B", "-c", script}
}

// The SQLite authorizer applies to each statement, including internal
// operations such as the ATTACH used by VACUUM INTO. Keep extensions disabled
// and allow only known built-in functions in the image's SQLite build.
const sqliteExplorer = `
import sqlite3 as sql
import sys

db = sql.connect(":memory:", isolation_level=None)
if hasattr(db, "enable_load_extension"):
    db.enable_load_extension(False)
db.execute("PRAGMA temp_store=MEMORY")
db.execute("PRAGMA journal_mode=MEMORY")
db.execute("PRAGMA trusted_schema=OFF")
db.execute("PRAGMA max_page_count=4096")
db.setlimit(sql.SQLITE_LIMIT_ATTACHED, 0)
db.setlimit(sql.SQLITE_LIMIT_LENGTH, 1 << 20)
db.setlimit(sql.SQLITE_LIMIT_COLUMN, 128)

allowed = {
    sql.SQLITE_CREATE_TABLE, sql.SQLITE_CREATE_INDEX, sql.SQLITE_CREATE_VIEW,
    sql.SQLITE_DROP_TABLE, sql.SQLITE_DROP_INDEX, sql.SQLITE_DROP_VIEW,
    sql.SQLITE_INSERT, sql.SQLITE_DELETE, sql.SQLITE_UPDATE, sql.SQLITE_SELECT,
    sql.SQLITE_RECURSIVE, sql.SQLITE_TRANSACTION, sql.SQLITE_SAVEPOINT,
}
functions = set("""
abs avg cast ceil char coalesce concat count date datetime dense_rank floor
format glob group_concat hex if ifnull iif instr julianday lag lead length
like lower ltrim max min nullif printf quote rank replace round row_number
rtrim sign strftime substr substring sum time total trim typeof unicode
unixepoch upper
""".split())

def authorize(op, first, second, schema, source):
    if op == sql.SQLITE_FUNCTION:
        ok = (second or "").lower() in functions
    elif op == sql.SQLITE_READ:
        ok = schema in ("main", "temp") and not first.lower().startswith("pragma_")
    else:
        ok = op in allowed
    return sql.SQLITE_OK if ok else sql.SQLITE_DENY

db.set_authorizer(authorize)
steps = iter(range(5000))
db.set_progress_handler(lambda: next(steps, None) is None, 1000)

def statements(text):
    start = 0
    for i, char in enumerate(text):
        if char == ";" and sql.complete_statement(text[start:i+1]):
            yield text[start:i+1]
            start = i + 1
    if text[start:].strip():
        yield text[start:]

def cell(value):
    if value is None:
        return "NULL"
    if isinstance(value, bytes):
        return "0x" + value[:64].hex() + ("..." if len(value) > 64 else "")
    text = str(value)
    text = text[:160] + ("..." if len(text) > 160 else "")
    return text.replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")

remaining = 48 * 1024
def emit(fields):
    global remaining
    line = "\t".join(map(cell, fields))
    remaining -= len(line.encode("utf-8")) + 1
    if remaining < 0:
        print("Output truncated")
        sys.exit(0)
    print(line)

try:
    for number, stmt in enumerate(statements(sys.stdin.read()), 1):
        if number > 128:
            sys.exit("SQL statement limit exceeded")
        cursor = db.execute(stmt)
        if cursor.description:
            emit(col[0] for col in cursor.description)
            for index, row in enumerate(cursor):
                if index == 100:
                    emit(["Showing first 100 rows"])
                    break
                emit(row)
        elif cursor.rowcount >= 0:
            emit([str(cursor.rowcount) + " row(s) changed"])
    if remaining == 48 * 1024:
        print("OK")
except (sql.Error, ValueError) as err:
    sys.exit("SQL error: " + str(err))
finally:
    db.close()
`

const checkPython = `
import sys
try:
    compile(sys.stdin.read(), "<stdin>", "exec", dont_inherit=True)
except SyntaxError as err:
    sys.exit(f"SyntaxError at line {err.lineno}, column {err.offset}: {err.msg}")
print("Python syntax OK")
`

// Wasmtime accepts binary modules as well as text on stdin. Gate the input
// before starting it, disable the compilation cache, and grant no directories,
// network access, inherited environment or precompiled module support.
const runWAT = `
import subprocess
import sys
try:
    source = sys.stdin.buffer.read().decode("utf-8-sig")
except UnicodeDecodeError:
    sys.exit("Expected UTF-8 WebAssembly text")
if "\x00" in source or not source.lstrip().startswith(("(", ";;")):
    sys.exit("Expected WebAssembly text")
try:
    result = subprocess.run(["wasmtime", "run", "-C", "cache=n", "-"], input=source.encode("utf-8"))
except FileNotFoundError:
    sys.exit("Wasmtime CLI unavailable in sandbox image")
sys.exit(result.returncode)
`

const checkHTML = `
from collections import Counter
from html.parser import HTMLParser
import json
import sys

class Audit(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = Counter()
        self.missing = []
        self.links = []
        self.headings = []
        self.title = ""
        self.capture = None
        self.hidden = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if a.get("id"):
            self.ids[a["id"]] += 1
        if tag == "img" and "alt" not in a:
            self.missing.append({"line": self.getpos()[0], "src": (a.get("src") or "")[:120]})
        if tag in ("a", "area") and a.get("href") is not None:
            self.links.append(a["href"][:120])
        if tag in ("script", "style"):
            self.hidden = True
        if tag in ("title", "h1", "h2", "h3", "h4", "h5", "h6"):
            self.capture = tag
            self.parts = []

    def handle_data(self, data):
        if self.capture and not self.hidden:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self.hidden = False
        if tag == self.capture:
            text = " ".join("".join(self.parts).split())[:120]
            if tag == "title":
                self.title = self.title or text
            else:
                self.headings.append({"level": int(tag[1]), "text": text})
            self.capture = None

page = Audit()
page.feed(sys.stdin.read())
page.close()
duplicates = [key[:120] for key, count in page.ids.items() if count > 1]
report = {"title": page.title, "counts": {}}
for key, records in (("headings", page.headings), ("images_missing_alt", page.missing),
                     ("duplicate_ids", duplicates), ("links", page.links)):
    report["counts"][key] = len(records)
    report[key] = records[:20]
print(json.dumps(report, ensure_ascii=False, indent=2).replace("<", "\\u003c"))
`
