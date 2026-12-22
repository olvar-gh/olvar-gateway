# Working in olvar-gateway

## What this repository is

- The Raspberry Pi gateway in Python (`src/olvar_gateway/`, tests in `tests/`), which bridges MQTT sensor data to
  Supabase.
- The Supabase backend: database migrations and pgTAP tests (`supabase/migrations/`, `supabase/tests/`), the
  generated types (`supabase/types/`) and the Edge Functions in Deno (`supabase/functions/`).
- The deploy files for the Pi (`deploy/`): installer and updater, Mosquitto, systemd, journald and nftables.

Tools, the local stack and the release rules are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Checks

A task is done when these pass. They are the local equivalents of the CI steps (`.github/workflows/ci.yml`), in the
same order:

```sh
uv sync --locked
uv run ruff check .
uv run ruff format --check .
uv run mypy
uv run pytest
supabase start
supabase db reset --local
supabase test db --local
supabase gen types --lang typescript --local | diff -u supabase/types/database.types.ts -
deno test --allow-net=127.0.0.1 supabase/functions tools/lint
deno check supabase/functions tools/lint
deno lint
shellcheck deploy/*.sh deploy/test/*.sh
python3 tools/no_comments.py
git grep -I -n -F -e $'\xe2\x80\x94' -e $'\xc2\xb7'
```

CI differs in two steps: it runs `supabase start -x studio,imgproxy,vector,logflare,mailpit,edge-runtime`, and it
writes the generated types to a temporary file and diffs that file against `supabase/types/database.types.ts`. The
last command must print nothing. After changing a migration, regenerate `supabase/types/database.types.ts` as
described in docs/DEVELOPMENT.md. The end to end and installer checks that are not in CI are listed there too.

## Text rules

- No em dashes (U+2014) and no middle dots (U+00B7) in any tracked text file. Use a comma and a space as a separator.
  CI enforces this with `git grep -I` in the `repo` job.
- No comments in code or configuration: Python, TypeScript, SQL (including applied migrations), TOML, YAML, shell
  and the deploy config files. Put intent into names, types, constraints and tests instead. Explanations belong in
  Markdown docs, `contracts/agent.v1.md`, commit messages and PR descriptions.

## What is still allowed

- Shebang lines.
- Tool directives that change behaviour: `deno-lint-ignore <rule>`, `@ts-expect-error`, triple-slash references,
  `noqa: <code>`, `type: ignore[<code>]`, `shellcheck disable=SCxxxx`.
- One short label line per value in example env files (`.env.example`, `deploy/gateway.env.example`,
  `supabase/functions/.env.example`).
- Headers written by generators (`requirements.txt`, lockfiles); never hand-edit generated files.
- A short comment about something that cannot be changed (external API quirk, platform bug, third-party behaviour).

## Enforcement

- `deno lint` runs the local plugin `tools/lint/no_comments.ts` over all TypeScript files in the repository.
- `python3 tools/no_comments.py` reports comments in tracked Python (tokenize), SQL (a lexer aware of strings,
  quoted identifiers and dollar quotes), TOML and YAML files. `--fix` removes them from Python, TOML and YAML only;
  SQL is report-only. A dollar-quoted body ends only at its own tag, and inside it any `--` or `/*` outside a
  single-quoted string is reported, so a function body can never hide a comment.
- The CI checks accept less than the list above. In TypeScript they accept only `deno-lint-ignore` and
  `deno-lint-ignore-file`, each followed by at least one rule name, `deno-fmt-ignore`, `deno-fmt-ignore-file`,
  `@ts-expect-error` and triple-slash references; in Python only a shebang on line 1, `noqa: <code>` and
  `type: ignore[<code>]`; in SQL, TOML and YAML no comment at all. A comment about something that
  cannot be changed fails CI in those files, so put that note in Markdown docs or the commit message instead.
- Shell scripts and the deploy config files (`deploy/**/*.conf`, `.service`, `.nft`, `acl`, ignore files) are
  checked by review, not by CI.
- Applied migrations may only lose comment text; statements never change. Prove it with `supabase db reset --local`,
  `supabase test db --local` and a byte-identical `supabase gen types --lang typescript --local`.
