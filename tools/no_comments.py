from __future__ import annotations

import ast
import io
import re
import subprocess
import sys
import tokenize
from collections import ChainMap
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple

ALLOWED_PYTHON = re.compile(
    r"# (?:noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*|type: ignore\[[\w-]+(?:,\s*[\w-]+)*\])\s*"
)
HASH_LANGUAGES = {".toml", ".yml", ".yaml"}
FIXABLE = {".py"} | HASH_LANGUAGES
EXECUTE = {"execute", "executemany", "executescript"}


class _Choice(NamedTuple):
    branch: object
    arms: tuple[Binding, ...]


if TYPE_CHECKING:
    Binding = ast.expr | ast.ClassDef | _Choice | None
Bindings = ChainMap[str, "Binding"]


def _transform(
    value: Binding, operation: Callable[[ast.expr | ast.ClassDef | None], Binding]
) -> Binding:
    if isinstance(value, _Choice):
        return _Choice(value.branch, tuple(_transform(arm, operation) for arm in value.arms))
    return operation(value)


def _merge(names: Bindings, paths: list[Bindings]) -> bool:
    if not paths:
        return False
    branch = object()
    for key in set().union(*(path.maps[0] for path in paths)):
        arms = tuple(path.get(key) for path in paths)
        names[key] = arms[0] if all(arm is arms[0] for arm in arms) else _Choice(branch, arms)
    return True


def _references(tree: ast.Module) -> dict[ast.expr, Binding]:
    references: dict[ast.expr, Binding] = {}
    members: dict[ast.ClassDef, dict[str, Binding]] = {}

    def bind(target: ast.expr, value: Binding, names: Bindings) -> None:
        if isinstance(target, ast.Name):
            names[target.id] = value
        elif isinstance(target, ast.Starred):
            bind(target.value, None, names)
        elif isinstance(target, (ast.Tuple, ast.List)):
            star = next(
                (i for i, item in enumerate(target.elts) if isinstance(item, ast.Starred)), None
            )

            def element(source, index):
                if not isinstance(source, (ast.Tuple, ast.List)):
                    return None
                if star is not None and index > star:
                    index -= len(target.elts)
                if not -len(source.elts) <= index < len(source.elts):
                    return None
                item = source.elts[index]
                return references.get(item, item)

            for i, item in enumerate(target.elts):
                bind(item, _transform(value, lambda arm, index=i: element(arm, index)), names)

    def scope(root: ast.AST, bindings: Bindings) -> None:
        functions = []

        def block(body: list[ast.stmt], names: Bindings, owner: ast.ClassDef | None) -> bool:
            return all(visit(child, names, owner) for child in body)

        def visit(node: ast.AST, names: Bindings, owner: ast.ClassDef | None = None) -> bool:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                functions.append((node, owner))
                if not isinstance(node, ast.Lambda):
                    names[node.name] = None
                return True
            if isinstance(node, ast.ClassDef):
                body = names.new_child()
                block(node.body, body, node)
                members[node] = body.maps[0]
                names[node.name] = node
                return True
            if isinstance(node, ast.If):
                visit(node.test, names, owner)
                paths = []
                for arm in (node.body, node.orelse):
                    branch = names.copy()
                    if block(arm, branch, owner):
                        paths.append(branch)
                return _merge(names, paths)
            if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
                visit(node.test if isinstance(node, ast.While) else node.iter, names, owner)
                body = names.copy()
                if not isinstance(node, ast.While):
                    bind(node.target, None, body)
                if any(
                    isinstance(child, ast.Call)
                    and isinstance(child.func, ast.Attribute)
                    and child.func.attr in EXECUTE
                    for stmt in node.body
                    for child in ast.walk(stmt)
                ):
                    previous = body.copy()
                    if block(deepcopy(node.body), previous, owner):
                        _merge(body, [body, previous])
                        if not isinstance(node, ast.While):
                            bind(node.target, None, body)
                if block(node.body, body, owner):
                    _merge(names, [names, body])
                return block(node.orelse, names, owner)
            if isinstance(node, (ast.With, ast.AsyncWith)):
                for item in node.items:
                    visit(item.context_expr, names, owner)
                    if item.optional_vars:
                        bind(item.optional_vars, None, names)
                return block(node.body, names, owner)
            if isinstance(node, ast.Try) or (
                hasattr(ast, "TryStar") and isinstance(node, ast.TryStar)
            ):
                paths = []
                success = names.copy()
                completed = block(node.body, success, owner)
                exceptional = success.copy()
                if completed:
                    _merge(exceptional, [names, success])
                    if block(node.orelse, success, owner):
                        paths.append(success)
                for handler in node.handlers:
                    branch = exceptional.copy()
                    if handler.name:
                        branch[handler.name] = None
                    if block(handler.body, branch, owner):
                        paths.append(branch)
                if not paths:
                    block(node.finalbody, success, owner)
                    return False
                _merge(names, paths)
                return block(node.finalbody, names, owner)
            if hasattr(ast, "Match") and isinstance(node, ast.Match):
                visit(node.subject, names, owner)
                paths = []
                for case in node.cases:
                    branch = names.copy()
                    for capture in ast.walk(case.pattern):
                        if isinstance(capture, (ast.MatchAs, ast.MatchStar)) and capture.name:
                            branch[capture.name] = None
                    if case.guard:
                        visit(case.guard, branch, owner)
                    if block(case.body, branch, owner):
                        paths.append(branch)
                    if (
                        isinstance(case.pattern, ast.MatchAs)
                        and case.pattern.pattern is None
                        and not case.guard
                    ):
                        break
                else:
                    paths.append(names)
                return _merge(names, paths)
            if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                names = names.new_child()
                for generator in node.generators:
                    visit(generator.iter, names, owner)
                    bind(generator.target, None, names)
                    for condition in generator.ifs:
                        visit(condition, names, owner)
                for child in ast.iter_child_nodes(node):
                    if not isinstance(child, ast.comprehension):
                        visit(child, names, owner)
                return True
            for child in ast.iter_child_nodes(node):
                visit(child, names, owner)
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                references[node] = names.get(node.id)
            elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
                references[node] = _transform(
                    references.get(node.value),
                    lambda cls: (
                        members[cls].get(node.attr) if isinstance(cls, ast.ClassDef) else None
                    ),
                )
            elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
                names[node.target.id] = _transform(
                    names.get(node.target.id),
                    lambda left: (
                        ast.BinOp(left=left, op=node.op, right=node.value)
                        if isinstance(left, ast.expr)
                        else None
                    ),
                )
            elif (
                isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr))
                and node.value is not None
            ):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    bind(target, references.get(node.value, node.value), names)
            return not isinstance(node, (ast.Return, ast.Raise))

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
    return references


class _Statement(NamedTuple):
    node: ast.expr
    sql: str
    original: str
    substitutions: list[tuple[int, int, _Statement]]
    alternatives: tuple[_Statement | None, ...] = ()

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


def _string_interpolation(part: ast.FormattedValue) -> bool:
    if part.conversion not in {-1, ord("s")}:
        return False
    if part.format_spec is None:
        return True
    return all(
        isinstance(item, ast.Constant) and item.value == "s" for item in part.format_spec.values
    )


def sql_statements(tree: ast.Module, text: str) -> dict[ast.Call, _Statement]:
    references = _references(tree)

    def resolve(expression: ast.expr) -> _Statement | None:
        node = references.get(expression, expression)
        while isinstance(node, _Choice):
            if node.branch not in selected:
                for i in range(1, len(node.arms)):
                    pending.append({**selected, node.branch: i})
                selected[node.branch] = 0
            node = node.arms[selected[node.branch]]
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
                fragment = resolve(part.value) if _string_interpolation(part) else None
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
            and node.func.attr in EXECUTE
            and node.args
        ):
            first = None
            alternatives = []
            pending: list[dict[object, int]] = [{}]
            while pending:
                selected = pending.pop()
                statement = resolve(node.args[0])
                if first is None and statement is not None:
                    first = statement
                else:
                    alternatives.append(statement)
            if first is not None:
                statements[node] = first._replace(alternatives=tuple(alternatives))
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
    statements = sql_statements(ast.parse(text), text)
    for statement in (
        variant for first in statements.values() for variant in (first, *first.alternatives)
    ):
        if statement is None:
            continue
        for _, start, end in sql_comments(statement.sql, sqlite=True):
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


def _quoted_end(text: str, i: int, end: int, *, sqlite: bool = False) -> int | None:
    quote = text[i]
    escapes = not sqlite and quote == "'" and i > 0 and text[i - 1] in "eE"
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


def sql_comments(text: str, *, sqlite: bool = False) -> list[tuple[int, int, int]]:
    found = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if sqlite and c == "[":
            i = text.find("]", i + 1) + 1 or n
        elif c in "\"'" or (sqlite and c == "`"):
            i = _quoted_end(text, i, n, sqlite=sqlite) or n
        elif not sqlite and c == "$" and (tag := _dollar_tag(text, i)):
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
            if sqlite:
                close = text.find("*/", i + 2)
                stop = n if close < 0 else close + 2
            else:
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
