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


def test_python_sql_statements_and_column_lists_use_the_sql_lexer():
    source = """
columns = '''
    device_id TEXT NOT NULL,
    wall_us INTEGER, -- receipt time
    status TEXT DEFAULT '-- ok'
'''
schema = "CREATE TABLE sample (id INTEGER /* note */)"
query = "SELECT '-- data', '/* data */' FROM sample -- query"
"""
    assert found("a.py", source) == ["-- receipt time", "/* note */", "-- query"]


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


def test_select_statements_are_recognized_outside_calls():
    source = """
query = "SELECT t.id, t.name FROM plants t -- lookup"
probe = "SELECT /* probe */ 1"
names = "SELECT name /* column */ FROM plants"
"""
    assert found("a.py", source) == ["-- lookup", "/* probe */", "/* column */"]


def test_exported_requirements_only_have_a_generated_header():
    path = Path(__file__).resolve().parents[1] / "requirements.txt"
    lines = path.read_text(encoding="utf-8").splitlines()
    assert lines[0].startswith("# This file was autogenerated by uv")
    assert lines[1].lstrip("# ").startswith("uv export ")
    assert all("#" not in line for line in lines[2:])


def test_fix_reports_embedded_sql_without_rewriting_it(tmp_path, monkeypatch, capsys):
    py = tmp_path / "sample.py"
    source = 'sql = "CREATE TABLE t (id INTEGER) -- note"\n'
    py.write_text(source, encoding="utf-8")
    monkeypatch.setattr(no_comments, "tracked_files", lambda: [py])
    assert no_comments.main(["--fix"]) == 1
    assert py.read_text(encoding="utf-8") == source
    assert "sample.py:1: comment not allowed: -- note" in capsys.readouterr().out
