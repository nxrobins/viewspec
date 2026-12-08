"""Invariants of the CI workflows and pinned dev dependencies that a plain lint would not catch."""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tomllib
from collections import defaultdict
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_browser_bridge_e2e import PROBE as BRIDGE_PROBE
from tests.test_react_dependency_seeds import SEEDS

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
_USES = re.compile(r"^\s*(?:-\s+)?uses:\s*(?P<action>[\w.-]+/[\w./-]+)@(?P<ref>\S+)(?:\s+#\s*(?P<comment>.*))?$")


def _load(name: str) -> dict[Any, Any]:
    return yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))


def _triggers(workflow: dict[Any, Any]) -> dict[str, Any]:
    # PyYAML reads the bare key ``on`` as the boolean True.
    return workflow.get("on", workflow.get(True))


@pytest.mark.parametrize("name", ["ci.yml", "pretext-e2e.yml"])
def test_only_pull_request_runs_are_superseded(name: str) -> None:
    concurrency = _load(name)["concurrency"]

    # A shared group with cancel-in-progress cancels a running push-to-main run, and even
    # without it a third queued run drops the pending one, so non-PR runs get a group of
    # their own (the run id) and only pull request runs are cancelled when superseded.
    assert concurrency["cancel-in-progress"] == "${{ github.event_name == 'pull_request' }}"
    assert "${{ github.event_name == 'pull_request' && github.ref || github.run_id }}" in concurrency["group"]


def test_pretext_e2e_runs_when_its_install_constraints_change() -> None:
    text = (WORKFLOWS / "pretext-e2e.yml").read_text(encoding="utf-8")
    triggers = _triggers(yaml.safe_load(text))
    constraint_files = set(re.findall(r"pip install[^\n]*?-c\s+(\S+)", text))

    assert constraint_files == {"requirements-ci.txt"}
    for event in ("push", "pull_request"):
        paths = triggers[event]["paths"]
        assert "pyproject.toml" in paths
        assert constraint_files <= set(paths), f"{event} path filter misses {constraint_files - set(paths)}"


def _action_pins() -> list[tuple[str, int, str, str, str | None]]:
    pins = []
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            match = _USES.match(line)
            if match:
                pins.append((path.name, number, match["action"], match["ref"], match["comment"]))
    return pins


def test_every_action_is_pinned_to_a_commit_with_a_consistent_major_comment() -> None:
    pins = _action_pins()
    assert pins
    labels_by_commit: dict[tuple[str, str], set[str]] = defaultdict(set)
    commits_by_label: dict[tuple[str, str], set[str]] = defaultdict(set)
    for name, number, action, ref, comment in pins:
        assert re.fullmatch(r"[0-9a-f]{40}", ref), f"{name}:{number} {action} is not pinned to a commit"
        assert comment is not None and re.fullmatch(r"v\d+", comment), f"{name}:{number} lacks a '# vN' comment"
        labels_by_commit[(action, ref)].add(comment)
        commits_by_label[(action, comment)].add(ref)

    # One commit carries one major label everywhere, and one label names one commit.
    assert all(len(labels) == 1 for labels in labels_by_commit.values()), dict(labels_by_commit)
    assert all(len(commits) == 1 for commits in commits_by_label.values()), dict(commits_by_label)


def test_pretext_e2e_keeps_upload_artifact_v5() -> None:
    # origin/main used actions/upload-artifact@v5; the pin must not fall back to the v4 line.
    pins = [pin for pin in _action_pins() if pin[0] == "pretext-e2e.yml" and pin[2] == "actions/upload-artifact"]

    assert [(ref, comment) for _n, _l, _a, ref, comment in pins] == [("330a01c490aca151604b8cf639adc76d48f6c5d4", "v5")]


def test_pypi_publishing_waits_for_a_reviewer() -> None:
    # Only the publish job can mint a PyPI credential. It runs after verify and in the pypi
    # environment, and verify stops the run when that environment has no required reviewer:
    # GitHub creates a missing environment unprotected, which would let the upload run unapproved.
    workflow = _load("publish.yml")
    assert set(_triggers(workflow)) == {"workflow_dispatch"}
    assert workflow["permissions"] == {"contents": "read"}
    minting = [name for name, job in workflow["jobs"].items() if job.get("permissions", {}).get("id-token") == "write"]
    assert minting == ["publish"]
    publish = workflow["jobs"]["publish"]
    assert publish["needs"] == "verify"
    assert publish["environment"]["name"] == "pypi"
    verify_scripts = "\n".join(step.get("run", "") for step in workflow["jobs"]["verify"]["steps"])
    assert "environments/pypi" in verify_scripts
    assert 'select(.type == "required_reviewers")' in verify_scripts


def _eval_preflight() -> tuple[dict[str, Any], dict[str, Any]]:
    workflow = _load("agent-eval.yml")
    job = workflow["jobs"]["preflight"]
    (step,) = [step for step in job["steps"] if step.get("id") == "configured"]
    # Without a ``shell`` key at the step, job or workflow level, GitHub runs the step as
    # ``bash -e {0}``, as the test below does.
    assert "shell" not in step and "shell" not in job.get("defaults", {}).get("run", {})
    assert "shell" not in workflow.get("defaults", {}).get("run", {})
    return job, step


def test_agent_eval_job_waits_for_a_preflight_that_reads_the_same_inputs() -> None:
    workflow = _load("agent-eval.yml")
    job, step = _eval_preflight()
    eval_job = workflow["jobs"]["agent_eval"]
    assert eval_job["needs"] == "preflight"
    assert (
        str(eval_job["if"]).removeprefix("${{").removesuffix("}}").strip()
        == "needs.preflight.outputs.run_eval == 'true'"
    )
    assert job["outputs"] == {"run_eval": "${{ steps.configured.outputs.run_eval }}"}
    # The preflight reads the model id and the key as the eval job and its run step do.
    (run_step,) = [step for step in eval_job["steps"] if step.get("name") == "Run the eval against the model"]
    assert step["env"]["VIEWSPEC_EVAL_MODEL"] == eval_job["env"]["VIEWSPEC_EVAL_MODEL"]
    assert step["env"]["ANTHROPIC_API_KEY"] == run_step["env"]["ANTHROPIC_API_KEY"]


@pytest.mark.skipif(
    not sys.platform.startswith("linux") or shutil.which("bash") is None,
    reason="the agent-eval workflow runs its steps with bash on Linux",
)
@pytest.mark.parametrize(
    ("event", "model", "key", "runs", "missing"),
    [
        ("schedule", "", "", False, ["the repository variable VIEWSPEC_EVAL_MODEL", "the secret ANTHROPIC_API_KEY"]),
        ("schedule", "test-model", "", False, ["the secret ANTHROPIC_API_KEY"]),
        ("schedule", "", "test-key-value", False, ["the repository variable VIEWSPEC_EVAL_MODEL"]),
        ("schedule", "test-model", "test-key-value", True, []),
        # A person who starts a run is told when it did not happen. A manual run never skips: the
        # eval job runs, and its run step exits 2 and turns the run red when the key is missing.
        ("workflow_dispatch", "test-model", "", True, []),
        ("workflow_dispatch", "test-model", "test-key-value", True, []),
    ],
)
def test_scheduled_agent_eval_skips_quietly_until_it_is_configured(
    tmp_path: Path, event: str, model: str, key: str, runs: bool, missing: list[str]
) -> None:
    _job, step = _eval_preflight()
    output = tmp_path / "github_output"
    output.write_text("", encoding="utf-8")
    script = tmp_path / "step.sh"
    script.write_text(step["run"], encoding="utf-8")

    result = subprocess.run(
        ["bash", "--noprofile", "--norc", "-e", str(script)],
        env={
            "PATH": os.environ["PATH"],
            "GITHUB_EVENT_NAME": event,
            "GITHUB_OUTPUT": str(output),
            "VIEWSPEC_EVAL_MODEL": model,
            "ANTHROPIC_API_KEY": key,
        },
        capture_output=True,
        text=True,
        timeout=60,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert output.read_text(encoding="utf-8").splitlines() == [f"run_eval={'true' if runs else 'false'}"]
    commands = [line for line in result.stdout.splitlines() if line.startswith("::")]
    if runs:
        assert commands == []
    else:
        assert commands == [
            f"::notice title=Agent eval skipped::The scheduled eval is not configured. Set {' and '.join(missing)} to turn it on."
        ]
    if key:
        assert key not in result.stdout + result.stderr


# The steps below run the pretext-e2e job's own shell code against stubbed inputs, so the
# assertions are checked as the runner executes them rather than as text.
_RUNS_LIKE_THE_E2E_JOB = pytest.mark.skipif(
    not sys.platform.startswith("linux") or shutil.which("bash") is None,
    reason="the pretext-e2e job runs its steps with bash on Linux",
)


def _browser_proof_step(name: str) -> tuple[str, dict[str, str]]:
    job = _load("pretext-e2e.yml")["jobs"]["browser-proof"]
    (step,) = [step for step in job["steps"] if step.get("name") == name]
    # Without a ``shell`` key at the step, job or workflow level, GitHub runs the step as
    # ``bash -e {0}``, as _run_step does.
    workflow_defaults = _load("pretext-e2e.yml").get("defaults", {}).get("run", {})
    assert "shell" not in step and "shell" not in job.get("defaults", {}).get("run", {})
    assert "shell" not in workflow_defaults
    env = {key: str(value) for key, value in job["env"].items() if "${{" not in str(value)}
    return step["run"], env


def _run_step(
    script: str, env: dict[str, str], tmp_path: Path, tools: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for tool, body in tools.items():
        stub = bin_dir / tool
        stub.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
        stub.chmod(0o755)
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir(exist_ok=True)
    script_path = tmp_path / "step.sh"
    script_path.write_text(script, encoding="utf-8")
    return subprocess.run(
        ["bash", "--noprofile", "--norc", "-e", str(script_path)],
        env={
            **env,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "VIEWSPEC_PRETEXT_E2E_ARTIFACT_DIR": str(artifact_dir),
        },
        capture_output=True,
        text=True,
        timeout=60,
    )


def _printing(output: str) -> str:
    return f"printf '%s\\n' {shlex.quote(output)}"


def _next_patch(version: str) -> str:
    *head, patch = version.split(".")
    return ".".join([*head, str(int(patch) + 1)])


def _toolchain(env: dict[str, str], **overrides: str) -> dict[str, str]:
    versions = {
        "python": env["PYTHON_VERSION"],
        "node": f"v{env['NODE_VERSION']}",
        "npm": f"{env['NPM_MAJOR_MINOR']}.8",
        "bun": env["BUN_VERSION"],
    }
    versions.update(overrides)
    return {tool: _printing(version) for tool, version in versions.items()}


def test_pretext_e2e_pins_npm_to_major_minor_and_the_rest_exactly() -> None:
    _script, env = _browser_proof_step("Record pinned toolchain")

    assert "NPM_VERSION" not in env
    assert re.fullmatch(r"\d+\.\d+", env["NPM_MAJOR_MINOR"])
    for key in ("PYTHON_VERSION", "NODE_VERSION", "BUN_VERSION", "PLAYWRIGHT_VERSION"):
        assert re.fullmatch(r"\d+\.\d+\.\d+", env[key]), key


@_RUNS_LIKE_THE_E2E_JOB
@pytest.mark.parametrize("patch", ["0", "8", "31"])
def test_pretext_e2e_toolchain_accepts_any_npm_patch_of_the_pinned_line(tmp_path: Path, patch: str) -> None:
    script, env = _browser_proof_step("Record pinned toolchain")

    result = _run_step(script, env, tmp_path, _toolchain(env, npm=f"{env['NPM_MAJOR_MINOR']}.{patch}"))

    assert result.returncode == 0, result.stdout + result.stderr
    assert f"{env['NPM_MAJOR_MINOR']}.{patch}" in (tmp_path / "artifacts" / "toolchain.txt").read_text(encoding="utf-8")


# Each case builds, from the pinned line's two numbers, an npm version that is outside that
# line or is not a plain X.Y.Z. Only the regex's ``$`` anchor rejects the last two cases: the
# text after their patch has no dot, so stripping the patch still leaves the pinned line.
_REJECTED_NPM_VERSIONS = {
    "next-minor": lambda major, minor: f"{major}.{minor + 1}.0",
    "previous-minor": lambda major, minor: f"{major}.{minor - 1}.0",
    "next-major": lambda major, minor: f"{major + 1}.{minor}.0",
    "minor-with-a-trailing-digit": lambda major, minor: f"{major}.{minor}0.0",
    "major-with-a-leading-digit": lambda major, minor: f"1{major}.{minor}.0",
    "no-patch": lambda major, minor: f"{major}.{minor}",
    "prerelease": lambda major, minor: f"{major}.{minor}.8-pre.1",
    "four-parts": lambda major, minor: f"{major}.{minor}.8.1",
    "non-numeric-patch": lambda major, minor: f"{major}.{minor}.x",
    "v-prefix": lambda major, minor: f"v{major}.{minor}.8",
    "empty": lambda major, minor: "",
    "build-metadata": lambda major, minor: f"{major}.{minor}.8+build",
    "trailing-space": lambda major, minor: f"{major}.{minor}.8 ",
}


@_RUNS_LIKE_THE_E2E_JOB
@pytest.mark.parametrize("case", sorted(_REJECTED_NPM_VERSIONS))
def test_pretext_e2e_toolchain_rejects_npm_outside_the_pinned_line(tmp_path: Path, case: str) -> None:
    script, env = _browser_proof_step("Record pinned toolchain")
    major, minor = (int(part) for part in env["NPM_MAJOR_MINOR"].split("."))
    npm = _REJECTED_NPM_VERSIONS[case](major, minor)

    result = _run_step(script, env, tmp_path, _toolchain(env, npm=npm))

    assert result.returncode != 0, f"npm {npm!r} was accepted"


@_RUNS_LIKE_THE_E2E_JOB
@pytest.mark.parametrize("tool", ["python", "node", "bun"])
def test_pretext_e2e_toolchain_still_pins_the_other_tools_exactly(tmp_path: Path, tool: str) -> None:
    script, env = _browser_proof_step("Record pinned toolchain")
    pinned = {"python": env["PYTHON_VERSION"], "node": f"v{env['NODE_VERSION']}", "bun": env["BUN_VERSION"]}[tool]

    result = _run_step(script, env, tmp_path, _toolchain(env, **{tool: _next_patch(pinned)}))

    assert result.returncode != 0, f"{tool} {_next_patch(pinned)} was accepted"


def _junit(*suites: dict[str, int], root: str = "testsuites") -> str:
    elements = []
    for counts in suites:
        attributes = " ".join(f'{key}="{value}"' for key, value in counts.items())
        elements.append(f'<testsuite name="pytest" {attributes}></testsuite>')
    if root == "testsuite":
        (element,) = elements
        return element
    return f'<testsuites name="pytest tests">{"".join(elements)}</testsuites>'


def _passing(tests: int) -> dict[str, int]:
    return {"errors": 0, "failures": 0, "skipped": 0, "tests": tests}


def _run_result_contract(tmp_path: Path, junit: str) -> subprocess.CompletedProcess[str]:
    script, env = _browser_proof_step("Validate E2E result contract")
    (tmp_path / "artifacts").mkdir()
    (tmp_path / "artifacts" / "junit.xml").write_text(junit, encoding="utf-8")
    python = f'exec {shlex.quote(sys.executable)} "$@"'
    return _run_step(script, env, tmp_path, {"python": python})


@_RUNS_LIKE_THE_E2E_JOB
@pytest.mark.parametrize(
    "junit",
    [
        _junit(_passing(3)),
        _junit(_passing(3), root="testsuite"),
        _junit(_passing(4)),
        _junit(_passing(23)),
        _junit(_passing(2), _passing(1)),
    ],
    ids=["three", "three-bare-suite", "four", "twenty-three", "two-suites"],
)
def test_pretext_e2e_result_contract_accepts_at_least_three_clean_tests(tmp_path: Path, junit: str) -> None:
    result = _run_result_contract(tmp_path, junit)

    assert result.returncode == 0, result.stdout + result.stderr


@_RUNS_LIKE_THE_E2E_JOB
@pytest.mark.parametrize(
    "junit",
    [
        _junit(_passing(2)),
        _junit(_passing(1), _passing(1)),
        _junit(),
        _junit({**_passing(3), "failures": 1}),
        _junit({**_passing(23), "failures": 1}),
        _junit({**_passing(3), "errors": 1}),
        _junit({**_passing(23), "errors": 1}),
        _junit({**_passing(3), "skipped": 1}),
        _junit({**_passing(23), "skipped": 16}),
        _junit(_passing(3), {**_passing(1), "failures": 1}),
        # Equal non-zero counts pass the chained comparison; only its trailing ``== 0`` fails them.
        _junit({**_passing(9), "failures": 1, "errors": 1, "skipped": 1}),
    ],
    ids=[
        "two",
        "two-suites-of-one",
        "no-suites",
        "failure",
        "failure-in-larger-run",
        "error",
        "error-in-larger-run",
        "skip",
        "skips-in-larger-run",
        "failure-in-second-suite",
        "one-of-each",
    ],
)
def test_pretext_e2e_result_contract_rejects_too_few_or_unclean_tests(tmp_path: Path, junit: str) -> None:
    result = _run_result_contract(tmp_path, junit)

    assert result.returncode != 0
    assert "AssertionError" in result.stderr


# The first grpcio-tools release that publishes wheels for a CPython minor version. With an
# older pin, every dev install on that Python compiles grpcio-tools from source, which needs a
# C++ toolchain and takes minutes. Releases from 1.75.1 on publish cp311 through cp314 wheels.
_FIRST_GRPCIO_TOOLS_WITH_WHEELS = {"3.14": (1, 75, 1)}


def _exact_pins(requirements: list[str]) -> dict[str, str]:
    pins = {}
    for requirement in requirements:
        match = re.fullmatch(r"([A-Za-z0-9_.-]+)\s*==\s*([0-9][0-9A-Za-z.]*)", requirement.split(";", 1)[0].strip())
        if match:
            pins[match.group(1).lower()] = match.group(2)
    return pins


def test_dev_extra_grpcio_tools_ships_wheels_for_every_declared_python() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    declared = {
        classifier.rsplit(" :: ", 1)[1]
        for classifier in project["classifiers"]
        if re.fullmatch(r"Programming Language :: Python :: 3\.\d+", classifier)
    }
    pinned = _exact_pins(project["optional-dependencies"]["dev"])["grpcio-tools"]
    version = tuple(int(part) for part in pinned.split("."))

    assert "3.14" in declared
    for python, first in _FIRST_GRPCIO_TOOLS_WITH_WHEELS.items():
        if python in declared:
            assert version >= first, f"grpcio-tools=={pinned} ships no cp{python.replace('.', '')} wheel"


def test_exact_dev_pins_match_the_ci_constraints() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    constraints = _exact_pins(
        [line for line in (ROOT / "requirements-ci.txt").read_text(encoding="utf-8").splitlines() if "==" in line]
    )
    declared = {
        name: version
        for extra in project["optional-dependencies"].values()
        for name, version in _exact_pins(extra).items()
    }

    assert declared
    assert {name: constraints.get(name) for name in declared} == declared


def test_pre_commit_runs_the_ruff_release_ci_pins() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    pinned = _exact_pins(project["optional-dependencies"]["dev"])["ruff"]
    config = yaml.safe_load((ROOT / ".pre-commit-config.yaml").read_text(encoding="utf-8"))
    (ruff,) = [repo for repo in config["repos"] if repo["repo"] == "https://github.com/astral-sh/ruff-pre-commit"]

    # The hooks are the local copy of CI's `ruff check .` and `ruff format --check .`.
    # Another ruff release formats and lints differently, so code its hooks accept can fail CI.
    assert ruff["rev"] == f"v{pinned}"


def test_protobuf_floor_job_installs_the_declared_floor() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    (requirement,) = [dependency for dependency in project["dependencies"] if re.match(r"protobuf\b", dependency)]
    floor = re.search(r">=\s*([0-9][0-9A-Za-z.]*)", requirement)
    commands = "\n".join(step.get("run", "") for step in _load("ci.yml")["jobs"]["protobuf_floor"]["steps"])

    # The job imports the package with the oldest protobuf it declares. A new protoc moves the floor
    # (tests/test_schema_source.py ties it to the gencode version), and the job's exact pin has to
    # move with it: a pin below the new floor makes the job's install unresolvable.
    assert floor is not None, requirement
    assert re.findall(r"protobuf==([0-9][0-9A-Za-z.]*)", commands) == [floor.group(1)]


def test_browser_bridge_job_switches_on_the_suites_it_runs() -> None:
    job = _load("ci.yml")["jobs"]["browser_bridge"]
    steps = job["steps"]
    probe = BRIDGE_PROBE.relative_to(ROOT).as_posix()
    commands = [step.get("run", "") for step in steps]

    # Playwright comes from the experiment's own lockfile, without install hooks, and nothing sets
    # NODE_PATH: bridge.js has to find the copy beside it, as it does under an agent host.
    assert [step["run"] for step in steps if step.get("working-directory") == probe][0] == "npm ci --ignore-scripts"
    assert "NODE_PATH" not in yaml.safe_dump(job)
    # The experiment's two scripts exit 1 on their first failed check.
    for script in ("demo_agent.py", "demo_mcp.py"):
        assert f"python {probe}/{script}" in commands
    # The conformance runner opts in both backends and rejects skipped/differing
    # cases. Its execution contract is tested in test_browser_conformance_gate.py.
    (suite,) = [step for step in steps if f"python {probe}/check_conformance.py" in step.get("run", "")]
    assert "VIEWSPEC_CHROMIUM=" in suite["run"]
    for script in ("demo_agent.py", "demo_mcp.py"):
        assert f"VIEWSPEC_BROWSER_BACKEND=rust python {probe}/{script}" in suite["run"]
    # The Rust host keeps Chromium's sandbox, which needs unprivileged user namespaces; the runner's
    # AppArmor setting forbids them until a step allows them, before anything launches that host.
    sandbox = commands.index("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0")
    rust_launches = [i for i, command in enumerate(commands) if "VIEWSPEC_CHROMIUM=" in command]
    assert rust_launches and sandbox < min(rust_launches)


# --- Dependabot -------------------------------------------------------------------------------

DEPENDABOT = ROOT / ".github" / "dependabot.yml"
_MAJOR = "version-update:semver-major"
# Packages whose exact version is a contract in code, tests, workflows or generated output.
# Dependabot never proposes them; CONTRIBUTING.md has the hand-bump steps for each.
_HAND_BUMPED = {
    "pip": {"grpcio-tools", "pyright", "ruff"},
    "npm": {"@chenglou/pretext", "@chenglou/freerange", "@playwright/test", "playwright", "typescript"},
}


def _dependabot_updates() -> dict[str, dict[str, Any]]:
    updates = yaml.safe_load(DEPENDABOT.read_text(encoding="utf-8"))["updates"]
    ecosystems = [update["package-ecosystem"] for update in updates]
    # One entry per ecosystem: separate entries cannot share a group, so they open separate PRs.
    assert len(ecosystems) == len(set(ecosystems)), ecosystems
    return {update["package-ecosystem"]: update for update in updates}


def _groups(update: dict[str, Any], applies_to: str) -> list[dict[str, Any]]:
    """The groups of a Dependabot entry for one kind of update; ``applies-to`` defaults to version updates."""
    return [group for group in update["groups"].values() if group.get("applies-to", "version-updates") == applies_to]


def test_dependabot_opens_one_grouped_minor_and_patch_pull_request_per_ecosystem() -> None:
    updates = _dependabot_updates()

    assert set(updates) == {"pip", "npm", "github-actions"}
    for ecosystem, update in updates.items():
        assert update["schedule"]["interval"] == "weekly", ecosystem
        # A grouped run opens one pull request; a small limit caps the damage if grouping ever
        # stops applying (the ungrouped configuration opened 24 at once).
        assert 1 <= update["open-pull-requests-limit"] <= 3, ecosystem
        # One group for version updates and at most one for security updates, nothing else.
        (group,) = _groups(update, "version-updates")
        security = _groups(update, "security-updates")
        assert len(security) <= 1, ecosystem
        assert len(update["groups"]) == 1 + len(security), ecosystem
        assert group["patterns"] == ["*"], ecosystem
        assert sorted(group["update-types"]) == ["minor", "patch"], ecosystem
        # group-by: dependency-name would split the group into one pull request per package.
        assert "group-by" not in group, ecosystem
        # Majors are never proposed as version updates for any package.
        assert {"dependency-name": "*", "update-types": [_MAJOR]} in update["ignore"], ecosystem
        # The update-types ignores do not apply to security updates, so a security update can be a
        # major. A security group takes every one of them: any filter (update-types, exclude-patterns,
        # dependency-type, group-by) would send the updates it leaves out to pull requests of their own.
        for security_group in security:
            assert security_group == {"applies-to": "security-updates", "patterns": ["*"]}, ecosystem


def test_dependabot_leaves_the_declared_python_ranges_alone() -> None:
    pip = _dependabot_updates()["pip"]

    # pyproject.toml declares the ranges the published package supports, and tests and the
    # protobuf_floor job pin their floors. The default strategy acts as increase for this project
    # and raises a floor to every release it proposes, so a PyYAML 6.0.4 would turn PyYAML>=6.0 into
    # PyYAML>=6.0.4. increase-if-necessary moves the exact pins and changes a range only when it
    # excludes the new release; lockfile-only would not move any pin.
    assert pip.get("versioning-strategy") == "increase-if-necessary"


def test_dependabot_updates_every_npm_seed_from_one_entry() -> None:
    npm = _dependabot_updates()["npm"]

    # One entry with `directories` lets its group update all three seeds in a single pull request,
    # which keeps the pins the seeds must share identical. The browser bridge experiment shares the
    # entry for its runtime dependencies (ws relays page sockets): its Playwright is a hand-bumped
    # contract package, but a security fix for what it runs at runtime must reach it.
    probe = BRIDGE_PROBE.relative_to(ROOT).as_posix()
    assert "directory" not in npm
    assert len(npm["directories"]) == len(set(npm["directories"]))
    assert set(npm["directories"]) == {"/" + seed for seed in SEEDS} | {"/" + probe}
    assert all((ROOT / folder / "package-lock.json").is_file() for folder in [*SEEDS, probe])
    runtime = json.loads((BRIDGE_PROBE / "package.json").read_text(encoding="utf-8"))["dependencies"]
    assert runtime and not set(runtime) & {rule["dependency-name"] for rule in npm["ignore"]}
    # Security updates need a group too. Without one, a fix for a package the seeds share opens one
    # pull request per seed, and each fails tests/test_react_dependency_seeds.py because it moves
    # a single seed. The test above checks that the group takes every security update.
    assert _groups(npm, "security-updates"), "npm security updates are not grouped across the seeds"


def test_dependabot_mcp_rule_follows_the_agents_extra_cap() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    (requirement,) = project["optional-dependencies"]["agents"]
    cap = re.search(r"<\s*(\d+)", requirement)
    rules = [rule for rule in _dependabot_updates()["pip"]["ignore"] if rule["dependency-name"] == "mcp"]

    # While the extra caps the MCP SDK below a major, Dependabot must not propose that major;
    # once the cap goes, so must the rule.
    expected = [{"dependency-name": "mcp", "versions": [f">={cap.group(1)}"]}] if cap else []
    assert rules == expected


def test_dependabot_never_proposes_the_pinned_contract_packages() -> None:
    from viewspec.app_freerange import FREERANGE_PACKAGE
    from viewspec.app_pretext import PRETEXT_PACKAGE

    assert {PRETEXT_PACKAGE, FREERANGE_PACKAGE} <= _HAND_BUMPED["npm"]
    updates = _dependabot_updates()
    for ecosystem, update in updates.items():
        ignored = {rule["dependency-name"] for rule in update["ignore"] if set(rule) == {"dependency-name"}}
        assert ignored == _HAND_BUMPED.get(ecosystem, set()), ecosystem

    # Every ignore rule says why in a comment directly above it.
    lines = DEPENDABOT.read_text(encoding="utf-8").splitlines()
    for number, line in enumerate(lines):
        if line.lstrip().startswith("- dependency-name:"):
            assert lines[number - 1].lstrip().startswith("#"), f"dependabot.yml:{number + 1} has no reason comment"
