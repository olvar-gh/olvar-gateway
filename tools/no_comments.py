from __future__ import annotations

import ast
import io
import re
import subprocess
import sys
import tokenize
from collections import Counter
from contextlib import suppress
from graphlib import CycleError, TopologicalSorter
from pathlib import Path

ALLOWED_PYTHON = re.compile(
    r"# (?:noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*|type: ignore\[[\w-]+(?:,\s*[\w-]+)*\])\s*"
)
HASH_LANGUAGES = {".toml", ".yml", ".yaml"}
FIXABLE = {".py"} | HASH_LANGUAGES
EXECUTE = {"execute", "executemany", "executescript"}
UNKNOWN_SQL = "SQL statement is not statically known"


def _bindings(tree: ast.Module) -> Counter[str]:
    counts: Counter[str] = Counter()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            counts[node.id] += 1
        elif isinstance(node, ast.arg):
            counts[node.arg] += 1
        elif isinstance(node, ast.alias):
            counts[node.asname or node.name.partition(".")[0]] += 1
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            counts.update(node.names)
        elif isinstance(getattr(node, "name", None), str):
            counts[node.name] += 1
        elif hasattr(ast, "MatchMapping") and isinstance(node, ast.MatchMapping) and node.rest:
            counts[node.rest] += 1
    return counts


def _parts(node: ast.expr) -> list[ast.Constant | str] | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node]
    if not isinstance(node, ast.JoinedStr):
        return None
    parts = []
    for part in node.values:
        if isinstance(part, ast.Constant):
            parts.append(part)
        elif (
            isinstance(part, ast.FormattedValue)
            and isinstance(part.value, ast.Name)
            and part.conversion == -1
            and part.format_spec is None
        ):
            parts.append(part.value.id)
        else:
            return None
    return parts


def _constants(tree: ast.Module) -> dict[str, ast.expr]:
    counts = _bindings(tree)
    candidates = {}
    dependencies = TopologicalSorter()
    for stmt in tree.body:
        if not isinstance(stmt, (ast.Assign, ast.AnnAssign)) or stmt.value is None:
            continue
        parts = _parts(stmt.value)
        if parts is None:
            continue
        dependencies.add(stmt.value, *(part for part in parts if isinstance(part, str)))
        targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
        for target in targets:
            if isinstance(target, ast.Name) and counts[target.id] == 1:
                candidates[target.id] = stmt.value
                dependencies.add(target.id, stmt.value)
    with suppress(CycleError):
        dependencies.prepare()
    known = {}
    valid = set()
    while dependencies.is_active():
        ready = dependencies.get_ready()
        for item in ready:
            if isinstance(item, str):
                if candidates.get(item) in valid:
                    known[item] = candidates[item]
            elif all(not isinstance(part, str) or part in known for part in _parts(item)):
                valid.add(item)
        dependencies.done(*ready)
    return known


def _statements(tree: ast.Module, constants: dict[str, ast.expr]):
    for call in ast.walk(tree):
        if not (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr in EXECUTE
        ):
            continue
        arg = call.args[0] if call.args else None
        if isinstance(arg, ast.Name):
            yield call, constants.get(arg.id)
            continue
        parts = _parts(arg) if arg is not None else None
        if parts is None or any(isinstance(part, str) and part not in constants for part in parts):
            yield call, None
        else:
            yield call, arg


def _sqlite_name_char(c: str) -> bool:
    return c.isalnum() or c in "_$" or not c.isascii()


def _sqlite_chunk(text: str, state: str) -> tuple[str, list[tuple[int, int]]]:
    spans = []
    i = 0
    start = None
    if state in ("-", "/"):
        pair = state + text[0]
        if pair in ("--", "/*"):
            state = pair
            i = 1
        else:
            state = ""
    while i < len(text):
        c = text[i]
        if state in ("prefix", "parameter", "parameter colon", "identifier"):
            if _sqlite_name_char(c):
                if state != "identifier":
                    state = "parameter"
            elif state == "parameter" and c == ":":
                state = "parameter colon"
            elif state == "parameter colon" and c == ":":
                state = "parameter"
            elif state == "parameter" and c == "(":
                state = "suffix"
            else:
                state = ""
                continue
        elif state == "suffix":
            if c in ") \t\r\n\v\f":
                state = ""
        elif state == "--":
            if c == "\n":
                if start is not None:
                    spans.append((start, i))
                start = None
                state = ""
        elif state in ("/*", "*"):
            if state == "*" and c == "/":
                if start is not None:
                    spans.append((start, i + 1))
                start = None
                state = ""
            else:
                state = "*" if c == "*" else "/*"
        elif state:
            if c == state:
                state = ""
        elif c in "$:@#":
            state = "prefix"
        elif _sqlite_name_char(c):
            state = "identifier"
        elif c == "[":
            state = "]"
        elif c in "\"'`":
            state = c
        elif text.startswith(("--", "/*"), i):
            start = i
            state = text[i : i + 2]
            i += 1
        elif i + 1 == len(text) and c in "-/":
            state = c
        i += 1
    if start is not None:
        spans.append((start, len(text)))
    return state, spans


def _sql_spans(roots: set[ast.expr], constants: dict[str, ast.expr]):
    children = {}
    first = {}
    for node in dict.fromkeys([*constants.values(), *roots]):
        parts = []
        for part in _parts(node):
            if isinstance(part, str):
                part = constants[part]
            if isinstance(part, ast.Constant):
                first[part] = part.value[:1]
            if first[part]:
                parts.append(part)
        children[node] = parts
        first[node] = first[parts[0]] if parts else ""

    cache = {}
    for root in roots:
        state = ""
        previous = None
        stack = [root]
        while stack:
            item = stack.pop()
            if isinstance(item, tuple):
                cache[item] = state, previous
                continue
            if not first[item]:
                continue
            if state in ("-", "/") and state + first[item] in ("--", "/*"):
                end = len(previous.value)
                yield previous, end - 1, end
            key = (item, state)
            if key in cache:
                state, previous = cache[key]
            elif isinstance(item, ast.Constant):
                state, spans = _sqlite_chunk(item.value, state)
                for start, end in spans:
                    yield item, start, end
                previous = item
                cache[key] = state, previous
            else:
                stack.append(key)
                stack.extend(reversed(children[item]))


_LITERAL_START = re.compile(r"""(?i)([frub]*)('{3}|"{3}|'|")""")
_ESCAPE = re.compile(r"""\\(?:[0-7]{1,3}|x..|u....|U........|N\{[^}]+\}|[abfnrtv'"\\]|\n)""")


def _literal_positions(tokens, indices, text, start, stop):
    if start not in indices:
        fragment = "(" + text[start:stop] + ")"
        offsets = [start - 1]
        for line in fragment.split("\n"):
            offsets.append(offsets[-1] + len(line) + 1)
        tokens = [
            (token, offsets[token.start[0] - 1] + token.start[1])
            for token in tokenize.generate_tokens(io.StringIO(fragment).readline)
        ]
        index = 0
    else:
        index = indices[start]
    raw = False
    while index < len(tokens):
        token, start = tokens[index]
        index += 1
        if start >= stop:
            break
        kind = tokenize.tok_name[token.type]
        formatted = False
        content = token.string
        if kind == "FSTRING_START":
            raw = "r" in content.lower()
            continue
        if kind == "STRING":
            prefix, quote = _LITERAL_START.match(content).groups()
            raw = "r" in prefix.lower()
            formatted = "f" in prefix.lower()
            skip = len(prefix) + len(quote)
            start += skip
            content = content[skip : -len(quote)]
        elif kind != "FSTRING_MIDDLE":
            continue
        limit = start + len(content)
        i = 0
        while i < len(content):
            begin = i
            if not raw and content[i] == "\\" and (escape := _ESCAPE.match(content, i)):
                i = escape.end()
                if content[begin + 1] == "\n":
                    continue
            elif formatted and content.startswith(("{{", "}}"), i):
                i += 2
            elif formatted and content[i] == "{":
                i = content.index("}", i) + 1
                continue
            else:
                i += 1
            yield start + begin, start + i, limit


def python_comments(text: str, *, include_sql: bool = True) -> list[tuple[int, int, int]]:
    lines = text.split("\n")
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line) + 1)
    tokens = []
    indices = {}
    found = {}
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        row, col = token.start
        start = offsets[row - 1] + col
        indices[start] = len(tokens)
        tokens.append((token, start))
        if token.type != tokenize.COMMENT:
            continue
        if row == 1 and token.string.startswith("#!"):
            continue
        if not ALLOWED_PYTHON.fullmatch(token.string):
            found[start] = start + len(token.string)
    if not include_sql:
        return [(t.start[0], pos, found[pos]) for t, pos in tokens if pos in found]

    columns = {}

    def offset(row, byte):
        line = lines[row - 1]
        if not line.isascii():
            if row not in columns:
                mapping = {0: 0}
                cursor = 0
                for i, char in enumerate(line):
                    cursor += len(char.encode())
                    mapping[cursor] = i + 1
                columns[row] = mapping
            byte = columns[row][byte]
        return offsets[row - 1] + byte

    tree = ast.parse(text)
    constants = _constants(tree)
    roots = set()
    unknown = Counter()
    for call, statement in _statements(tree, constants):
        if statement is None:
            unknown[offset(call.lineno, call.col_offset)] += 1
        else:
            roots.add(statement)

    spans = {}
    for literal, start, end in _sql_spans(roots, constants):
        spans.setdefault(literal, set()).add((start, end))
    for node in roots.union(constants.values()):
        parts = [part for part in _parts(node) if isinstance(part, ast.Constant)]
        if not any(part in spans for part in parts):
            continue
        start = offset(node.lineno, node.col_offset)
        stop = offset(node.end_lineno, node.end_col_offset)
        positions = list(_literal_positions(tokens, indices, text, start, stop))
        base = 0
        for part in parts:
            for left, right in spans.get(part, ()):
                begin, _, limit = positions[base + left]
                end = positions[base + right - 1][1]
                found[begin] = min(end, limit)
            base += len(part.value)
    result = []
    for row in range(1, len(lines) + 1):
        for pos in range(offsets[row - 1], offsets[row]):
            if pos in found:
                result.append((row, pos, found[pos]))
            if pos in unknown:
                result.extend([(row, pos, pos)] * unknown[pos])
    return result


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
        if c in "\"'":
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
            if start == end:
                print(f"{path}:{line}: {UNKNOWN_SQL}")
            else:
                print(f"{path}:{line}: comment not allowed: {text[start : min(end, start + 80)]}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
