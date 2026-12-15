from __future__ import annotations

import ast
import io
import re
import subprocess
import sys
import tokenize
from collections import Counter, defaultdict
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
MARKER = re.compile(r"--|/\*")
PREVIEW = 80


def _private_name(name: str, owner: str) -> str:
    if owner and name.startswith("__") and not name.endswith("__"):
        return f"_{owner}{name}"
    return name


def _bound_names(node: ast.AST):
    if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        yield node.id
    elif isinstance(node, ast.arg):
        yield node.arg
    elif isinstance(node, ast.alias):
        yield node.asname or node.name.partition(".")[0]
    elif isinstance(node, (ast.Global, ast.Nonlocal)):
        yield from node.names
    elif isinstance(getattr(node, "name", None), str):
        yield node.name
    elif hasattr(ast, "MatchMapping") and isinstance(node, ast.MatchMapping) and node.rest:
        yield node.rest


def _scoped_nodes(tree: ast.Module):
    stack = [(tree, "")]
    while stack:
        node, owner = stack.pop()
        yield node, owner
        if isinstance(node, ast.ClassDef):
            inner = node.name.lstrip("_")
            params = getattr(node, "type_params", ())
            header = "" if params else owner
            stack.extend((child, owner) for child in node.decorator_list)
            stack.extend((child, header) for child in node.bases + node.keywords)
            for param in params:
                yield param, inner
                stack.extend((child, header) for child in ast.iter_child_nodes(param))
            stack.extend((child, inner) for child in node.body)
        else:
            stack.extend((child, owner) for child in ast.iter_child_nodes(node))


def _resolve_names(tree: ast.Module) -> Counter[str]:
    counts: Counter[str] = Counter()
    for node, owner in _scoped_nodes(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            node.id = _private_name(node.id, owner)
        for name in _bound_names(node):
            counts[name] += 1
            resolved = _private_name(name, owner)
            if resolved != name:
                counts[resolved] += 1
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
    counts = _resolve_names(tree)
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


def _scan_markers(
    literal: ast.Constant,
    following: str,
    state: tuple[str, bool],
    reports: dict[tuple[ast.Constant, int], str],
) -> tuple[str, bool]:
    text = literal.value
    mode, skip = state
    window = text + following[:1]
    i = int(skip)
    while i < len(text):
        if mode == "--":
            end = text.find("\n", i)
            if end < 0:
                return mode, False
            i = end + 1
            mode = ""
        elif mode == "/*":
            end = window.find("*/", i)
            if end < 0:
                return mode, False
            i = end + 2
            mode = ""
        else:
            match = MARKER.search(window, i)
            if not match:
                break
            mode = match.group()
            start = match.start()
            line = (text[start : start + PREVIEW] + following)[:PREVIEW].partition("\n")[0]
            reports.setdefault((literal, start), line.rstrip())
            i = match.end()
    return mode, i > len(text)


def _sql_markers(
    roots: dict[ast.expr, None], constants: dict[str, ast.expr]
) -> dict[tuple[ast.Constant, int], str]:
    children = {}
    prefixes = {}
    for node in dict.fromkeys([*constants.values(), *roots]):
        parts = []
        for part in _parts(node):
            if isinstance(part, str):
                part = constants[part]
            if isinstance(part, ast.Constant):
                prefixes[part] = part.value[:PREVIEW]
            if prefixes[part]:
                parts.append(part)
        children[node] = parts
        prefixes[node] = "".join(prefixes[part] for part in parts)[:PREVIEW]

    reports = {}
    transitions = {}
    for root in roots:
        state = ("", False)
        stack = [(root, "")]
        while stack:
            item, following = stack.pop()
            if isinstance(item, tuple):
                transitions[item] = state
                continue
            if not prefixes[item]:
                continue
            boundary = following[:1] if following.startswith(("-", "*", "/")) else ""
            key = (item, state, boundary)
            if key in transitions:
                state = transitions[key]
            elif isinstance(item, ast.Constant):
                state = _scan_markers(item, following, state, reports)
                transitions[key] = state
            else:
                stack.append((key, ""))
                for part in reversed(children[item]):
                    stack.append((part, following))
                    following = (prefixes[part] + following)[:PREVIEW]
    return reports


def _adjacent_lines(text: str, markers: dict[tuple[ast.Constant, int], str]):
    multiline = {
        (node.lineno, node.end_lineno): node
        for node, _ in markers
        if node.lineno != node.end_lineno
    }
    if not multiline:
        return {}
    lines = {}
    group = []
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        if token.type in (tokenize.NL, tokenize.COMMENT):
            continue
        if token.type == tokenize.STRING and not token.string.lower().startswith(("f", "rf")):
            group.append(token)
            continue
        if len(group) > 1:
            node = multiline.get((group[0].start[0], group[-1].end[0]))
            if node is not None:
                position = 0
                for part in group:
                    end = position + len(ast.literal_eval(part.string))
                    for index in range(position, end):
                        if (node, index) in markers:
                            lines[node, index] = part.start[0]
                    position = end
        group.clear()
    return lines


def _python_spans(text: str) -> list[tuple[int, int, int]]:
    offsets = [0]
    for line in text.split("\n"):
        offsets.append(offsets[-1] + len(line) + 1)
    spans = []
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        if token.type != tokenize.COMMENT:
            continue
        row, col = token.start
        if row == 1 and token.string.startswith("#!"):
            continue
        if not ALLOWED_PYTHON.fullmatch(token.string):
            start = offsets[row - 1] + col
            spans.append((row, start, start + len(token.string)))
    return spans


def python_comments(text: str) -> list[tuple[int, str | None]]:
    text = text.removeprefix("\ufeff")
    by_line = defaultdict(list)
    for row, start, end in _python_spans(text):
        by_line[row].append(text[start:end])
    tree = ast.parse(text)
    constants = _constants(tree)
    roots = {}
    for call, statement in _statements(tree, constants):
        if statement is None:
            by_line[call.lineno].append(None)
        else:
            roots[statement] = None
    markers = _sql_markers(roots, constants)
    lines = _adjacent_lines(text, markers)
    for place, message in markers.items():
        by_line[lines.get(place, place[0].lineno)].append(message)
    return [
        (row, message) for row in range(1, text.count("\n") + 2) for message in by_line.get(row, ())
    ]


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


def comments_in(path: Path, text: str) -> list[tuple[int, str | None]]:
    if path.suffix == ".py":
        return python_comments(text)
    if path.suffix == ".sql":
        spans = sql_comments(text)
    elif path.suffix in HASH_LANGUAGES:
        spans = hash_comments(text, toml=path.suffix == ".toml")
    else:
        return []
    return [(row, text[start:end]) for row, start, end in spans]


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
        ["git", "ls-files", "-z"], check=True, capture_output=True, errors="surrogateescape"
    ).stdout
    return [Path(p) for p in out.split("\0") if p]


def _check_file(path: Path, fix: bool) -> list[tuple[int, str | None]]:
    original = text = path.read_text(encoding="utf-8")
    if fix and path.suffix in FIXABLE:
        if path.suffix == ".py":
            source = text.removeprefix("\ufeff")
            spans = _python_spans(source)
            if spans:
                ast.parse(source)
                bom = "\ufeff" if original.startswith("\ufeff") else ""
                text = bom + strip(source, spans)
        else:
            text = strip(text, hash_comments(text, toml=path.suffix == ".toml"))
    reports = comments_in(path, text)
    if text != original:
        path.write_text(text, encoding="utf-8")
    return reports


def main(argv: list[str]) -> int:
    fix = "--fix" in argv
    failures = 0
    for path in tracked_files():
        if path.suffix not in {".py", ".sql"} | HASH_LANGUAGES or not path.is_file():
            continue
        try:
            reports = _check_file(path, fix)
        except (
            OSError,
            SyntaxError,
            tokenize.TokenError,
            ValueError,
            RecursionError,
            OverflowError,
            MemoryError,
        ):
            print(f"{path}:1: file cannot be checked")
            failures += 1
            continue
        failures += len(reports)
        for line, message in reports:
            if message is None:
                print(f"{path}:{line}: {UNKNOWN_SQL}")
            else:
                preview = message[:PREVIEW].encode("utf-8", errors="backslashreplace").decode()
                print(f"{path}:{line}: comment not allowed: {preview}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
