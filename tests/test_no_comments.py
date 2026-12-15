import ast
import importlib.util
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "no_comments", Path(__file__).resolve().parents[1] / "tools" / "no_comments.py"
)
assert SPEC and SPEC.loader
no_comments = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(no_comments)

LINE = "--"
BLOCK = "/*"


def found(name: str, text: str) -> list[str]:
    return [text[s:e] for _, s, e in no_comments.comments_in(Path(name), text)]


def test_sql_strings_identifiers_and_dollar_quotes_are_code():
    text = (
        "select 'a -- b', \"c--d\", E'it\\'s -- x' from t;\n"
        f"create function f() returns int language sql as $fn$ select 1 {LINE} inside\n$fn$;\n"
        f"select 1; {BLOCK} outer {BLOCK} nested */ still */ select 2;\n"
        "comment on column t.c is 'kept -- text';\n"
    )
    assert found("a.sql", text) == ["-- inside", "/* outer /* nested */ still */"]


def test_python_directives_and_shebang_are_allowed():
    text = (
        "#!/usr/bin/env python\nx = '#not'  # noqa: E501\n"
        "y = 1  # note\nz = 2  # type: ignore[assignment]\n"
    )
    assert found("a.py", text) == ["# note"]


def test_python_directives_require_codes_and_cannot_hide_prose():
    invalid = [
        "# noqa:",
        "# noqa: later",
        "# noqa: E501  # note",
        "# type: ignore[]",
        "# type: ignore[x",
    ]
    text = "x = 1  # noqa: F401, E501\ny = 2  # type: ignore[arg-type, assignment]\n"
    text += "".join(f"z = 3  {comment}\n" for comment in invalid)
    assert found("a.py", text) == invalid


def test_hash_languages_skip_quotes_and_anchors():
    text = 'url = "https://x/#frag"\nkey = 1 # trailing\n# full line\nrun: echo "${#arr[@]}"\n'
    assert found("a.toml", text) == ["# trailing", "# full line"]


def test_hash_comments_respect_escaped_quotes_and_toml_spacing():
    value = r'"quoted \" # still in the value"'
    assert found("a.toml", f"key = {value}# trailing\n") == ["# trailing"]
    assert found("a.yml", f"key: {value} # trailing\nurl: https://example.org/#ok\n") == [
        "# trailing"
    ]


def test_strip_removes_full_lines_and_trailing_comments():
    text = "x = 1  # trailing\n# full\ny = 2\n"
    spans = no_comments.comments_in(Path("a.py"), text)
    assert no_comments.strip(text, spans) == "x = 1\ny = 2\n"


def test_comment_inside_an_untagged_dollar_body_is_reported():
    assert found("a.sql", f"select $$a {LINE} b$$;") == ["-- b"]


def test_trailing_comment_after_a_tagged_literal_with_an_apostrophe_is_reported():
    assert found("a.sql", f"select $txt$it's fine$txt$; {LINE} real") == ["-- real"]


def test_function_body_comment_is_reported():
    text = f"create function f() returns int language sql as $x$select 1; {LINE} real\n$x$;"
    assert found("a.sql", text) == ["-- real"]


def test_apostrophe_in_quoted_identifier_cannot_hide_a_following_comment():
    query = f"""select 1 as "it's" {BLOCK} real */ where 'a' = 'a';"""
    assert found("a.sql", query) == ["/* real */"]
    body = f"create function f() returns int language sql as $fn$ {query} $fn$;"
    assert found("a.sql", body) == ["/* real */"]


def test_dollar_body_ends_only_at_its_own_tag():
    text = f"select $a$ $b$ {BLOCK} x */ $b$ $a$; select 1; {LINE} after\n"
    assert found("a.sql", text) == ["/* x */", "-- after"]


def test_markers_inside_single_quoted_strings_are_code():
    assert found("a.sql", "select 'https://x/--', $f$ 'a -- b /* c' $f$;") == []


def test_fix_reports_sql_and_never_rewrites_it(tmp_path, monkeypatch, capsys):
    sql = tmp_path / "sample.sql"
    source = f"select $$a {LINE} b$$;\n"
    sql.write_text(source, encoding="utf-8")
    py = tmp_path / "sample.py"
    py.write_text("x = 1  # note\n", encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [sql, py])
    assert no_comments.main(["--fix"]) == 1
    assert sql.read_text(encoding="utf-8") == source
    assert py.read_text(encoding="utf-8") == "x = 1\n"
    assert "sample.sql:1: comment not allowed: -- b" in capsys.readouterr().out


def test_unmatched_apostrophe_in_dollar_body_cannot_hide_a_comment():
    text = f"select $tag$it's {LINE} inside$tag$; {LINE} after"
    assert found("a.sql", text) == ["-- inside", "-- after"]


def test_python_sql_and_column_lists_are_checked_only_when_executed():
    source = """
columns = '''
    device_id TEXT NOT NULL,
    wall_us INTEGER, -- receipt time
    status TEXT DEFAULT '-- ok'
'''
schema = "CREATE TABLE sample (id INTEGER /* note */)"
query = "SELECT '-- data', '/* data */' FROM sample -- query"
"""
    assert found("a.py", source) == []
    source += """
db.executescript(f"CREATE TABLE readings ({columns})")
db.execute(schema)
db.execute(query)
"""
    assert found("a.py", source) == ["-- receipt time", "/* note */", "-- query"]


def test_sql_like_labels_and_bound_values_are_never_statements(tmp_path, monkeypatch):
    source = """
label = "Select 24h view -- last week"
plant = "fern"
hint = f"Select {plant} -- then save"
cur.execute("SELECT ?", (label,))
label = "Select a, b -- done"
cur.execute("SELECT ?", (label,))
note = "Update 3 rows -- done"
action = "Delete from list -- undo"
title = "CREATE TABLE notes -- draft"
unused = "SELECT 1 /* data */ -- trailing"
cur.execute("SELECT ?", ("Select 1, 2 -- note",))
cur.execute("SELECT :text", {"text": f"SELECT {plant} /* data */"})
cur.executemany("INSERT INTO labels VALUES (?)", [("CREATE TABLE notes -- draft",), (label,)])
"""
    path = tmp_path / "ui.py"
    path.write_text(source, encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [path])
    assert no_comments.main([]) == 0


def test_original_outbox_column_comments_are_reported_once_at_their_definitions():
    path = Path(__file__).resolve().parents[1] / "src" / "olvar_gateway" / "buffer.py"
    source = path.read_text(encoding="utf-8")
    expected = []
    for column, comment in [
        ("recorded_at_us INTEGER,", "-- UTC epoch microseconds; NULL until the clock is trusted"),
        ("wall_us        INTEGER,", "-- best-effort wall time at receipt (unsynced fallback)"),
    ]:
        source = source.replace(column, f"{column}            {comment}", 1)
        start = source.index(comment)
        expected.append((source.count("\n", 0, start) + 1, start, start + len(comment)))
    assert no_comments.comments_in(path, source) == expected


def test_python_ordinary_text_is_not_sql():
    source = """
label = "temperature -- humidity #1"
description = "plain text -- with punctuation"
option = "--verbose"
message = "Run the command --help for details"
instruction = "Select a plant -- then save"
caption = "Select a plant from the list -- then save"
"""
    assert found("a.py", source) == []


def test_sql_execution_checks_the_statement_and_skips_bound_data():
    source = """
self._db.execute("BEGIN IMMEDIATE -- start")
db.execute("ROLLBACK -- cancel")
db.execute("COMMIT -- finish")
db.execute("SELECT /* note */ 1")
db.execute("SELECT '-- literal', ?", ("COMMIT -- value",))
db.executemany("REPLACE INTO t VALUES (?) /* batch */", rows)
db.executescript("BEGIN; COMMIT; -- script")
"""
    assert found("a.py", source) == [
        "-- start",
        "-- cancel",
        "-- finish",
        "/* note */",
        "/* batch */",
        "-- script",
    ]


def test_outbox_sql_comments_after_interpolation_are_reported_at_their_source():
    path = Path(__file__).resolve().parents[1] / "src" / "olvar_gateway" / "buffer.py"
    source = path.read_text(encoding="utf-8")
    source = source.replace(
        "outbox (device_id, boot_id, seq);", "outbox (/* key */ device_id, boot_id, seq);"
    )
    source = source.replace(
        "WHERE recorded_at_us IS NULL;", "WHERE recorded_at_us IS NULL; -- unsynced rows"
    )
    source = source.replace("{_FIELDS}, ?, ?", "{_FIELDS}, /* values */ ?, ?")
    expected = []
    for comment in ("/* key */", "-- unsynced rows", "/* values */"):
        start = source.index(comment)
        expected.append((source.count("\n", 0, start) + 1, start, start + len(comment)))
    assert no_comments.comments_in(path, source) == expected


def test_dead_letter_fields_report_one_comment_at_the_definition():
    path = Path(__file__).resolve().parents[1] / "src" / "olvar_gateway" / "buffer.py"
    source = path.read_text(encoding="utf-8").replace(
        '"device_id, boot_id, seq,', '"device_id, /* key */ boot_id, seq,', 1
    )
    start = source.index("/* key */")
    assert no_comments.comments_in(path, source) == [
        (source.count("\n", 0, start) + 1, start, start + len("/* key */"))
    ]


def test_named_sql_fragments_respect_quotes_and_bindings_at_template_creation():
    source = """
fields = "id, /* key */ name"
label = "plant -- name"
identifier = "id /* data */"
query = f'''SELECT '{label}', "{identifier}", {fields} FROM t /* end */'''
fields = "other /* unrelated */"
db.execute(query)
db.execute(f"SELECT '{fields}'")
db.execute(f"SELECT 1 -- unused {fields}")
def lookup(db, fields):
    db.execute(f"SELECT {fields} FROM t")
"""
    assert found("a.py", source) == ["/* key */", "/* end */", "-- unused {fields}"]


def test_sql_fragments_can_open_and_close_quotes_across_interpolations():
    source = """
opening = "'"
closing = "' /* real */"
db.execute(f"SELECT {opening}-- literal{closing} FROM t")
"""
    assert found("a.py", source) == ["/* real */"]


def test_repeated_fragment_reports_each_distinct_comment_location_once():
    source = """
fields = (
    "id /* key */, "
    "name /* key */"
)
db.execute(f"INSERT INTO t ({fields}) SELECT {fields} FROM u")
"""
    assert no_comments.python_comments(source) == [
        (3, source.index("/* key */"), source.index("/* key */") + len("/* key */")),
        (4, source.rindex("/* key */"), source.rindex("/* key */") + len("/* key */")),
    ]


def test_line_comment_spanning_adjacent_literals_points_to_the_starting_literal():
    source = """
fields = (
    "id, "
    "name -- hidden, "
    "status"
)
db.execute(f"SELECT {fields} FROM t")
"""
    start = source.index("-- hidden")
    assert no_comments.python_comments(source) == [(4, start, start + len("-- hidden, "))]


def test_sql_templates_preserve_quote_context_and_report_comments_once():
    source = """
schema = f"CREATE TABLE {table} (id INTEGER) -- note"
query = f"SELECT /* first */ '{value} -- data', '{value} /* data */' FROM t /* last */"
label = f"temperature {value} -- humidity #1"
db.executescript(schema)
db.execute(query)
"""
    assert found("a.py", source) == ["-- note", "/* first */", "/* last */"]


def test_sql_template_reports_the_comment_after_an_identical_quoted_value():
    source = """query = f"SELECT '{value} /* same */' FROM t /* same */"\ndb.execute(query)"""
    start = source.rindex("/* same */")
    assert no_comments.python_comments(source) == [(1, start, start + len("/* same */"))]


def test_sql_execution_checks_interpolated_statements_and_skips_bound_data():
    source = """
db.execute(f"{verb} IMMEDIATE -- start")
db.executemany(f"{verb} INTO t VALUES (?) /* batch */", [(f"{name} -- data",)])
db.executescript(f"{prefix}; COMMIT; -- script {name}")
"""
    assert found("a.py", source) == ["-- start", "/* batch */", "-- script {name}"]


def test_sql_execution_resolves_named_statements_in_their_scope():
    source = """
START: Final = "BEGIN IMMEDIATE -- begin"
def transact(db):
    db.execute(START)
    finish = "COMMIT -- finish"
    db.executescript(finish)
    cancel = "ROLLBACK -- cancel"
    db.execute(cancel)
    batch: str = f"{verb} INTO t VALUES (?) /* batch */"
    db.executemany(batch, rows)

def log(db):
    finish = "COMMIT -- data"
    db.execute("SELECT ?", (finish,))
"""
    assert found("a.py", source) == ["-- begin", "-- finish", "-- cancel", "/* batch */"]


def test_sql_execution_resolves_later_module_constants_unless_shadowed():
    source = """
def commit(db, message):
    db.execute(STMT)
    db.execute(message)

STMT = "COMMIT -- finish"
message = "ordinary -- prose"
"""
    assert found("a.py", source) == ["-- finish"]


def test_select_statements_require_an_execution_site():
    source = """
query = "SELECT t.id, t.name FROM plants t -- lookup"
probe = "SELECT /* probe */ 1"
names = "SELECT name /* column */ FROM plants"
"""
    assert found("a.py", source) == []
    source += "db.execute(query)\ndb.execute(probe)\ndb.execute(names)\n"
    assert found("a.py", source) == ["-- lookup", "/* probe */", "/* column */"]


def test_concatenated_and_interpolated_fragments_resolve_transitively():
    source = """
db.execute("SELECT 1" + " -- note")
start = "VACUUM "
statement = start + "-- cleanup"
db.execute(statement)
script = "BEGIN"
script += " /* transaction */"
db.executescript(script)
def outer(db):
    part = "1" + " /* inner */"
    fragment = f"{part}"
    def inner():
        db.execute(f"SELECT {fragment:}" + " /* last */")
"""
    assert found("a.py", source) == [
        "-- note",
        "-- cleanup",
        "/* transaction */",
        "/* inner */",
        "/* last */",
    ]


def test_class_constants_resolve_by_class_and_receiver():
    source = """
class Queries:
    STMT = "BEGIN -- start"
    TABLE = "t /* target */"
    INSERT = f"INSERT INTO {TABLE}" + " VALUES (?)"
    def save(self, db, rows):
        db.executemany(self.INSERT, rows)
    @classmethod
    def finish(cls, db):
        db.executescript(cls.END)
    END = "COMMIT -- end"
db.execute(Queries.STMT)
"""
    assert found("a.py", source) == ["-- start", "/* target */", "-- end"]


def test_unresolved_interpolations_are_opaque_to_the_sql_lexer():
    source = """
db.execute(f"SELECT {lookup('-- data')} /* real */")
db.execute(f"SELECT '{lookup('quote')}' /* after */")
db.execute(f"SELECT -{value}- x, /{value}* y")
"""
    assert found("a.py", source) == ["/* real */", "/* after */"]


def test_loop_variables_shadow_labels_in_interpolated_queries():
    source = """
table = "Select 24h view -- last week"
[db.execute(f"SELECT * FROM {table} /* item */") for table in available]
for table in available:
    db.execute(f"SELECT * FROM {table} /* query */")
"""
    assert found("a.py", source) == ["/* item */", "/* query */"]


def test_sibling_branches_do_not_share_statement_or_parameter_bindings():
    source = """
stmt = "SELECT 1 -- hidden"
if show_label:
    stmt = "Select 24h view -- last week"
    db.execute("SELECT ?", (stmt,))
else:
    db.execute(stmt)
"""
    assert found("a.py", source) == ["-- hidden"]


def test_statement_after_a_branch_checks_all_reaching_definitions():
    source = """
stmt = "SELECT id FROM outbox -- every row"
if limit:
    stmt = "SELECT id FROM outbox LIMIT 10"
db.execute(stmt)
stmt = "label -- overwritten"
if active:
    stmt = "SELECT 1 -- executed"
else:
    stmt = "SELECT 2 -- alternate"
db.execute(stmt)
try:
    stmt = "SELECT 3 -- success"
except ValueError:
    stmt = "SELECT 4 -- failure"
db.execute(stmt)
"""
    assert found("a.py", source) == [
        "-- every row",
        "-- executed",
        "-- alternate",
        "-- success",
        "-- failure",
    ]


def test_branch_bindings_flow_through_concatenations_and_formatted_fragments():
    source = """
part = "1 /* default */"
if flag:
    part = "2 /* override */"
statement = "SELECT " + f"{part:s}"
db.executescript(statement)
"""
    assert found("a.py", source) == ["/* default */", "/* override */"]


def test_branch_return_does_not_turn_a_bound_label_into_a_statement():
    source = """
def run(db, show_label):
    stmt = "SELECT 1 -- statement"
    if show_label:
        stmt = "Select 24h view -- label"
        return db.execute("SELECT ?", (stmt,))
    return db.execute(stmt)
"""
    assert found("a.py", source) == ["-- statement"]


def test_fragments_from_different_arms_are_never_spliced_together():
    source = """
if active:
    prefix, value = "SELECT '", "name -- data'"
else:
    prefix, value = "SELECT ", "1 /* real */"
db.execute(prefix + f"{value}")
"""
    assert found("a.py", source) == ["/* real */"]


def test_try_bindings_can_reach_handlers_and_finally_even_on_early_exit():
    source = """
def run(db):
    try:
        stmt = "SELECT 1 -- handler"
        raise ValueError()
    except ValueError:
        db.execute(stmt)
    try:
        stmt = "SELECT 2 -- finally"
        return True
    finally:
        db.execute(stmt)
"""
    assert found("a.py", source) == ["-- handler", "-- finally"]


def test_loop_body_can_execute_a_binding_from_the_previous_iteration():
    source = """
stmt = "SELECT 1"
for item in items:
    db.execute(stmt)
    stmt = "SELECT 2 -- next"
"""
    assert found("a.py", source) == ["-- next"]


def test_loop_match_and_with_bindings_reach_the_following_statement():
    source = """
stmt = "SELECT 1 -- initial"
for item in items:
    stmt = "SELECT 2 -- item"
while more():
    stmt = "SELECT 3 -- repeat"
match mode:
    case "refresh":
        stmt = "SELECT 4 -- refresh"
db.execute(stmt)
with connection() as db:
    stmt = "SELECT 5 -- inside"
db.execute(stmt)
"""
    assert found("a.py", source) == [
        "-- initial",
        "-- item",
        "-- repeat",
        "-- refresh",
        "-- inside",
    ]


def test_loop_iterables_are_resolved_before_their_targets_are_bound():
    source = """
stmt = "SELECT 1 -- iterable"
for stmt in db.execute(stmt):
    pass
query = "SELECT 2 -- comprehension"
rows = [query for query in db.execute(query)]
"""
    assert found("a.py", source) == ["-- iterable", "-- comprehension"]


def test_unpacking_reads_all_values_before_rebinding_and_clears_stale_labels():
    source = """
stmt = "Select 24h view -- last week"
label, stmt = stmt, "SELECT ?"
db.execute(stmt, (label,))
label, count = "1", 2
db.execute(f"SELECT {label}")
stmt, label = "SELECT ? -- query", "Select 24h view -- last week"
db.execute(stmt, (label,))
pair = ["SELECT ? -- nested", "Select 1 -- data"]
[unused, (stmt, label)] = 1, pair
db.execute(stmt, (label,))
stmt, *labels = "SELECT ? -- starred", "title -- data", "value"
db.execute(stmt, labels[:1])
"""
    assert found("a.py", source) == ["-- query", "-- nested", "-- starred"]


def test_identity_string_format_preserves_the_fragment_source():
    source = """
cols = "1 /* hidden */"
db.execute(f"SELECT {cols:s}")
"""
    start = source.index("/* hidden */")
    assert no_comments.python_comments(source) == [(2, start, start + len("/* hidden */"))]


def test_embedded_sqlite_identifier_quoting_is_separate_from_postgres():
    source = """
db.execute("SELECT 1 AS [plant's id] -- hidden")
db.execute("SELECT 1 AS `state -- today`")
db.execute("SELECT 1 AS [a /* label */] /* outside */")
db.execute("SELECT 1 AS `it``s -- quoted` -- after")
"""
    assert found("a.py", source) == ["-- hidden", "/* outside */", "-- after"]
    assert found("a.sql", "SELECT ARRAY[1 /* element */]") == ["/* element */"]


def test_unknown_statement_is_unresolved_even_with_literal_parameters():
    source = """
def run(db, statement):
    db.execute(statement, ("SELECT 1 -- data",))
"""
    assert not no_comments.sql_statements(ast.parse(source), source)
    assert found("a.py", source) == []


def test_unknown_branch_is_not_hidden_by_a_resolved_alternative():
    source = """
def run(db, stmt):
    if active:
        stmt = "SELECT 1 -- known"
    db.execute(stmt)
"""
    (result,) = no_comments.sql_statements(ast.parse(source), source).values()
    assert None in result.alternatives
    assert found("a.py", source) == ["-- known"]


def test_every_tracked_python_database_call_has_a_resolved_statement():
    unresolved = []
    for path in no_comments.tracked_files():
        if path.suffix != ".py":
            continue
        text = path.read_text(encoding="utf-8")
        tree = ast.parse(text)
        resolved = no_comments.sql_statements(tree, text)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr in {"execute", "executemany", "executescript"}
                and (node not in resolved or None in resolved[node].alternatives)
            ):
                unresolved.append(f"{path}:{node.lineno}: {ast.unparse(node)}")
    assert not unresolved


def test_exported_requirements_only_have_a_generated_header():
    path = Path(__file__).resolve().parents[1] / "requirements.txt"
    lines = path.read_text(encoding="utf-8").splitlines()
    assert lines[0].startswith("# This file was autogenerated by uv")
    assert lines[1].lstrip("# ").startswith("uv export ")
    assert all("#" not in line for line in lines[2:])


def test_fix_reports_embedded_sql_without_rewriting_it(tmp_path, monkeypatch, capsys):
    py = tmp_path / "sample.py"
    source = 'sql = "CREATE TABLE t (id INTEGER) -- note"\ndb.execute(sql)\n'
    py.write_text(source, encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [py])
    assert no_comments.main(["--fix"]) == 1
    assert py.read_text(encoding="utf-8") == source
    assert "sample.py:1: comment not allowed: -- note" in capsys.readouterr().out
