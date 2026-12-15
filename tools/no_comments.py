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


def _sql_bindings(
    tree: ast.Module,
) -> tuple[set[ast.expr], dict[ast.FormattedValue, ast.Constant]]:
    fragments = {}
    statements = set()
    scopes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)

    def resolve(value: ast.expr, bindings: dict[str, ast.expr]) -> ast.expr:
        return bindings.get(value.id, value) if isinstance(value, ast.Name) else value

    def visit(node: ast.AST, bindings: dict[str, ast.expr]) -> None:
        if isinstance(node, ast.arg):
            bindings.pop(node.arg, None)
        elif (
            isinstance(node, ast.FormattedValue)
            and node.conversion in {-1, ord("s")}
            and node.format_spec is None
        ):
            value = resolve(node.value, bindings)
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                fragments[node] = value
        elif (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in {"execute", "executemany", "executescript"}
            and node.args
        ):
            statements.add(resolve(node.args[0], bindings))
        nested = []
        for child in ast.iter_child_nodes(node):
            if isinstance(child, scopes):
                nested.append(child)
            else:
                visit(child, bindings)
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
            value = resolve(node.value, bindings)
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    bindings[target.id] = value
        for scope in nested:
            visit(scope, bindings.copy())

    visit(tree, {})
    return statements, fragments


def _sql_template(
    text: str, node: ast.JoinedStr, fragments: dict[ast.FormattedValue, ast.Constant]
) -> tuple[str, str, list[tuple[int, int, ast.Constant]]]:
    sql = []
    original = []
    substitutions = []
    position = 0
    for part in node.values:
        if isinstance(part, ast.Constant):
            source = value = part.value
        else:
            source = ast.get_source_segment(text, part)
            if part in fragments:
                literal = fragments[part]
                substitutions.append((position, len(source), literal))
                value = literal.value
            else:
                value = "0" * len(source)
        sql.append(value)
        original.append(source)
        position += len(value)
    return "".join(sql), "".join(original), substitutions


def _comment_origin(
    node: ast.expr,
    original: str,
    substitutions: list[tuple[int, int, ast.Constant]],
    start: int,
    end: int,
) -> tuple[ast.expr, str, int, int]:
    for position, width, literal in reversed(substitutions):
        if position >= end:
            continue
        size = len(literal.value)
        if position <= start < position + size:
            return literal, literal.value, start - position, min(end - position, size)
        if start >= position + size:
            start += width - size
        end = max(position, end - size) + width
    return node, original, start, end


def _source_range(source: str, value: str, start: int, end: int) -> tuple[int, int]:
    content = source.find(value)
    if content >= 0:
        return content + start, content + end
    comment = value[start:end]
    marker = comment[:2]
    cursor = 0
    for _ in range(value.count(marker, 0, start) + 1):
        index = source.find(marker, cursor)
        if index < 0:
            return 0, len(source)
        cursor = index + len(marker)
    limit = min(len(source), index + len(comment))
    while cursor < limit and source[cursor] == comment[cursor - index]:
        cursor += 1
    return index, cursor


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
    statements, bindings = _sql_bindings(tree)
    fragments = {
        part for node in ast.walk(tree) if isinstance(node, ast.JoinedStr) for part in node.values
    }
    for node in ast.walk(tree):
        if isinstance(node, ast.JoinedStr):
            sql, original, substitutions = _sql_template(
                text, node, bindings if node in statements else {}
            )
        elif (
            isinstance(node, ast.Constant) and isinstance(node.value, str) and node not in fragments
        ):
            sql = original = node.value
            substitutions = []
        else:
            continue
        spans = _sql_literal_comments(sql, executed=node in statements)
        for _, start, end in spans:
            origin, value, start, end = _comment_origin(node, original, substitutions, start, end)
            line = lines[origin.lineno - 1]
            base = offsets[origin.lineno - 1] + len(line.encode()[: origin.col_offset].decode())
            source = ast.get_source_segment(text, origin)
            left, right = _source_range(source, value, start, end)
            found.append(_span(text, base + left, base + right))
    return sorted(set(found))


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
