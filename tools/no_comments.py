import ast
import io
import re
import subprocess
import sys
import tokenize
from pathlib import Path

ALLOWED_PYTHON = re.compile(
    r"# (?:noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*|type: ignore\[[\w-]+(?:,\s*[\w-]+)*\])\s*"
)
HASH_LANGUAGES = {".toml", ".yml", ".yaml"}
FIXABLE = {".py"} | HASH_LANGUAGES
SQL_START = re.compile(
    r"(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW|TRIGGER|FUNCTION)|"
    r"ALTER\s+TABLE|DROP\s+TABLE|INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|"
    r"UPDATE\s+\w+\s+SET|WITH\s+\w+\s+AS|PRAGMA|"
    r"""SELECT(?=\s*(?:(?:DISTINCT|ALL)\s+)?(?:[0-9*'("$?]|\w+\s*\(|"""
    r"\w+(?:\.\w+)*\s*(?:,|\bAS\b|\bFROM\b)))|"
    r'(?:"[^"]+"|\w+)\s+(?:INTEGER|REAL|TEXT|BLOB|NUMERIC)'
    r"(?=\s*(?:,|NOT\s+NULL|PRIMARY\s+KEY|DEFAULT))"
    r")\b",
    re.IGNORECASE,
)


def _sql_literal_comments(sql: str, *, executed: bool) -> list[tuple[int, int, int]]:
    if "--" not in sql and "/*" not in sql:
        return []
    spans = sql_comments(sql)
    if executed or not spans:
        return spans
    parts = []
    cursor = 0
    for _, start, end in spans:
        parts.append(sql[cursor:start])
        cursor = end
    parts.append(sql[cursor:])
    return spans if SQL_START.match(" ".join(parts).lstrip()) else []


def python_comments(text: str, *, include_sql: bool = True) -> list[tuple[int, int, int]]:
    found = []
    lines = text.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    for tok in tokenize.generate_tokens(io.StringIO(text).readline):
        if tok.type != tokenize.COMMENT:
            continue
        if tok.start[0] == 1 and tok.string.startswith("#!"):
            continue
        if ALLOWED_PYTHON.fullmatch(tok.string):
            continue
        start = offsets[tok.start[0] - 1] + tok.start[1]
        found.append((tok.start[0], start, start + len(tok.string)))
    if not include_sql:
        return found
    tree = ast.parse(text)
    statements = {
        call.args[0]
        for call in ast.walk(tree)
        if isinstance(call, ast.Call)
        and isinstance(call.func, ast.Attribute)
        and call.func.attr in {"execute", "executemany", "executescript"}
        and call.args
    }
    for node in ast.walk(tree):
        if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
            continue
        sql = node.value
        spans = _sql_literal_comments(sql, executed=node in statements)
        if not spans:
            continue
        line = lines[node.lineno - 1]
        base = offsets[node.lineno - 1] + len(line.encode()[: node.col_offset].decode())
        source = ast.get_source_segment(text, node)
        cursor = 0
        for _, start, end in spans:
            comment = sql[start:end]
            index = source.find(comment, cursor)
            if index < 0:
                found.append(_span(text, base, base + len(source)))
            else:
                cursor = index + len(comment)
                found.append(_span(text, base + index, base + cursor))
    return sorted(found)


def _dollar_tag(text: str, i: int) -> str | None:
    j = i + 1
    while j < len(text) and (text[j].isalnum() or text[j] == "_"):
        j += 1
    if j < len(text) and text[j] == "$" and not text[i + 1 : i + 2].isdigit():
        return text[i : j + 1]
    return None


def _quoted_end(text: str, i: int, end: int) -> int | None:
    quote = text[i]
    escapes = quote == "'" and i > 0 and text[i - 1] in "eE"
    j = i + 1
    while j < end:
        if text[j] == quote:
            if j + 1 < end and text[j + 1] == quote:
                j += 2
                continue
            return j + 1
        if escapes and text[j] == "\\":
            j += 2
            continue
        j += 1
    return None


def _block_end(text: str, i: int, end: int) -> int:
    depth = 1
    j = i + 2
    while j < end and depth:
        if text.startswith("/*", j):
            depth += 1
            j += 2
        elif text.startswith("*/", j):
            depth -= 1
            j += 2
        else:
            j += 1
    return min(j, end)


def _line_end(text: str, i: int, end: int) -> int:
    stop = text.find("\n", i, end)
    return end if stop < 0 else stop


def _span(text: str, start: int, stop: int) -> tuple[int, int, int]:
    return (text.count("\n", 0, start) + 1, start, stop)


def _dollar_body_comments(text: str, start: int, end: int) -> list[tuple[int, int, int]]:
    found = []
    i = start
    while i < end:
        if text[i] in "\"'":
            i = _quoted_end(text, i, end) or i + 1
        elif text.startswith("--", i):
            stop = _line_end(text, i, end)
            found.append(_span(text, i, stop))
            i = stop
        elif text.startswith("/*", i):
            stop = _block_end(text, i, end)
            found.append(_span(text, i, stop))
            i = stop
        else:
            i += 1
    return found


def sql_comments(text: str) -> list[tuple[int, int, int]]:
    found = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if c == "'" or c == '"':
            i = _quoted_end(text, i, n) or n
        elif c == "$" and (tag := _dollar_tag(text, i)):
            body = i + len(tag)
            close = text.find(tag, body)
            body_end = n if close < 0 else close
            found.extend(_dollar_body_comments(text, body, body_end))
            i = n if close < 0 else close + len(tag)
        elif text.startswith("--", i):
            stop = _line_end(text, i, n)
            found.append(_span(text, i, stop))
            i = stop
        elif text.startswith("/*", i):
            stop = _block_end(text, i, n)
            found.append(_span(text, i, stop))
            i = stop
        else:
            i += 1
    return found


def hash_comments(text: str, *, toml: bool) -> list[tuple[int, int, int]]:
    found = []
    offset = 0
    for number, line in enumerate(text.splitlines(keepends=True), start=1):
        quote = None
        escaped = False
        for k, ch in enumerate(line):
            if escaped:
                escaped = False
            elif quote:
                if ch == "\\" and quote == '"':
                    escaped = True
                elif ch == quote:
                    quote = None
            elif ch in "\"'":
                quote = ch
            elif ch == "#" and (toml or k == 0 or line[k - 1] in " \t"):
                end = len(line.rstrip("\r\n"))
                found.append((number, offset + k, offset + end))
                break
        offset += len(line)
    return found


def comments_in(path: Path, text: str) -> list[tuple[int, int, int]]:
    if path.suffix == ".py":
        return python_comments(text)
    if path.suffix == ".sql":
        return sql_comments(text)
    if path.suffix in HASH_LANGUAGES:
        return hash_comments(text, toml=path.suffix == ".toml")
    return []


def strip(text: str, spans: list[tuple[int, int, int]]) -> str:
    for _, start, end in sorted(spans, key=lambda s: s[1], reverse=True):
        line_start = text.rfind("\n", 0, start) + 1
        line_end = text.find("\n", end)
        line_end = len(text) if line_end < 0 else line_end
        before = text[line_start:start]
        after = text[end:line_end]
        if not before.strip() and not after.strip():
            text = text[:line_start] + text[min(line_end + 1, len(text)) :]
        else:
            text = text[:line_start] + before.rstrip() + after + text[line_end:]
    return text


def tracked_files() -> list[Path]:
    out = subprocess.run(
        ["git", "ls-files", "-z"], check=True, capture_output=True, text=True
    ).stdout
    return [Path(p) for p in out.split("\0") if p]


def main(argv: list[str]) -> int:
    fix = "--fix" in argv
    failures = 0
    for path in tracked_files():
        if path.suffix not in {".py", ".sql"} | HASH_LANGUAGES or not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        if fix and path.suffix in FIXABLE:
            if path.suffix == ".py":
                spans = python_comments(text, include_sql=False)
            else:
                spans = comments_in(path, text)
            if spans:
                text = strip(text, spans)
                path.write_text(text, encoding="utf-8")
        spans = comments_in(path, text)
        failures += len(spans)
        for line, start, end in spans:
            print(f"{path}:{line}: comment not allowed: {text[start:end][:80]}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
