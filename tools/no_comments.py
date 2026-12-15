from __future__ import annotations

import ast
import io
import re
import subprocess
import sys
import tokenize
from collections import ChainMap
from pathlib import Path
from typing import NamedTuple

ALLOWED_PYTHON = re.compile(
    r"# (?:noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*|type: ignore\[[\w-]+(?:,\s*[\w-]+)*\])\s*"
)
HASH_LANGUAGES = {".toml", ".yml", ".yaml"}
FIXABLE = {".py"} | HASH_LANGUAGES
Bindings = ChainMap[str, "ast.expr | ast.ClassDef | None"]


def _references(tree: ast.Module) -> dict[ast.expr, ast.expr]:
    references: dict[ast.expr, ast.expr | ast.ClassDef | None] = {}
    members: dict[ast.ClassDef, dict[str, ast.expr | ast.ClassDef | None]] = {}

    def scope(root: ast.AST, bindings: Bindings) -> None:
        functions = []

        def visit(node: ast.AST, names: Bindings, owner: ast.ClassDef | None = None) -> None:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                functions.append((node, owner))
                if not isinstance(node, ast.Lambda):
                    names[node.name] = None
                return
            if isinstance(node, ast.ClassDef):
                body = names.new_child()
                for child in node.body:
                    visit(child, body, node)
                members[node] = body.maps[0]
                names[node.name] = node
                return
            if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                names = names.new_child()
                for generator in node.generators:
                    visit(generator, names, owner)
                for child in ast.iter_child_nodes(node):
                    if not isinstance(child, ast.comprehension):
                        visit(child, names, owner)
                return
            if isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
                for target in ast.walk(node.target):
                    if isinstance(target, ast.Name) and isinstance(target.ctx, ast.Store):
                        names[target.id] = None
            for child in ast.iter_child_nodes(node):
                visit(child, names, owner)
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                references[node] = names.get(node.id)
            elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
                cls = references.get(node.value)
                if isinstance(cls, ast.ClassDef):
                    references[node] = members[cls].get(node.attr)
            elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
                left = names.get(node.target.id)
                names[node.target.id] = (
                    ast.BinOp(left=left, op=node.op, right=node.value)
                    if isinstance(left, ast.expr)
                    else None
                )
            elif (
                isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr))
                and node.value is not None
            ):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    if isinstance(target, ast.Name):
                        names[target.id] = references.get(node.value, node.value)

        for child in ast.iter_child_nodes(root):
            visit(child, bindings)
        for function, owner in functions:
            local = bindings.new_child()
            args = function.args
            for arg in ast.iter_child_nodes(args):
                if isinstance(arg, ast.arg):
                    local[arg.arg] = None
            positional = args.posonlyargs + args.args
            if owner and positional and positional[0].arg in {"self", "cls"}:
                local[positional[0].arg] = owner
            scope(function, local)

    scope(tree, ChainMap())
    return {key: value for key, value in references.items() if isinstance(value, ast.expr)}


class _Statement(NamedTuple):
    node: ast.expr
    sql: str
    original: str
    substitutions: list[tuple[int, int, _Statement]]

    def origin(self, start: int, end: int) -> tuple[ast.expr, str, int, int]:
        for position, width, fragment in reversed(self.substitutions):
            if position >= end:
                continue
            size = len(fragment.sql)
            if position <= start < position + size:
                return fragment.origin(start - position, min(end - position, size))
            if start >= position + size:
                start += width - size
            end = max(position, end - size) + width
        return self.node, self.original, start, end


def sql_statements(tree: ast.Module, text: str) -> dict[ast.Call, _Statement]:
    references = _references(tree)

    def resolve(node: ast.expr) -> _Statement | None:
        node = references.get(node, node)
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return _Statement(node, node.value, node.value, [])
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            left = resolve(node.left)
            right = resolve(node.right)
            if left is None or right is None:
                return None
            return _Statement(
                node, left.sql + right.sql, "", [(0, 0, left), (len(left.sql), 0, right)]
            )
        if not isinstance(node, ast.JoinedStr):
            return None
        sql = []
        original = []
        substitutions = []
        position = 0
        for part in node.values:
            if isinstance(part, ast.Constant):
                source = value = part.value
            else:
                source = ast.get_source_segment(text, part)
                fragment = None
                if part.conversion in {-1, ord("s")} and (
                    part.format_spec is None or not part.format_spec.values
                ):
                    fragment = resolve(part.value)
                if fragment is None:
                    value = "?" * len(source)
                else:
                    substitutions.append((position, len(source), fragment))
                    value = fragment.sql
            sql.append(value)
            original.append(source)
            position += len(value)
        return _Statement(node, "".join(sql), "".join(original), substitutions)

    statements = {}
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in {"execute", "executemany", "executescript"}
            and node.args
        ):
            statement = resolve(node.args[0])
            if statement is not None:
                statements[node] = statement
    return statements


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
    for statement in sql_statements(ast.parse(text), text).values():
        for _, start, end in sql_comments(statement.sql):
            origin, value, start, end = statement.origin(start, end)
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
