# Contributing to ViewSpec

Thanks for helping. This page covers the development setup the test suite expects, how to run the
checks CI runs, and the two repository rules that trip up most first contributions: the closed
error-code registry and the changelog. Security reports go through
[`SECURITY.md`](SECURITY.md), not issues or pull requests. All participation is covered by the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Supported platforms

Development is supported on Linux and macOS. CI runs the test suite on Linux (Ubuntu), plus a
Windows job that compiles the conformance corpus and checks it against the pinned goldens; macOS is
supported but not exercised in CI. Browser verification uses POSIX process groups (`os.setsid`), so
the full test suite does not run on Windows.

## Development setup

1. **Python 3.11 or newer.** Create a virtual environment and install the package editable with the
   development extra:

   ```bash
   python -m venv .venv
   . .venv/bin/activate
   python -m pip install --upgrade pip
   python -m pip install -e ".[dev,agents]"
   ```

   `dev` brings `pytest`, `hypothesis`, `ruff` and `pyright` (pinned to the exact versions CI
   uses), `build`, `jsonschema`, and `grpcio-tools` for schema regeneration. `agents` adds the MCP
   SDK (1.x; `mcp<2`) so the real `viewspec mcp` server starts in the tests instead of skipping.

2. **Node.js 22 and npm.** Two npm dependency seeds are committed as lockfiles and installed with
   `npm ci --ignore-scripts`; several tests and the host verifier look for them in place:

   ```bash
   (cd tests/react-app-dependencies && npm ci --ignore-scripts)
   (cd src/viewspec/host_verify_template && npm ci --ignore-scripts)
   ```

   Both `node_modules/` directories are gitignored. Without the seeds, the tests that need them skip
   and print the reason.

   CI installs the seeds, so nothing in the default suite skips for this reason there. A local run
   with these skips is not full coverage; add `-rs` to the pytest command to list every skip and
   its reason.

   The `html-tailwind` and `mcp-app` browser proof has a harness of its own, which only its opt-in
   tests need:

   ```bash
   (cd src/viewspec/html_verify_template && npm ci --ignore-scripts && npx playwright install chromium)
   VIEWSPEC_RUN_HTML_VERIFY_E2E=1 \
   VIEWSPEC_HTML_VERIFY_NODE_MODULES_DIR="$PWD/src/viewspec/html_verify_template/node_modules" \
   python -m pytest -q -m e2e tests/test_html_verify_e2e.py
   ```

   The Studio inspector proof drives the `viewspec studio` overlay in Chromium with the same
   harness:

   ```bash
   VIEWSPEC_RUN_STUDIO_E2E=1 python -m pytest -q -m e2e tests/test_studio_inspector_e2e.py
   ```

   The browser bridge in `experiments/browser-agent-probe` pins a Playwright of its own, which
   `bridge.js` loads from beside it. Its two scripts check one capability at a time, and the opt-in
   suite runs whole agent tasks through its MCP server:

   ```bash
   (cd experiments/browser-agent-probe && npm ci --ignore-scripts && npx playwright install chromium)
   python experiments/browser-agent-probe/demo_agent.py
   python experiments/browser-agent-probe/demo_mcp.py
   VIEWSPEC_RUN_BROWSER_BRIDGE_E2E=1 python -m pytest -q -m e2e tests/test_browser_bridge_e2e.py
   ```

3. **Optional runtimes.** Bun 1.x is only needed for the opt-in Freerange proof and its e2e
   scenarios; ViewSpec never installs it. Nothing in the default suite needs network access.

## Running the checks

Run these from the repository root before opening a pull request; CI runs the same commands, the
test suite on Python 3.11 through 3.14.

```bash
ruff check .
ruff format --check .
python -m compileall -q src tests examples scripts
python -m pytest -q --strict-markers -m "not e2e"
python scripts/regenerate_schema.py check
python scripts/update_corpus_goldens.py --check
python scripts/check_pyright_baseline.py
node tests/seo_static_smoke.mjs
```

`update_corpus_goldens.py --check` fails when compiled output changes; if the change is
intended, run it without `--check` and commit the regenerated `tests/fixtures/corpus_goldens.json`.
`check_pyright_baseline.py` fails when the pyright error count grows above `pyright-baseline.json`.

`ruff format` is the only formatter; run `ruff format .` before committing. The lint rule set
(`I`, `UP`, `B`, `SIM` on top of Pyflakes) and the few deliberate ignores live under
`[tool.ruff.lint]` in `pyproject.toml`.
Markers are strict, so a new marker must be declared in `pyproject.toml`.

### Opt-in end-to-end suites

The `e2e` marker is excluded by default because those tests perform fresh registry-backed installs
and launch real Bun and Chromium runtimes. Opt in explicitly:

```bash
VIEWSPEC_RUN_PRETEXT_E2E=1 python -m pytest -q --strict-markers -m e2e tests/test_app_pretext_e2e.py
```

Set `VIEWSPEC_PRETEXT_E2E_ARTIFACT_DIR` to a fresh directory to retain the generated apps, proof
reports, and support bundles. The weekly `pretext-e2e.yml` workflow runs them with every toolchain
version pinned (npm to its major.minor line).

**Agent eval.** The model-in-the-loop agent eval is opt-in too. `scripts/eval_agent_contract.py`
sends every prompt in `conformance/eval/prompts.json` to a model with the SDK's agent system
prompt. It validates each answer with the SDK and feeds the correction prompt back once. It writes
`eval_report.json` and `eval_report.md` under `.agent-eval-runs/`. It calls a model only when
`VIEWSPEC_EVAL_MODEL` and `ANTHROPIC_API_KEY` are set; without them it exits 2. The test suite
never calls a model.

```bash
VIEWSPEC_EVAL_MODEL=<model-id> ANTHROPIC_API_KEY=<key> python scripts/eval_agent_contract.py
```

`--provider azure-openai` sends the prompts to an Azure OpenAI or Azure AI Foundry deployment
instead, through its chat completions API. It reads the key from `AZURE_OPENAI_API_KEY`, the
resource from `AZURE_OPENAI_ENDPOINT` (`https://<resource>.openai.azure.com` or
`https://<resource>.services.ai.azure.com`), and the API version from `AZURE_OPENAI_API_VERSION`
(default `2025-04-01-preview`); `VIEWSPEC_EVAL_MODEL` is the deployment name. The request sends
`max_completion_tokens`, which reasoning deployments require.

`--dry-run` writes the plan and makes no model call. `--temperature T` sends a sampling temperature
from 0 to 1; without it the request sends none. `--system-prompt PATH` measures another system
prompt. To measure an older published prompt, save it with
`git show <commit>:demos/agent-system-prompt.txt` and pass that file. Structured output is off by
default. `--structured-output` sends a structured-output copy of the SDK schema for each prompt
kind, and `--schema PATH` sends that file as given. The provider may reject `--structured-output`
while the SDK schemas hold JSON maps. The weekly `agent-eval.yml` workflow runs the eval and
uploads the output directory as an artifact. The scheduled workflow reads the repository variable
`VIEWSPEC_EVAL_MODEL` and the secret `ANTHROPIC_API_KEY`. Until both are set, the scheduled run
skips: a notice names what is missing, and the run stays green. A manual run never skips. It always
has a model id, and it fails when the secret is missing. The workflow is separate from the release
gate and blocks nothing.

### Pinned CI dependencies

CI resolves Python dependencies through the pinned `requirements-ci.txt` at the repository root,
passed to pip as a constraints file, so every matrix leg installs identical versions. If you change
a dependency range in `pyproject.toml`, regenerate the pins in the same pull request with the exact
command from the file's header:

```bash
uv pip compile pyproject.toml --all-extras --universal --python-version 3.11 \
    --no-header -o requirements-ci.txt
```

`--universal` keeps the platform-specific pins the Windows job needs, and `--python-version 3.11`
resolves for the oldest supported Python rather than your interpreter. uv rewrites the whole file,
so copy the explanatory comment block back to the top afterwards (`--no-header` only stops uv from
adding its own). Say in the pull request description that the pins changed. Local development is
not required to use the constraints file, but reproducing a CI failure usually means installing
with it:

```bash
PIP_CONSTRAINT=requirements-ci.txt python -m pip install -e ".[dev,agents]"
```

## Dependency updates

Dependabot (`.github/dependabot.yml`) checks once a week and opens at most one grouped version-update
pull request per ecosystem: `pip` (`pyproject.toml` and `requirements-ci.txt`), `npm` (the three
React dependency seeds `src/viewspec/host_verify_template`, `tests/react-tailwind-host` and
`tests/react-app-dependencies`, all in the same pull request), and GitHub Actions.
A grouped pull request carries only minor and patch updates. Dependabot never proposes a
semver-major version update, and never proposes the packages whose exact version is a contract in
the code, the tests or the workflows; a maintainer makes those updates by hand, as "Major updates"
and "Packages Dependabot never proposes" below describe. Security fixes come in pull requests of
their own (see "Security updates").

Dependabot cannot run the repository's generators, so its pull requests usually need one follow-up
commit, pushed to the Dependabot branch, before CI passes. Once that commit is there Dependabot
stops rebasing the pull request, so rebase it yourself if `main` moves; `@dependabot recreate`
discards the commit, so redo it after a recreate. When one package in a group breaks the build and
cannot be fixed in the pull request, comment `@dependabot ignore <package> minor version` (or
`patch version`). Dependabot closes the pull request and stores an ignore condition for that
package's minor (or patch) updates, so it stops proposing them until someone comments
`@dependabot unignore <package>` on one of its pull requests. The condition is stored outside
`dependabot.yml`; `@dependabot show <package> ignore conditions` lists it. Unignore the package
once the problem is fixed.

### Landing the grouped npm pull request

The React target copies `src/viewspec/host_verify_template/package.json` and its lockfile into every
generated app, and `tests/fixtures/corpus_goldens.json` pins their hashes, so every npm update
changes the goldens. Check out the Dependabot branch, then:

```bash
for seed in src/viewspec/host_verify_template tests/react-tailwind-host tests/react-app-dependencies; do
    (cd "$seed" && npm ci --ignore-scripts && npm audit --package-lock-only --audit-level=high)
done
python scripts/update_corpus_goldens.py
python -m pytest -q tests/test_react_dependency_seeds.py tests/test_corpus_goldens.py
```

Commit the regenerated `tests/fixtures/corpus_goldens.json` to the pull request. Nothing else
hard-codes the shared versions: the eval runner's pinned target contract reads the template's
`package.json`. `tests/test_react_dependency_seeds.py` checks that the seeds still agree: one version
for every package two seeds declare, identical `overrides`, and identical lockfile entries
(version, resolved URL and integrity) for every package the lockfiles share. If a seed resolved a
shared transitive package differently, run `npm update <package> --ignore-scripts` in the seed with
the older version and rerun the test. Then run the full checks above.

The template ships in the wheel and every generated app starts from its package files, so the update
is user-visible: add a bullet under `### Changed` in `CHANGELOG.md` that names the new versions.

### Landing the grouped pip pull request

Dependabot moves each exact pin to its latest minor or patch release: the `hatchling` build
requirement in `pyproject.toml` and the pins in `requirements-ci.txt`, except `ruff`, `pyright` and
`grpcio-tools`, which are bumped by hand (`mcp` moves only within 1.x). It leaves the ranges in
`pyproject.toml` alone while they allow the new release
(`versioning-strategy: increase-if-necessary`): they declare what the published package supports,
and the tests and the `protobuf_floor` CI job pin their floors, so raising a floor is a separate
change with its own changelog entry. Dependabot does not rerun the `uv pip compile` resolution
either. Install with the constraints, which fails when the new set conflicts:

```bash
PIP_CONSTRAINT=requirements-ci.txt python -m pip install -e ".[dev,agents]"
```

On a conflict, regenerate the file with the command from its header plus
`--upgrade-package <name>` for each package the pull request updates, copy the header back, and
push the result. Then run the full checks; `pretext-e2e.yml` also runs, because the pins changed.

### Landing the GitHub Actions pull request

Every action is pinned to a commit with a `# vN` comment naming its major version
(`tests/test_ci_config.py` enforces that form). When Dependabot moves a pin within a major it can
rewrite the comment to the full release, for example `# v4.5.0`; change it back to `# v4` in every
workflow before merging.

Dependabot treats every use of an action as one dependency, whatever major each workflow pins.
`actions/upload-artifact` is at v4 in `ci.yml` and `pages.yml` and at v5 in `pretext-e2e.yml`, so a
v4 release may move the `pretext-e2e.yml` pin back to v4. `tests/test_ci_config.py`
(`test_pretext_e2e_keeps_upload_artifact_v5`) pins that v5 commit and fails when the pin moves:
restore the v5 commit if it went back to v4, or put the new commit in the test if it stayed on v5.

### Security updates

Dependabot opens security pull requests only while Dependabot security updates are enabled in the
repository settings, and they do not follow the weekly schedule. Each ecosystem has a
`security-updates` group, so one pull request carries all of an ecosystem's security fixes; the npm
group covers all three seeds, so its pull request moves every seed that has the vulnerable package
and the seeds keep matching. It also covers the browser bridge experiment
(`experiments/browser-agent-probe`), whose runtime dependency `ws` relays page WebSockets; its
Playwright is ignored by name and moves with the seeds. The `update-types` ignores do not apply to security updates, so a
security pull request may be a semver-major update; review it as one (see "Major updates"). Land it
like the grouped pull request of its ecosystem. For npm that means refreshing the goldens, and the
changelog bullet goes under `### Security`.

The packages ignored by name in `dependabot.yml` may get no security pull requests at all. Their
Dependabot alerts, and the weekly `.github/workflows/dependency-audit.yml` run (`npm audit` of every
seed and of the browser bridge experiment at every level, `pip-audit` of the package with every
extra), are the signal to bump them by hand.

### Major updates

Dependabot proposes no semver-major version update, so a maintainer moves a package to a new major
on purpose, in a pull request of its own, after reading its release notes:

- **pip**: when the range in `pyproject.toml` already allows the new major, users can install it
  while CI still tests the old one. Regenerate `requirements-ci.txt` with the command from its
  header plus `--upgrade-package <name>`, copy the header back, and run the full checks. When the
  range excludes the new major, widen the range (`tests/test_distribution_metadata.py` quotes
  several declared ranges), regenerate the pins the same way, and add a changelog entry.
- **npm**: install the new version in every seed that declares the package
  (`npm install --save-exact --ignore-scripts <package>@<version>`, with `--save-dev` for a
  development dependency), refresh the goldens as for the grouped npm pull request, run the full
  checks, and add a changelog entry.
- **GitHub Actions**: move the commit and its `# vN` comment together in every workflow that uses
  the action. For `actions/upload-artifact`, also update the `pretext-e2e.yml` commit that
  `tests/test_ci_config.py` pins.

### Packages Dependabot never proposes

Bump these by hand, each in its own pull request. Search the whole repository for the old version
string as well (`git grep -nF <old version>`): error messages, tests and root files such as
`.pre-commit-config.yaml` can quote it.

- **The `html-tailwind` and `mcp-app` proof harness**: `src/viewspec/html_verify_template` is outside
  the React seeds, because Dependabot would have to keep it equal to `tests/mcp-app-host`.
  `tests/test_html_verify.py` checks that the two pin the same SDK, Playwright, and esbuild versions,
  so bump them together. `.github/workflows/dependency-audit.yml` audits the harness on its schedule.
- **`ruff`**: change the pin in the `dev` extra of `pyproject.toml`, in `requirements-ci.txt`, and
  the `rev` of the ruff hooks in `.pre-commit-config.yaml` (`v<version>`); `tests/test_ci_config.py`
  keeps the three equal. Reinstall, run `ruff format .` and `ruff check .`, and commit the
  reformatting and lint fixes with the bump.
- **`pyright`**: change both pins the same way and run `python scripts/check_pyright_baseline.py`.
  If the count dropped, ratchet the baseline down with `--update`; if it grew, fix the new errors,
  or record the new count with `--update` and say why in the pull request.
- **`grpcio-tools`**: change both pins (`tests/test_ci_config.py` also requires wheels for every
  supported Python), reinstall, and run `python scripts/regenerate_schema.py generate`. It has to
  report `viewspec_pb2.py` and `viewspec_pb2.pyi` unchanged. If it warns that the protoc version
  differs, the new protoc changed the generated module. Either keep the old pin (and restore the
  module with `git checkout src/viewspec/schema`), or keep the new module on purpose: move the
  `protobuf` floor in `pyproject.toml` to the new gencode version (`tests/test_schema_source.py`
  checks it) and the `protobuf==` pin of the `protobuf_floor` job in `.github/workflows/ci.yml`
  to the same version (`tests/test_ci_config.py` checks that), regenerate `requirements-ci.txt`,
  and add a changelog entry. Run `python scripts/regenerate_schema.py check` either way.
- **`mcp` 2.x**: the `viewspec mcp` server only works with MCP SDK 1.x, so the `agents` extra
  caps `mcp<2` and Dependabot proposes only 1.x releases. Moving to SDK 2 is a code change that
  raises the cap and moves the `mcp` rule in `dependabot.yml` to the new cap (`>=3` for `mcp<3`),
  or removes the rule if the cap goes (`tests/test_ci_config.py` ties the rule to the cap).
  `tests/test_mcp_server.py` hard-codes the `agents` requirement and expects a 1.x `mcp` pin in
  `requirements-ci.txt`; update it with the code, regenerate the pins, and add a changelog entry.
- **`@playwright/test`** (and the `playwright` runtime it pins): run
  `npm install --save-dev --save-exact --ignore-scripts @playwright/test@<version>` in each of the
  three seeds, then set the same version in `PLAYWRIGHT_VERSION` in
  `.github/workflows/pretext-e2e.yml` and in `docs/release-checklist.md`
  (`tests/test_react_dependency_seeds.py` checks both). The browser bridge has a lockfile of its
  own that the same test holds to the seeds: run
  `npm install --save-dev --save-exact --ignore-scripts playwright@<version>` in
  `experiments/browser-agent-probe`, then copy the new release's `--disable-features` list into
  `experiments/browser-agent-probe/chrome_launch.js` and set its `PLAYWRIGHT_VERSION`: the bridge
  refuses to start with any other version, and
  `test_chrome_keeps_every_feature_playwright_turns_off` fails showing the list Playwright passes. The new
  release usually expects a new Chromium build: reinstall it as in the development setup, refresh
  the goldens, and run the full suite; `pretext-e2e.yml` runs on the pull request. The template
  ships the pin to every generated app, so add a changelog entry.
- **`typescript`**: `FREERANGE_TYPESCRIPT_VERSION` in `src/viewspec/app_freerange.py` must equal
  the seeds' pin, together with the `_RESOLVED` URL and `_INTEGRITY` from the new lockfile entry
  and the `_TREE` hash of the installed package (the script below prints it). Update the seeds as
  for Playwright (`typescript@<version>`), refresh the goldens, run the opt-in end-to-end suites,
  and add a changelog entry.
- **`@chenglou/pretext`** and **`@chenglou/freerange`**: pinned only in
  `tests/react-app-dependencies`, and as exact artifacts in the code:
  `PRETEXT_VERSION`, `PRETEXT_NPM_RESOLVED`, `PRETEXT_NPM_INTEGRITY` and `PRETEXT_PACKAGE_TREE` in
  `src/viewspec/app_pretext.py` and the version in `src/viewspec/app_pretext_runtime.py`; the
  `FREERANGE_*` constants in `src/viewspec/app_freerange.py` and the lockfile entry
  `src/viewspec/app_react.py` writes. Install the new version in that seed with
  `npm install --save-exact --ignore-scripts <package>@<version>` (add `--save-dev` for
  Freerange), update the constants, refresh the goldens, run both opt-in end-to-end suites, and add
  a changelog entry.

This prints the package-tree hashes the code pins, for the versions installed in the conformance
seed:

```bash
python - <<'EOF'
from pathlib import Path
from viewspec import app_freerange, app_pretext
seed = Path("tests/react-app-dependencies/node_modules")
limit = app_freerange.FREERANGE_TOOL_TREE_MAX_BYTES
print("PRETEXT_PACKAGE_TREE", app_pretext._tree_hash(seed / "@chenglou/pretext"))
print("FREERANGE_PACKAGE_TREE", app_freerange._tree_hash(seed / "@chenglou/freerange", limit))
print("FREERANGE_TYPESCRIPT_TREE", app_freerange._tree_hash(seed / "typescript", limit))
EOF
```

## Repository rules

### The error-code registry is closed

Every `UPPER_SNAKE` code that validation, compilation, `prove`, the shell, host
verification, or motif-plugin tooling can emit in an error, warning, or diagnostic is listed
exactly once in `src/viewspec/error_codes.py`. `tests/test_error_code_registry.py` enforces both
directions: a code used anywhere in `src/viewspec` must be registered, and a registered code must
still be emitted. When you add a code, add it to the registry in the same change; when you stop
emitting one, remove it from the registry. Codes are part of the `local_v1` compatibility contract
(see `docs/compatibility.md`): they are never repurposed, and after 1.0 they are never removed
within a major version. Documentation that names a code is checked too:
`tests/test_docs_error_codes.py` verifies that every registry-looking code cited in `README.md`
and `docs/*.md` exists, with a small explicit allowlist for documented non-registry identifiers.

### Every user-visible change gets a changelog entry

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Add a bullet
under `## [Unreleased]` in the matching `Added`, `Changed`, `Fixed`, `Deprecated`, `Removed`, or
`Security` subsection as part of the pull request that makes the change; describe the behaviour a
user sees, not the implementation. At release time the maintainer moves the `[Unreleased]` entries
under a dated version heading, tags `v<version>`, and adds the compare link at the bottom of the
file (`docs/release-checklist.md` has the full sequence). Do not edit entries for versions that
have already shipped except to fix factual errors.

### Other expectations

- Generated artifacts are compiler output. Never hand-edit `dist/`, `react-output/`, generated
  React, lockfiles, manifests, or proof reports to make a check pass; fix the semantic source or the
  compiler and regenerate.
- Keep pull requests focused. Reformatting, renames, and behaviour changes are easier to review in
  separate changes.
- New behaviour comes with tests. Prefer a bounded Hypothesis strategy for parser or reducer input
  spaces and a Playwright guard for browser-observable behaviour, following the patterns already in
  `tests/`.
- Documentation you touch must stay true. Several tests pin wording in `README.md`,
  `docs/getting-started.md`, `docs/agent-integration.md`, and `skills/viewspec/SKILL.md`, and every
  complete example in `docs/concepts/` must pass `viewspec check`; run the suite after editing them.
- Do not add network calls, telemetry, or automatic installs to the local SDK. The no-network
  posture described in `SECURITY.md` is part of the product.
