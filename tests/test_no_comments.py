import codecs
import importlib.util
import sqlite3
from contextlib import closing
from pathlib import Path
from time import perf_counter
from types import CodeType

import pytest

SPEC = importlib.util.spec_from_file_location(
    "no_comments", Path(__file__).resolve().parents[1] / "tools" / "no_comments.py"
)
assert SPEC and SPEC.loader
no_comments = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(no_comments)

LINE = "--"
BLOCK = "/*"


def found(name: str, text: str) -> list[str | None]:
    return [message for _, message in no_comments.comments_in(Path(name), text)]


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
    spans = no_comments._python_spans(text)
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
    assert found("a.py", source) == [
        "-- receipt time",
        "-- ok'",
        "/* note */)",
        "-- data', '/* data */' FROM sample -- query",
    ]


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
        line = source.count("\n", 0, source.index("_COLUMNS: Final")) + 1
        expected.append((line, comment))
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
        "/* note */ 1",
        "-- literal', ?",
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
    assert found("a.py", source) == [
        "/* key */ device_id, boot_id, seq);",
        "-- unsynced rows",
        "/* values */ ?, ? FROM outbox WHERE id = ?",
    ]


def test_dead_letter_fields_report_one_comment_at_the_definition():
    path = Path(__file__).resolve().parents[1] / "src" / "olvar_gateway" / "buffer.py"
    source = path.read_text(encoding="utf-8").replace(
        '"device_id, boot_id, seq,', '"device_id, /* key */ boot_id, seq,', 1
    )
    reports = no_comments.comments_in(path, source)
    assert len(reports) == 1
    line, message = reports[0]
    assert line == source.count("\n", 0, source.index("/* key */")) + 1
    assert message.startswith("/* key */ boot_id, seq,")


def test_nested_module_constants_report_quoted_markers_at_their_origins():
    source = """
fields: Final = "id, /* key */ name"
label = "plant -- name"
identifier = "id /* data */"
inner = f"'{label}', {fields}"
query = f'SELECT {inner}, "{identifier}" FROM t /* end */'
db.execute(query)
db.execute(f"SELECT '{fields}'")
"""
    assert no_comments.python_comments(source) == [
        (2, "/* key */ name'"),
        (3, """-- name', id, /* key */ name, "id /* data */" FROM t /* end */"""),
    ]


def test_quotes_across_interpolations_do_not_suppress_markers():
    source = """
opening = "'"
closing = "' /* real */"
db.execute(f"SELECT {opening}-- literal{closing} FROM t")
"""
    assert found("a.py", source) == ["-- literal' /* real */ FROM t"]


def test_repeated_fragment_reports_each_distinct_comment_location_once():
    source = """
fields = (
    "id /* key */, "
    "name /* key */"
)
db.execute(f"INSERT INTO t ({fields}) SELECT {fields} FROM u")
"""
    assert no_comments.python_comments(source) == [
        (3, "/* key */, name /* key */) SELECT id /* key */, name /* key */ FROM u"),
        (4, "/* key */) SELECT id /* key */, name /* key */ FROM u"),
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
    assert no_comments.python_comments(source) == [(4, "-- hidden, status FROM t")]


def test_sql_templates_report_markers_in_order_and_skip_the_rest_of_a_line():
    source = """
table = "example"
value = "water"
schema = f"CREATE TABLE {table} (id INTEGER) -- note"
query = f"SELECT /* first */ '{value} -- data', '{value} /* data */' FROM t /* last */"
label = f"temperature {value} -- humidity #1"
db.executescript(schema)
db.execute(query)
"""
    assert found("a.py", source) == [
        "-- note",
        "/* first */ 'water -- data', 'water /* data */' FROM t /* last */",
        "-- data', 'water /* data */' FROM t /* last */",
    ]


def test_sql_template_reports_the_comment_after_an_identical_quoted_value():
    source = """value = "x"; query = f"SELECT '{value} /* same */' FROM t /* same */"
db.execute(query)"""
    assert no_comments.python_comments(source) == [
        (1, "/* same */' FROM t /* same */"),
        (1, "/* same */"),
    ]


def test_statements_accept_adjacent_literals_and_module_constants():
    source = """
START: Final = "BEGIN IMMEDIATE -- begin"
VERB = "INSERT"
def transact(db):
    db.execute(START)
    db.executescript("COMMIT " "-- finish")
    db.execute(CANCEL)
    db.executemany(f"{VERB} INTO t " "VALUES (?) /* batch */", rows)
CANCEL = "ROLLBACK -- cancel"
"""
    assert found("a.py", source) == ["-- begin", "-- finish", "/* batch */", "-- cancel"]


def test_comment_delimiters_split_between_adjacent_literals_keep_distinct_lines():
    source = r"""import sqlite3
db = sqlite3.connect(":memory:")
row = db.execute(
    "SELECT 1 "
    "-" "- first\n"
    "-" "- second\n"
).fetchone()
assert row == (1,)
"""
    assert no_comments.python_comments(source) == [(5, "-- first"), (6, "-- second")]


def test_escaped_and_split_markers_keep_their_definition_lines():
    source = r"""START = "-"
END = "- first\n"
QUERY = (
    f"SELECT 1 {START}{END}"
    "\x2d\x2d second\n"
    "/" "* third */"
)
db.executescript(QUERY)
"""
    assert no_comments.python_comments(source) == [
        (1, "-- first"),
        (5, "-- second"),
        (6, "/* third */"),
    ]


def test_statement_inside_an_outer_f_string_has_its_own_source_location():
    source = '''message = f"""🌱 {db.execute("SELECT 1 /* note */")}"""'''
    assert found("a.py", source) == ["/* note */"]


def test_same_constant_in_quoted_and_unquoted_statements_is_reported_once():
    source = """
fragment = "label -- comment"
quoted = f"SELECT '{fragment}'"
db.execute(quoted)
"""
    assert found("a.py", source) == ["-- comment'"]
    source += 'db.execute(f"SELECT {fragment}")\ndb.execute(quoted)'
    assert found("a.py", source) == ["-- comment'"]


def test_select_statements_require_an_execution_site():
    source = """
query = "SELECT t.id, t.name FROM plants t -- lookup"
probe = "SELECT /* probe */ 1"
names = "SELECT name /* column */ FROM plants"
"""
    assert found("a.py", source) == []
    source += "db.execute(query)\ndb.execute(probe)\ndb.execute(names)\n"
    assert found("a.py", source) == ["-- lookup", "/* probe */ 1", "/* column */ FROM plants"]


@pytest.mark.parametrize(
    ("source", "line", "message"),
    [
        (
            """db.execute("SELECT \ufeff$plant(owner's) -- hidden", {"plant(owner's)": 1})""",
            1,
            "-- hidden",
        ),
        (
            """PART = "\ufeff$plant(owner's)"
db.execute(f"SELECT {PART} -- hidden", {"plant(owner's)": 1})""",
            2,
            "-- hidden",
        ),
        (
            r"""PART = "\ufeff$plant(owner's) -- hidden"
db.execute(f"SELECT {PART}", {"plant(owner's)": 1})""",
            1,
            "-- hidden",
        ),
        (r'db.execute("SELECT 1 \x2d\x2d note")', 1, "-- note"),
        (r'db.execute("SELECT 1 /\x2a note */")', 1, "/* note */"),
        (r'db.execute("SELECT 1 -- \ud800")', 1, r"-- \ud800"),
        ('db.execute("SELECT 1 -" "- note")', 1, "-- note"),
        ('DASH = "SELECT 1 -"\ndb.execute(f"{DASH}- note")', 1, "-- note"),
        ('END = "* note */"\ndb.execute(f"SELECT 1 /{END}")', 2, "/* note */"),
        ("""db.execute("SELECT '-- ok'")""", 1, "-- ok'"),
        ("""db.execute('SELECT "a--b" FROM t')""", 1, '--b" FROM t'),
        ("""db.execute("SELECT '/* x */'")""", 1, "/* x */'"),
        ('db.execute("SELECT 1 AS [a /* label */]")', 1, "/* label */]"),
        ('db.execute("SELECT 1 AS `state -- today`")', 1, "-- today`"),
        ('db.execute("SELECT $plant(name--today)", data)', 1, "--today)"),
    ],
)
def test_expanded_markers_are_reported_verbatim_without_rewriting(
    source, line, message, tmp_path, monkeypatch, capsys
):
    path = tmp_path / "probe.py"
    path.write_text(source, encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [path])
    for flags in ([], ["--fix"]):
        assert no_comments.main(flags) == 1
        assert capsys.readouterr().out == f"{path}:{line}: comment not allowed: {message}\n"
        assert path.read_text(encoding="utf-8") == source


def test_quoted_markers_bound_as_data_and_separated_operators_are_silent():
    source = """
db.execute("SELECT ?", ("SELECT '-- ok'",))
db.execute("SELECT ?", ('SELECT "a--b" FROM t',))
db.executemany("INSERT INTO t VALUES (?)", [("SELECT '/* x */'",)])
db.execute("SELECT '-', '/', a*b, a/b, 1 - -1 FROM t")
"""
    assert found("a.py", source) == []


@pytest.mark.parametrize("prefix", ["$", ":", "@", "#"])
@pytest.mark.parametrize("suffix", ["owner's", "name--today", "a/*b*/", "[label", "`label"])
def test_parameter_text_follows_the_marker_rule_at_every_split(prefix, suffix):
    parameter = f"{prefix}plant::leaf({suffix})"
    expected = ["/* outside */"]
    if suffix == "name--today":
        expected = ["--today) /* outside */"]
    elif suffix == "a/*b*/":
        expected = ["/*b*/) /* outside */", "/* outside */"]
    for split in range(len(parameter) + 1):
        source = f"""LEFT = {parameter[:split]!r}
RIGHT = {parameter[split:]!r}
db.execute(f"SELECT {{LEFT}}{{RIGHT}} /* outside */", data)
"""
        assert found("a.py", source) == expected


def test_markers_next_to_parameters_and_identifiers_are_reported():
    source = """
db.execute("SELECT $plant/* outside */", data)
db.execute("SELECT :plant-- outside", data)
db.execute("SELECT my$function(1/* argument */)")
db.execute("SELECT '$plant(' -- after string")
"""
    assert found("a.py", source) == [
        "/* outside */",
        "-- outside",
        "/* argument */)",
        "-- after string",
    ]


def test_marker_scan_skips_to_newline_or_block_end_across_fragments():
    source = r"""HEAD = "SELECT 1 -- first /* ignored */  "
BLOCK = "/* second -- ignored\n*"
END = "/ -- third  "
db.executescript(f"{HEAD}\n{BLOCK}{END}")
"""
    assert found("a.py", source) == ["-- first /* ignored */", "/* second -- ignored", "-- third"]


def assert_unknown(source, lines, tmp_path, monkeypatch, capsys):
    path = tmp_path / "probe.py"
    path.write_text(source, encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [path])
    assert no_comments.main([]) == 1
    assert capsys.readouterr().out.splitlines() == [
        f"{path}:{line}: SQL statement is not statically known" for line in lines
    ]


@pytest.mark.parametrize("jump", ["continue", "break"])
def test_loop_rebinding_is_unknown(jump, tmp_path, monkeypatch, capsys):
    source = f"""def run(c, items):
    s = "SELECT 1"
    for i in items:
        if i:
            s = "SELECT 2 -- hidden"
            {jump}
        s = "SELECT 3"
    c.execute(s)
"""
    assert_unknown(source, [8], tmp_path, monkeypatch, capsys)


def test_try_overwrite_is_unknown(tmp_path, monkeypatch, capsys):
    source = """def risky():
    raise ValueError
def run(c):
    s = "SELECT 1"
    try:
        s = "SELECT 2 -- hidden"
        risky()
    except ValueError:
        pass
    c.execute(s)
"""
    assert_unknown(source, [10], tmp_path, monkeypatch, capsys)


def test_format_spec_is_unknown(tmp_path, monkeypatch, capsys):
    source = """PART = "x"
def run(c):
    c.execute(f"SELECT {PART:>16}")
"""
    assert_unknown(source, [3], tmp_path, monkeypatch, capsys)


def test_unknown_statements_are_reported_once_at_each_call(tmp_path, monkeypatch, capsys):
    source = """from elsewhere import imported
class Queries:
    SQL = "SELECT 1"
part = "1 -- unseen"
def run(db, sql):
    local = "SELECT 1 -- unseen"
    db.execute(local)
    db.execute(sql)
    db.execute(imported)
    db.execute(Queries.SQL)
    db.executemany("INSERT INTO " + "t VALUES (?)", rows)
    db.executescript("SELECT {}".format(part))
    db.execute("SELECT %s" % part)
    db.execute(b"SELECT 1")
    db.execute(make_sql())
    db.execute(f"SELECT {part:>16}")
    db.execute(f"SELECT {part:s}")
    db.execute(f"SELECT {part:}")
    db.execute(f"SELECT {part!s}")
    db.execute(f"SELECT {local}")
    db.execute(f"SELECT {part.upper()}")
    db.execute(f"SELECT {part} {sql}")
    db.execute(f"SELECT {1}")
    db.execute()
    db.execute(*args)
"""
    assert_unknown(source, range(7, 26), tmp_path, monkeypatch, capsys)


@pytest.mark.parametrize(
    "binding",
    [
        'Q = "SELECT 2"',
        'Q += " LIMIT 1"',
        "def run(Q): pass",
        "def run(*, Q): pass",
        "def run():\n    Q = 'local'",
        "class C:\n    Q = 'member'",
        "def Q(): pass",
        "class Q: pass",
        "for Q in rows: pass",
        "with session() as Q: pass",
        "(Q := 'new')",
        "[Q for Q in items]",
        "import Q.submodule",
        "from m import x as Q",
        "import other as Q",
        "try: pass\nexcept Error as Q: pass",
        "match item:\n    case Q: pass",
        "match item:\n    case [*Q]: pass",
        "match item:\n    case {**Q}: pass",
        "def run():\n    global Q",
        "def run():\n    nonlocal Q",
        "del Q",
        "a, Q = pair",
        "Q: str",
    ],
)
def test_any_additional_binding_disqualifies_a_constant(binding, tmp_path, monkeypatch, capsys):
    source = 'Q = "SELECT 1 -- hidden"\nSQL = f"{Q}"\ndb.execute(Q)\ndb.execute(SQL)\n' + binding
    assert_unknown(source, [3, 4], tmp_path, monkeypatch, capsys)


@pytest.mark.parametrize(
    "prefix",
    [
        'if active: Q = "SELECT 1"',
        'for x in xs: Q = "SELECT 1"',
        'while active: Q = "SELECT 1"',
        'with session(): Q = "SELECT 1"',
        'try: Q = "SELECT 1"\nexcept Error: pass',
        'match mode:\n    case _: Q = "SELECT 1"',
        'Q = f"{Q}"',
        'Q = f"{R}"\nR = f"{Q}"',
        'R = "SELECT 1"\nQ = R',
        'Q = "SELECT " + "1"',
        'Q = f"{missing}"',
    ],
)
def test_only_top_level_literal_or_template_assignments_qualify(
    prefix, tmp_path, monkeypatch, capsys
):
    source = prefix + "\ndb.execute(Q)"
    assert_unknown(source, [source.count("\n") + 1], tmp_path, monkeypatch, capsys)


def test_two_hundred_branches_are_checked_without_enumerating_paths(tmp_path, monkeypatch, capsys):
    source = 'sql = "SELECT 1"\n'
    source += "".join(f'if flag{i}: sql = sql + " "\n' for i in range(200))
    source += "db.execute(sql)"
    start = perf_counter()
    assert_unknown(source, [202], tmp_path, monkeypatch, capsys)
    assert perf_counter() - start < 0.8


def test_repeated_and_deep_constants_do_not_expand_exponentially():
    source = 'Q0 = "1 /* note */"\n'
    source += "".join(f'Q{i + 1} = f"{{Q{i}}}{{Q{i}}}"\n' for i in range(1200))
    source += 'db.execute(f"SELECT {Q1200}")'
    start = perf_counter()
    reports = found("a.py", source)
    assert len(reports) == 1
    assert reports[0].startswith("/* note */1 /* note */")
    assert perf_counter() - start < 0.8


def test_all_tracked_python_sql_statements_are_static_and_comment_free(capsys):
    assert no_comments.main([]) == 0
    assert capsys.readouterr().out == ""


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


def assert_sql_trace(source, expected):
    with closing(sqlite3.connect(":memory:")) as db:
        traced = []
        db.set_trace_callback(traced.append)
        exec(compile(source, "probe.py", "exec"), {"db": db})
        assert traced == [expected]


@pytest.mark.parametrize("arg", ["__QUERY", 'f"{__QUERY}"'])
@pytest.mark.parametrize("inverse", [False, True], ids=["mangled", "inverse"])
def test_private_statement_reads_the_constant_python_uses(arg, inverse):
    clean = "SELECT 1"
    marker = "SELECT 1 -- hidden"
    source = f'''__QUERY = "{marker if inverse else clean}"
_Reader__QUERY = "{clean if inverse else marker}"
class Reader:
    def read(self):
        db.execute({arg})
Reader().read()
'''
    assert_sql_trace(source, clean if inverse else marker)
    assert no_comments.python_comments(source) == ([] if inverse else [(2, "-- hidden")])


def test_private_global_rebinds_the_mangled_constant(tmp_path, monkeypatch, capsys):
    source = """_Reader__Q = "SELECT 1"
class Reader:
    def change(self):
        global __Q
        __Q = "SELECT 1 -- rebound"
Reader().change()
db.execute(_Reader__Q)
"""
    assert_sql_trace(source, "SELECT 1 -- rebound")
    assert_unknown(source, [7], tmp_path, monkeypatch, capsys)


@pytest.mark.parametrize(
    ("constant", "body"),
    [
        ("__Q", "class Outer:\n    class ___: db.execute(__Q)"),
        ("__doc__", "class Reader:\n    def read(self): db.execute(__doc__)\nReader().read()"),
        ("_Inner__Q", "class Outer:\n    class __Inner: db.execute(__Q)"),
        ("_Reader__Q", "class _Reader: (lambda: db.execute(__Q))()"),
        ("_Reader__Q", "class Reader: [db.execute(__Q) for i in range(1)]"),
        ("_Reader__Q", "class Reader:\n    class Child(db.execute(__Q) and object): pass"),
        ("__Q", "class Reader:\n    class Child[T](db.execute(__Q) and list): pass"),
        ("__Q", "class Reader[T: db.execute(__Q)]: pass\nReader.__type_params__[0].__bound__"),
    ],
)
def test_class_context_for_private_references(constant, body):
    source = f'{constant} = "SELECT 1 -- hidden"\n{body}'
    assert_sql_trace(source, "SELECT 1 -- hidden")
    assert no_comments.python_comments(source) == [(1, "-- hidden")]


def compiled_names(code):
    yield from code.co_names
    yield from code.co_varnames
    yield from code.co_cellvars
    for part in code.co_consts:
        if isinstance(part, CodeType):
            yield from compiled_names(part)


@pytest.mark.parametrize(
    "binding",
    [
        "__Q = 1",
        "del __Q",
        "def read(__Q): pass",
        "import other as __Q",
        "from other import x as __Q",
        "def read():\n        global __Q\n        return __Q",
        "def read(__Q):\n        def inner():\n            nonlocal __Q\n            return __Q",
        "def __Q(): pass",
        "class __Q: pass",
        "for __Q in rows: pass",
        "with session() as __Q: pass",
        "try: pass\n    except Error as __Q: pass",
        "match item:\n        case __Q: pass",
        "match item:\n        case [*__Q]: pass",
        "match item:\n        case {**__Q}: pass",
        "(__Q := 1)",
        "def read[__Q](): pass",
    ],
)
def test_private_bindings_disqualify_both_spellings(binding):
    scope = f"class Reader:\n    {binding}"
    assert "_Reader__Q" in compiled_names(compile(scope, "probe.py", "exec"))
    source = (
        f'__Q = "SELECT 1"\n_Reader__Q = "SELECT 2"\n{scope}\n'
        "db.execute(__Q)\ndb.execute(_Reader__Q)"
    )
    assert found("probe.py", source) == [None, None]


def test_private_class_type_parameter_disqualifies_both_spellings():
    scope = "class Reader[__Q]: pass"
    assert "_Reader__Q" in compiled_names(compile(scope, "probe.py", "exec"))
    source = f'__Q = "SELECT 1"\n_Reader__Q = "SELECT 2"\n{scope}\n'
    assert found("probe.py", source + "db.execute(__Q)\ndb.execute(_Reader__Q)") == [None, None]


@pytest.mark.parametrize("flags", [[], ["--fix"]])
def test_python_bom_preserved_and_later_file_checked(flags, tmp_path, monkeypatch, capsys):
    first = tmp_path / "bom.py"
    later = tmp_path / "z_later.py"
    source = codecs.BOM_UTF8 + b'LABEL = 1 # remove\ndb.execute("SELECT 1 -- hidden")\n'
    first.write_bytes(source)
    later.write_bytes(b'db.execute("SELECT 2 -- later")\n')
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [first, later])
    assert no_comments.main(flags) == 1
    assert first.read_bytes() == (source.replace(b" # remove", b"") if flags else source)
    captured = capsys.readouterr()
    assert not captured.err
    assert captured.out.splitlines() == [
        *([] if flags else [f"{first}:1: comment not allowed: # remove"]),
        f"{first}:2: comment not allowed: -- hidden",
        f"{later}:1: comment not allowed: -- later",
    ]


@pytest.mark.parametrize("flags", [[], ["--fix"]])
@pytest.mark.parametrize(
    ("filename", "source"),
    [
        ("null.py", b"x=1\x00"),
        ("invalid.py", b"\xff"),
        ("invalid.sql", b"\xff"),
        ("invalid.toml", b"\xff"),
        ("invalid.yaml", b"\xff"),
        ("syntax.py", b"# keep\nif :\n"),
        ("token.py", b"x = ("),
    ],
)
def test_uncheckable_file_fails_and_scan_continues(
    filename, source, flags, tmp_path, monkeypatch, capsys
):
    first = tmp_path / filename
    later = tmp_path / "z_later.py"
    first.write_bytes(source)
    later.write_bytes(b'db.execute("SELECT 2 -- later")\n')
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [first, later])
    assert no_comments.main(flags) == 1
    assert first.read_bytes() == source
    captured = capsys.readouterr()
    assert not captured.err
    assert captured.out.splitlines() == [
        f"{first}:1: file cannot be checked",
        f"{later}:1: comment not allowed: -- later",
    ]


@pytest.mark.parametrize("error", [RecursionError, MemoryError])
def test_parser_limit_alone_fails_run(error, tmp_path, monkeypatch, capsys):
    def fail_parse(source):
        raise error

    path = tmp_path / "deep.py"
    path.write_bytes(b"x = 1")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [path])
    monkeypatch.setattr(no_comments.ast, "parse", fail_parse)
    assert no_comments.main([]) == 1
    captured = capsys.readouterr()
    assert not captured.err
    assert captured.out == f"{path}:1: file cannot be checked\n"
