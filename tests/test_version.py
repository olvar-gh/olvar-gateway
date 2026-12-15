import re
import tomllib
from pathlib import Path

import olvar_gateway

ROOT = Path(__file__).resolve().parents[1]


def test_package_version_matches_pyproject():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    assert olvar_gateway.__version__ == project["version"]


def test_changelog_has_an_entry_for_the_version():
    changelog = (ROOT / "CHANGELOG.md").read_text()
    assert re.search(rf"^## \[{re.escape(olvar_gateway.__version__)}\]", changelog, re.M)


def test_unreleased_changes_start_at_current_version():
    changelog = (ROOT / "CHANGELOG.md").read_text()
    tag = re.escape(f"v{olvar_gateway.__version__}")
    assert re.search(rf"^\[Unreleased\]: .*/compare/{tag}\.\.\.HEAD$", changelog, re.M)


def test_agent_release_migrations_match_the_deploy_guide_and_disk():
    migrations = sorted(
        path.name for path in (ROOT / "supabase/migrations").glob("20261214*_agent_*.sql")
    )
    changelog = (ROOT / "CHANGELOG.md").read_text().split("## [0.2.0]", 1)[1]
    deploy = (ROOT / "docs/DEPLOY.md").read_text().split("**v0.1.0 to v0.2.0**", 1)[1]
    for intro in (changelog.split("### Added")[0], deploy.split("\n\n")[0]):
        assert re.findall(r"`(\d+_\w+\.sql)`", intro) == migrations
    for path in ("contracts/agent.v1.md", "docs/PLAN.md", "docs/RUNBOOK.md"):
        listing = (ROOT / path).read_text()
        assert re.findall(r"\b(\d+_agent_\w+\.sql)`?$", listing, re.M) == migrations, path
    changed = changelog.split("### Changed", 1)[1].split("## [", 1)[0]
    assert "\n\n- " not in changed.strip()
