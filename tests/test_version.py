import tomllib
from pathlib import Path

import olvar_gateway

ROOT = Path(__file__).resolve().parents[1]


def test_package_version_matches_pyproject():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    assert olvar_gateway.__version__ == project["version"]
