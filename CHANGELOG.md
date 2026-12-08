# Changelog

All notable changes to ViewSpec are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and ViewSpec follows
[Semantic Versioning](https://semver.org/) with the compatibility rules in
[docs/compatibility.md](docs/compatibility.md).

## [Unreleased]

### Security

- In the browser bridge experiment, speculation rules can no longer make the browser fetch what the
  policy refuses. A page could add `<script type="speculationrules">` (in its HTML or from a
  script) or send a `Speculation-Rules` header, and Chromium's prefetch service fetched each listed
  URL itself, outside the request handler and DevTools interception: a GET marked
  `--mutation-url`, a `--deny-url` address and an unclassified read all reached the server, and
  the journal recorded none of them. No Chromium switch turns this off, and a CSP that allows
  inline scripts allows inline rules. The bridge now runs Chrome (new headless) instead of the
  headless shell, from a fresh profile with "Preload pages" off, so Chromium refuses every
  speculative prefetch before contact. It also removes the `Speculation-Rules` header from the
  documents it checks. Chrome's own services that the headless shell lacks (Google sign-in, push
  messaging check-in, network time, AI-mode eligibility, secure-DNS probes) are turned off, and a
  net log test checks that in an open session the browser requests nothing the page did not ask
  for. The settings live in `chrome_launch.js` with a copy of Playwright 1.60.0's
  `--disable-features` list; the bridge refuses to start with another Playwright version, and a
  test fails if the copy differs from what Playwright passes. CI checks that the full Chromium
  build is installed. A Chrome that fails to start is started once more from a new profile, and
  the reason goes to stderr. A bridge session takes about 0.5 s longer to open its first page (805 ms
  against 305 ms, median of six on an Apple-silicon Mac).
- In the browser bridge experiment, Chrome no longer asks Google's autofill service about each page
  with a form. Chrome's autofill crowdsourcing, which the headless shell lacks, sent a request to
  `content-autofill.googleapis.com` for every form it parsed (22 over the bounded-response suite).
  The gate refused them in a session with an origin list; in an open session they reached Google.
  `chrome_launch.js` now also turns off `AutofillServerCommunication`, the omnibox AI-mode
  server checks and search preconnects, and the net log test also loads a page with a form in a
  sealed session, where the attempt shows in the log even though the gate refuses it.
- In the browser bridge experiment, a page with writes blocked could still post from a blank tab
  of its own: it called `window.open('')`, wrote a form into the tab and submitted it at once. The
  test server received the post in 9 of 30 runs, and `blocked_writes` stayed empty in all of
  them. Two things in Playwright 1.60 let it through. The bridge closed each new tab with
  `page.close()`, and Playwright stops routing a page's requests as soon as that is called. And a
  tab driven this fast can start its request before Playwright intercepts anything in it, so no
  route is asked at all. New tabs are now closed through Chromium, and every request also waits
  for a check on the browser itself, which is in place before the page loads: a request of the
  page the agent reads goes on, and any other is refused and listed with `new_tab: true`, like
  the other requests of a new tab. A test opens four such tabs at once and fails if the server
  hears from any of them. Each request of the page now takes about 0.2 ms longer.
- In the browser bridge experiment, write blocking and the origin allowlist now cover the tabs a
  page opens. Both were set on the page alone, and a new tab is another page: a form with
  `target="_blank"` that posts was sent to the server with `block_writes` on, a script in a new tab
  could post, and a link or `window.open` could load an origin that `--allow-origin` did not
  allow. `blocked_writes` and `blocked_navigations` stayed empty. Requests are now checked on the
  browser context, so a new tab's requests are stopped and listed like the page's own, with
  `new_tab: true`, in the result of the step that opened the tab. Two agent tasks check it, and
  every agent task now fails if the test site receives a write or a request for another origin.
- The browser experiment now checks destinations, redirects and write permissions against an
  operator policy. Blocked writes return 403 by default. Simulated responses require explicit
  opt-in, and both dispositions take precedence over page success signals in action outcomes.
- Strict privacy withholds native text-entry values and applies output redaction to observations
  and request records. A scoped session can load credentials, retain cookies and local storage
  between opens, and save state to a new private file on close.

### Added

- The browser bridge experiment has an opt-in Rust browser backend
  (`VIEWSPEC_BROWSER_BACKEND=rust`, with `VIEWSPEC_CHROMIUM` set to a Chromium executable). A Rust
  host owns Chromium's launch, profile and CDP transport, and the bridge's policy gate, privacy
  projection and outcome contracts are unchanged. The host starts Chrome with the same switches
  and profile settings as the Playwright backend (`chrome_launch.js`), and the tab guard runs on
  both. It passes the same shared browser cases as the
  Playwright backend, with no skips and no fallback to Playwright. Playwright stays the default;
  `experiments/browser-agent-probe/rust-adapter/PARITY.md` lists what was checked.
- The browser bridge has opt-in bounded replies with observation-qualified handles, focused
  owner views, receipt-only reads, and paged redacted result details. The complete MCP result
  budget covers schemas and evidence as well as text; blocked writes, partial application and
  conservative retry states remain visible. Known owner/frame/route drift refuses dispatch.
- The browser bridge supports scoped UI waits, feedback watching, and bounded action receipts.
  Agents can distinguish an existing state from a new transition and resume observing an action
  without repeating it. Preparation still leaves Save separate; UI and HTTP feedback do not
  establish persistence, and blocked writes remain blocked when their evidence is resumed.
- CI runs the browser bridge in `experiments/browser-agent-probe`. The new `browser_bridge` job of
  `ci.yml` runs `demo_agent.py` and `demo_mcp.py` in Chromium on Python 3.11, then
  `tests/test_browser_bridge_e2e.py`: thirty-four whole agent task cases through the experiment's MCP server,
  each judged by its outcome (the order that was posted, the file that was saved, the page that was
  opened). The suite is opt-in (`VIEWSPEC_RUN_BROWSER_BRIDGE_E2E=1`). The experiment now pins its
  own Playwright in a lockfile, at the version the React seeds pin.
- `diff_lifts` reports the same items in another order: a table sorted by a column, a list ranked
  again. `LiftDiff.reordered` holds a `Reorder` for each run of siblings with the same tag whose
  order differs, by the text the user sees in each, and `lines()` shows it as
  `reordered 3x <tr>: 'Ana 36', 'Bo 41', 'Cy 29'`, right after the messages. `to_json()` has
  `reordered`, and `ChangeCondition` `{"change": "any"}` is met by it. Before, a sort that only
  moved rows gave an empty diff, because page text was compared without its order. An item that
  was added, removed, or rewritten is not part of a reorder.
- In the browser bridge experiment, every `act` and `call` result says whether the action took
  effect. `outcome.status` is `succeeded` (the bridge saw the effect), `failed` (it did not take
  effect), or `uncertain` (it ran and nothing shows whether it worked, or what the agent waited
  for did not show). `outcome.reason` is one line, `outcome.retry` says whether repeating the
  request is `not_needed`, `safe`, or `may_repeat` (it could do the thing twice), and for an
  uncertain outcome `outcome.page` says what the page did meanwhile: `busy` (a request the action
  started is still in flight), `reacted`, or `quiet`. A refused request has an outcome too. Before,
  `ok` was true for a form the browser would not send and for a click that did nothing, and
  nothing told a page that was still working from one that had not reacted. A field that holds
  what a checked step set does not count as the page's answer, so a form call whose submit shows
  nothing is `uncertain`, not `succeeded`.
- The bridge reports what a page does in answer that no reading of the page shows. A step lists
  the dialogs the page raised (`dialogs`, with the question and how it was answered), the tabs it
  opened (`opened`; they are closed and not followed), and how much the page did (`reaction`: DOM
  mutations, requests started, requests still in flight). Before, Playwright dismissed a
  `confirm()` unseen, so a cancelled delete looked like a click that did nothing.
- The bridge's `changes` report a message that the page showed again (`message status 'Saved'
  (shown again)`), one that came and went between two readings (`(shown, now gone)`), and a new
  address or title in the same document (`address /page -> /page#notes`). The page keeps a note of
  every write into a message region. `wait_for {"change": "message"}` is met by a repeated message,
  and `{"change": "any"}` by all of these.

### Changed

- Dependabot now watches `experiments/browser-agent-probe`, so the browser bridge's runtime
  dependency `ws`, which relays page WebSockets for the Rust backend, gets security updates and the
  weekly minor and patch updates with the React seeds. Its Playwright stays a hand-bumped contract
  package that moves with the seeds.
- Browser form calls can prepare a form whose submit button is initially disabled, then wait
  within the call's readiness budget after blur and focus validation. Forms with multiple submit
  actions now require an explicit observed `submitter` instead of choosing the first enabled one.
- Generated React apps now use Tailwind CSS and `@tailwindcss/vite` 4.3.5, Vite 8.3.8, and
  `@vitejs/plugin-react` 6.3.0.
- The weekly `agent-eval.yml` workflow skips until the repository variable `VIEWSPEC_EVAL_MODEL`
  and the secret `ANTHROPIC_API_KEY` are both set. A new `preflight` job records what is missing in
  a notice, the eval job is skipped, and the run stays green. Before, every scheduled run without
  them exited 2 and showed red. A manual run still fails when the secret is missing, so a person who
  starts a run is told when it did not happen.

### Fixed

- In the browser bridge experiment, a browser that reset a tunnel request (`CONNECT`) could stop the
  bridge. Node's HTTP server removes its error listener from a tunnel's socket before handing it
  over, and the gate added its own only after vetting the destination, so a reset during vetting or
  after a refusal was an unhandled error. The bridge exited, and the agent's next call failed with
  `bridge.js stopped`. The gate now listens first, and drops a connection it dialled for a browser
  that has already gone.
- The browser bridge's `choose` no longer reports "no option named" when the page replaces the
  control while it is searched, as a search field that becomes a combobox on focus does. It finds
  the new control and waits for its options; if it cannot, it says the control was replaced.
- Browser form preparation prevents premature and duplicate native submission events and withholds
  activation when the observed form, participating fields, or submission destination changes.
  Results include preparation evidence; edits and application autosaves can still occur before
  a withheld submission, so preparation does not provide rollback or make retries safe.
- The browser bridge finishes date ranges in an explicitly shared calendar, including a named
  grid inside a dialog. This avoids a second input click that can reset the start date. Independent
  calendars still open separately, and ranges whose fields update only after the second day are
  verified together.
- Form calls now recognize an unambiguous visible selection in a single-choice combobox even
  when its option list is partial. Reselecting that value needs no option activation, and omitted
  fields can preserve it. Query-only or conflicting state remains unknown; a stale selected
  marker cannot verify changed query text or allow the wrong value to be submitted.
- A dismissed `confirm` or `prompt` in the browser bridge no longer marks an action `failed` and
  safe to retry. An observed effect still counts as `succeeded`; without other evidence, the
  result is `uncertain` / `may_repeat`. Four browser regressions place an order before asking
  about an optional receipt and check that the server receives exactly one order, through both
  clicks and form calls with either kind of dialog.
- The browser bridge expires observations after SPA history and hash navigations, including
  returning to the original URL and history-state changes at the same URL. Old clicks, form calls,
  and scrolls are refused with `BROWSER_OBSERVATION_STALE` before they can act on a different
  product, even when its button and form reuse the same DOM elements. Six browser regressions
  check the refusal and recovery through a fresh observation.
- The experiment's MCP server (`experiments/browser-agent-probe/mcp_browser_server.py`) starts
  again. Since 0.4.1 it failed at import, because it used `SENSITIVE_NAME_RE`, which that release
  replaced with `names_a_secret`. On Python 3.11 it also failed while the MCP SDK built its tool
  schemas, because it declared them with `typing.TypedDict`. The experiment had no CI, so neither
  showed.
- In the browser bridge experiment, a step can no longer land on another item's control after the
  page redraws itself. Each control now has an identity: its tag, its name, and the card, row, or
  list item around it. A step acts only on an element with that identity. Before, a handle for
  "Add to cart" in one card could add another product: when the page built its list again in a new
  order, the step went to whatever sat at the old position, and when the page wrote other products
  into the same elements, it went to the old element. When several elements have the identity, the
  step is refused (`BROWSER_TARGET_AMBIGUOUS`) and none is picked.
- The bridge's view marks a control that is on the page but cannot be used: one that a dialog
  covers, one in an `inert` section, or one that ignores the pointer. Its line ends with `blocked`,
  and the view opens with what is in the way. A step on such a control is refused at once with the
  reason (`BROWSER_TARGET_BLOCKED`). Before, the view showed it like any other control, and the
  step waited five seconds and reported a timeout.
- A wait in the browser bridge wakes when a script answers by setting only a property (`.value`,
  `.checked`), which changes no DOM. While it waits, the bridge hashes what the page's fields hold,
  every 100 ms; no value is kept. Before, such a wait ran to its timeout: on the fixture, 10 s for
  an answer that came after 400 ms. A wait also wakes for a change the page made between the last
  reading and the start of the wait, which it used to miss until the next change.

## [0.4.1] - 2026-11-15

Fixes to the agent lift, which 0.4.0 was the first release to ship.

### Security

- The agent lift (`lift_html(..., profile="agent")`) no longer keeps the value of a field named
  `api_key`, `apiKey`, `access_key`, `private_key`, `auth`, `pin`, `pwd`, `iban`, or `mfa_code`. The
  secret rule now reads a field's name as whole words, and also reads its `aria-label`,
  `placeholder`, `title`, and label. 0.4.0 kept these values in the lift, in the form's tool schema
  as `default`, and in diffs.
- The agent lift redacts the value of a URL parameter whose name names a secret (`?token=...`,
  `#access_token=...`) in `href`, `src`, and `action`.
- `plan_form_call` no longer runs a page's `pattern` when it holds enough alternatives to backtrack
  for seconds or longer, and no longer raises `OverflowError` on a pattern with a repeat count too
  large for Python. Such a pattern is left to the browser and is left out of the form's tool schema.

### Fixed

- The agent lift no longer redacts `businessName` (it contains "ssn") or a radio group named
  `passenger_type` (it contains "pass"), whose options were all `[redacted]` and could not be
  chosen. Choices, buttons, and range, colour, and file inputs are never redacted by name.
- Lifting a page of many forms or many unlabelled fields, and `diff_lifts` on a page of many
  controls, now take time in proportion to the page: 10,000 one-field forms lift in 0.3 s (was
  10 s), and a diff of two 10,000-item lists takes 0.15 s (was 45 s).
- A control's name and its group's name are cut at 200 characters, so one long label around many
  fields no longer multiplies into the lift (66 MB of JSON from a 26 KB page before, 2.7 MB now).

### Changed

- The README no longer says the lift "never keeps a secret value". It states the rule and its
  limits, and says which two rows of the lift's measurements compare the lift with itself.

## [0.4.0] - 2026-11-11

ViewSpec is now a local, open-source compiler with no hosted service and a much smaller surface.
This is a breaking release; `docs/compatibility.md` allows that before 1.0.

### Added


- `viewspec.compile_mcp_app()` and the `mcp-app` compile target turn an `IntentBundle` into an
  [MCP Apps](docs/mcp-apps.md) `ui://` resource. `viewspec compile --target mcp-app` takes `--uri`
  and `--action-tool ACTION=TOOL` and writes `mcp_app.json` beside the artifact, and the MCP
  `compile` tool takes `uri` and `action_tools`. A pinned bridge handles the host handshake and
  sizing, sends actions as `tools/call`, `ui/message`, or `ui/update-model-context`, and applies
  `structuredContent.viewspecBindings` from tool results. `viewspec check` pins the bridge and
  enforces a 120,000 byte ceiling (`MCP_APP_BRIDGE_MISMATCH`, `MCP_APP_TOO_LARGE`). Other
  `html-tailwind` output is byte-identical.
- `viewspec.mcp_apps.register_mcp_app()` publishes the resource on a FastMCP server and returns a
  decorator for the tools linked to it, including view-only tools through `visibility=["app"]`.
- `MCPAppArtifact.render()` lets a tool return a new bundle, so a tool result can change how many
  rows a view shows. Each render is compiled and checked on the server and arrives as
  `structuredContent.viewspecRoot`. The bridge swaps it in, keeps typed text, focus, and running
  actions, and refuses any root holding a tag or attribute the emitter cannot write, or a `style`
  that `check` would refuse. MCP App documents now always carry the action runtime, because a render
  can bring a view its first action.
- `examples/mcp_app_incident_console.py`, and a CI job that runs compiled apps against the
  `@modelcontextprotocol/ext-apps` SDK host in Chromium.
- `viewspec prove` now proves `html-tailwind` and `mcp-app` in Chromium at the three canonical
  viewports, on a source with `--install` or `--pretext` and on a compiled directory, where both used
  to report `indeterminate`. Nothing is built: a packaged harness with its own lockfile serves
  html-tailwind from a loopback port and mounts an MCP App in the ext-apps `AppBridge`, in a sandboxed
  iframe under the default CSP. It runs the manifest DOM, grid and span, aesthetic layout, overflow,
  overlap, and accessibility checks, and an MCP App must also finish `ui/initialize` and take its own
  compiled root through the tool-result path. `--target mcp-app` joins `viewspec prove`, whose source
  proofs now exit `1` for a nonconformant browser run.
- `--pretext` works on `html-tailwind` and `mcp-app`. The pinned `@chenglou/pretext` `0.0.8` reaches
  the page by evaluation, so the document and its pinned bridge stay byte-identical.
- `viewspec prove --render FILE`, `prove(renders=...)`, and the MCP `prove` tool's `renders` send
  `app.render()` results through a live view and prove each swapped root
  (`PROVE_RENDER_INVALID`). A root the bridge refuses is nonconformant.
- `viewspec.ViewSpecError`, the base of `CompilerInputError`, `UnsupportedMotifError`,
  `DesignSystemError`, `AppBundleError`, and the stable-code errors.
- `viewspec mcp` is rebuilt as a thin stdio server with exactly five tools, `init`, `compile`,
  `check`, `prove`, and `studio`, over the same code as the CLI. It keeps the `agents` extra
  (`mcp>=1.30,<2`), confines every path to its working directory unless `--allow-outside-cwd` is
  passed, and returns failures as reports with a code and a fix. The `studio` tool runs one
  background preview and returns its URL. The server ends promptly on SIGTERM or SIGINT and removes
  the preview's build directory.
- `viewspec.check()`, and the `viewspec.AppBundle` class with `load()`, `from_json()`, and `to_json()`.
- `viewspec check` on a compiled AppBundle directory checks every screen and compares the files
  above the screens with the hashes in their manifest. It used to fail, because the provenance
  manifests live one level down.
- Golden `artifact_hash`, `semantic_digest` and file hashes for every conformance corpus case and
  local target in `tests/fixtures/corpus_goldens.json`, checked on Linux and Windows in CI; the
  React app manifest writes POSIX paths on every platform.
- The default test suite skips, with exact reasons, the tests that need installed Node seeds, full
  git history or a Playwright browser; drift tests cover the landing page;
  the release and corpus scripts have smoke tests.
- Documentation tests: every error code cited in the docs exists in the registry, and the Claude
  Code skill matches the managed instructions.
- `compile(bundle, design=...)` and `compile_html(html, design=...)` accept an `os.PathLike`, such
  as `pathlib.Path("DESIGN.md")`, and read it as a DESIGN.md file; `compile()` applies
  `strict_design` to it. For `compile()`, a `str` is still DESIGN.md content and never
  touches the filesystem: `compile()` does not open it, read it or check whether a file by that
  name exists, so a `str` taken from a request can neither make `compile()` read a local file nor
  reveal which local paths exist. `compile(bundle, design="DESIGN.md")` still fails with
  `DesignSystemError` ("must begin with YAML front matter"); that error now carries an exception
  note that says to pass `pathlib.Path`, the same note for every one-line `str`.
- `TailwindRecipeRegistry`, a read-only set of the React Tailwind emitter's recipe tables, and
  `DEFAULT_TAILWIND_RECIPE_REGISTRY`, the checked-in one. `ReactTailwindTsxEmitter`,
  `emit_compiler_result`, both `resolve_manifest_recipe_metadata` functions,
  `tailwind_recipe_registry_projection`, `tailwind_recipe_registry_digest` and
  `react_contrast_report` take an optional `recipe_registry=` keyword (default
  `DEFAULT_TAILWIND_RECIPE_REGISTRY`); build a variant with `dataclasses.replace`. A registry
  copies its tables into read-only mappings and tuples when it is built (contract values given as
  a set in sorted order), and its digest covers every field. It is checked before an emit writes
  anything and before it has a projection or digest: unsafe classes, a missing recipe, overlay or
  rule id, or a value of the wrong type, such as a contract value given as a string or a
  `rule_precedence` given as a set, fail with the emitter's stable constraint codes. The grid
  classes (`GRID_CLASS_BY_COLUMNS`, `GRID_SPAN_CLASS_BY_COLUMNS`) are not registry fields and stay
  fixed.

- `lift_html(..., profile="agent")` lifts a rendered page for an agent that reads and operates it.
  It keeps form controls, labels, ARIA roles, tab stops, and ViewSpec `data-action-*` attributes;
  returns `controls` and `forms` with accessible names and live state; and describes each form as
  a typed tool through `HtmlLiftResult.form_tool_schemas()`. It never keeps hidden input values or
  secret field values (`HTML_HIDDEN_INPUT_DROPPED`, `HTML_VALUE_REDACTED`). The default `"compile"`
  profile and `compile_html()` output do not change. See
  [docs/local-html-wedge.md](docs/local-html-wedge.md#agent-lift-profile).
- Agent lift controls and forms carry the snapshot `ref` (`data-lift-ref`) that names their element
  in the browser, and controls carry `tag`, `readonly`, and `secret`. `viewspec.raw_html_actions`
  plans browser steps from a single control action (`plan_control_action`) or a form tool call
  (`plan_form_call`), and refuses requests the page cannot take with `AGENT_ACTION_*` and
  `AGENT_FORM_*` codes. Form tool names are unique per page.
- Agent lifts carry `messages`: the text of visible alert, status, log, and `aria-live` regions.
  `viewspec.raw_html_diff.diff_lifts(before, after)` reports what changed between two agent lifts of
  the same page: new messages, changed controls field by field, added and removed controls and
  forms, and page text that appeared or went away. Secret values never appear in a diff.
- `viewspec.raw_html_diff.ChangeCondition` describes a change to wait for after an action (any
  change, a new message, a new page, text shown or gone, a control enabled) and checks it on two
  lifts; a bad condition is `AGENT_WAIT_INVALID`. `viewspec.raw_html_agent.visible_text()` returns all
  the text a user can see on a lifted page.
- Custom ARIA comboboxes own the list they control: its visible options become the combobox's
  options, with refs, and the list is no longer a field of its own. ARIA listboxes have options and a
  selected value, and listbox, combobox, textbox, slider, and spin button names come from labels, not
  content. Controls carry `expanded`. `select` on a custom combobox or listbox, and a combobox field in
  a form tool call, plan a `choose` step that picks an option by name.
- `viewspec.raw_html_actions.plan_scroll(direction, control=None)` plans a scroll of the page or of
  the area that holds a control (`end`, `down`, `up`, `top`), for lists that load more as they scroll.
- Agent lift controls carry `date`, `minimum`, `maximum`, and `popup`; native date and time inputs
  and text fields named or shaped like dates are date fields. `parse_date()` reads common date forms
  and refuses ambiguous numeric dates; `date_value()` puts a value in a field's format and checks
  `min` and `max`. `select` on a native date field plans a `fill` in that format, and on a custom
  date field a `choose_date` step. Form tools give date fields a `format`, and number fields `minimum`
  and `maximum`. `hidden_ids()` returns the nodes a user cannot see.
- File inputs in the agent lift carry `accept` and `multiple`, and show the names of the files they
  hold. `viewspec.raw_html_actions.UploadFile` is a file to upload (its bytes are never shown), and
  `plan_upload()` plans an `upload` step to a file input, or to a button that opens a file chooser.
  It checks the input's `accept` and `multiple`, the file names, and size limits (10 MB a file, 25 MB a
  step). `act` with `upload` and file fields in form tool calls plan upload steps; steps show each
  file's name, media type, and size, never its contents.
- Agent lift date fields carry `date_range` and `range_with`: a field that holds a whole range, or the
  start and end fields of a pair (paired names, or one calendar named by both). `parse_date_range()`
  reads a range, and `plan_date_range()` plans it as one `choose_date_range` step, or as one step per
  field for a pair with a native date field. `select` with a range on a range field, or on a pair field
  (with `lift=`), plans a range. Form tools describe range fields and pairs, and a form call that sets
  both fields of a pair checks their order and plans them as one range.
- The agent profile keeps a link's `download` attribute, and link controls carry it as `download`.
  `viewspec.raw_html_actions.plan_download()` plans a `download` step (click a link or button and
  save the file it downloads); `plan_control_action(control, "download")` does the same.
- `viewspec studio` lays an inspector over the preview. Hovering an element shows its `data-ir-id`,
  binding or action id, motif, region, and the JSON path of its source, such as
  `$.view_spec.bindings[3]` or `$.substrate.nodes.revenue.attrs.value`; a click copies the path,
  Shift+click copies the value path, and Alt+I turns the inspector off and on.
  `GET /__viewspec/inspector.json` returns the map for the current build, and `?id=` returns one
  entry. The compiled files on disk do not change, and Studio still answers only on loopback.
- `viewspec studio` finds `viewspec.compact.json` as well as `viewspec.intent.json` and
  `viewspec.app.json`. For a compact source, the inspector maps each node to its path in the
  canonical bundle that `viewspec check --canonical-out` writes, reports `source_format` in
  `/__viewspec/inspector.json`, and says which document the paths name. The MCP `check` and
  `patch` tools take `canonical_out`, which writes that canonical bundle.
- `viewspec check` and `viewspec compile` apply lossless fixes to an IntentBundle before validation
  and report each one under a new `fixes` key, as `{code, path, message, lossy: false}`, in JSON and
  human output. The fixes add a missing `schema_version: 1`, add a missing empty `slots` or `edges`
  map to a substrate node, set a missing or null root-region `parent_region` to `""`, move a field
  placed one level too high or too low to its one legal position, and spell a `present_as` alias
  canonically (`image`, `divider`, `separator`, `metric`, `number`, `tag`, `chip`, `text_input`,
  `textbox`). Their codes are `FIX_SCHEMA_VERSION_ADDED`, `FIX_EMPTY_RELATIONS_ADDED`,
  `FIX_ROOT_PARENT_REGION_SET`, `FIX_FIELD_RELOCATED`, and `FIX_PRESENT_AS_ALIAS`. When the fixed
  document is valid, `ok` is true and `compile` compiles the fixed document. The compiled artifact
  is the same as for a document written correctly, and the manifest still records the hash of the
  source as written. Lossy problems are never fixed:
  `viewspec.agent.ISSUE_CODE_CLASSIFICATION` maps every issue code to `lossless_fixable` or `lossy`.
  `--no-fix` reports the fixable problems as issues instead, and `--fixed-out PATH` writes the fixed
  source. `viewspec.check()` and `validate_agent_intent_bundle()` take `fix=`. AppBundle screens are
  validated and compiled as written.
- `viewspec check FILE --patch OPS.json` and `viewspec compile FILE --patch OPS.json` apply an RFC
  6902 JSON Patch (`add`, `remove`, `replace`, `move`, `copy`, `test` over RFC 6901 pointers) to an
  IntentBundle source in memory, then validate and compile as usual; `--patched-out PATH` writes the
  patched source, and `compile` records `--patch` in the manifest's `command_args` and hashes the
  patched text. A patch holds at most 256 operations and the result must stay under 256 KB. Failures
  are issues with the codes `PATCH_INVALID`, `PATCH_APPLY_FAILED`, `PATCH_TEST_FAILED`,
  `PATCH_TOO_MANY_OPERATIONS`, `PATCH_RESULT_TOO_LARGE`, and `PATCH_TARGET_FORBIDDEN` (a patch may
  target only an IntentBundle source file, never a compiled directory, imported HTML, or an
  AppBundle). The pure implementation is `viewspec.json_patch`, with no new dependency.
- The MCP server has a sixth tool, `patch(source, operations, out=None, compile_check=True,
  fix=True)`, which applies the operations to an IntentBundle file in memory and returns the `check`
  report; `out` writes the patched source. The `check` tool takes `fix=`.
- `correction_prompt` lists only the remaining issues and names the applied fixes under
  `applied_fixes`, with a `patch_command` beside `retry_command`. `viewspec.agent.REPAIR_LOOP_PROMPT_SECTION`
  holds prompt text for the repair loop.
- `scripts/eval_agent_contract.py` measures how often a model writes valid ViewSpec JSON. It sends
  the 39 prompts in `conformance/eval/prompts.json` to a model with the SDK's agent system prompt.
  It validates each answer with the SDK and retries once with the correction prompt.
  `eval_report.json` and `eval_report.md` give first-pass and second-pass validity, median output
  size, and the top issue codes. The script calls a model only when `VIEWSPEC_EVAL_MODEL` and
  `ANTHROPIC_API_KEY` are set, and `--dry-run` writes the plan without one. Structured output is
  off unless `--structured-output` or `--schema` asks for it. The weekly `agent-eval.yml` workflow
  reads the model id from the repository variable `VIEWSPEC_EVAL_MODEL` and uploads the report as
  an artifact. The SDK and its tests still make no model calls.
- The compact authoring form of an `IntentBundle`: `"format": "compact"` plus the Python builder's
  calls as JSON, at about a sixth of the canonical size. `viewspec check`, `compile`, and `prove`,
  the Python `check()` and `prove()`, the MCP `check`, `compile`, and `patch` tools, and the
  conformance corpus detect a compact file and normalize it into the canonical bundle. A `--patch`
  applies to the compact file as written, so its pointers name the compact document. The lossless
  fixes and the unchanged validator and compiler then run on the canonical bundle; a canonical file
  is handled exactly as before. Normalization drives `ViewSpecBuilder`, so derived ids are the
  builder's and a compact file and its canonical twin compile to the same `artifact_hash` and
  `semantic_digest`. Compact-only problems fail closed with `COMPACT_*` codes at `$.`-rooted compact
  paths. The schema is published as `agent-intent-compact.schema.json`, and
  `docs/agent-integration.md` documents the form. AppBundle screens stay canonical bundles.
- `viewspec init compact --out viewspec.compact.json` and the MCP `init` tool's `what="compact"`
  write the starter in the compact form.
- `--canonical-out PATH` on `viewspec check` and `viewspec compile` writes the canonical document of
  an IntentBundle source after the lossless fixes, with the formatting `viewspec init` uses, whenever
  there is one: a compact source has one once it normalizes, even when a later check fails. For a
  compact source, `fixes` and the canonical issues carry paths into that document. `check --json`
  reports the file as `canonical_out` and reports `source_format: "compact"` for a compact source.
  `--fixed-out` on a compact source is a usage error that names `--canonical-out`.
- `provenance_manifest.json` records `source_format: "compact"` and `compact_source_sha256` for a
  compact source. `compact_source_sha256` and `raw_source_hash` hash the compact text after any
  patch, and `source_hash` hashes exactly the bytes `--canonical-out` writes. `viewspec check`
  validates both keys, and the manifest summary reports `source_format`. Canonical manifests are
  unchanged.
- Compact corpus cases for the starter dashboard and the `examples/*.py` builder bundles, with the
  builder bundles' canonical twins, in `conformance/verification/corpus.json`; the goldens pin that
  each pair shares its artifact hashes.
- `viewspec compile --registry REGISTRY.json` for `--target react-tsx` and `--target
  react-tailwind-tsx` renders every primitive through host-owned React components. The registry maps
  each of the fifteen primitive kinds to a named export of one relative module; `ViewSpecView.tsx`
  imports those exports and passes each component the props and `data-*` provenance attributes it
  writes today plus `as`, the element the default rendering uses. The agent still writes only the
  IntentBundle, canonical or compact. The flag composes with `--patch`, the lossless fixes, and a
  compact source: the source pipeline runs first, and the registry renders the canonical bundle.
  Without the flag the output is byte-identical to before. The flag on any
  other target fails with `REGISTRY_TARGET_UNSUPPORTED`; a bad registry file fails before anything is
  written with `REGISTRY_INVALID`, `REGISTRY_PRIMITIVE_MISSING`, `REGISTRY_PRIMITIVE_UNKNOWN`,
  `REGISTRY_EXPORT_INVALID`, or `REGISTRY_MODULE_INVALID`. See [docs/react-registry.md](docs/react-registry.md).
- The provenance manifest of a registry build records `registry: {sha256, module, primitive_count,
  primitives}` and `--registry` in `command_args`; `viewspec check` verifies the section against the
  emitted source and fails with `REGISTRY_MANIFEST_MISMATCH` on drift. `viewspec check` prints a
  `registry:` line in its manifest summary, and the JSON `manifest_summary` gains a `registry` object.
- `viewspec init registry` writes the default registry JSON and the default module,
  `viewspec-registry.tsx`, which reproduces today's elements so a host can replace one component at a
  time. `examples/react_registry/` holds a shadcn-style reference module that uses class names only: it
  keeps the compiled layout classes and the `vs-*` hooks, and replaces the visual classes.
- `viewspec prove DIR --install` on a `react-tailwind-tsx` registry build mounts the host module from
  beside `ViewSpecView.tsx` in the reference host and asserts `data-ir-primitive` on every node. Its host
  report, `evidence/host-report.json`, records `registry_primitive_assertion_count` and a `registry`
  section. A missing, deeper, or unsafe module fails with `REGISTRY_MODULE_INVALID`. CI runs the React
  Tailwind host proof a second time through a fixture registry.
- `viewspec.emitters.react_registry`: `REACT_PRIMITIVE_KINDS`, `REACT_PRIMITIVE_CONTRACT`,
  `ReactComponentRegistry`, `DEFAULT_REACT_COMPONENT_REGISTRY`, `load_react_component_registry`, and
  `write_default_react_registry`; `ReactTsxEmitter`, `ReactTailwindTsxEmitter`, both
  `emit_compiler_result` functions, `compile_intent_bundle_file_tool`, and
  `wrap_intent_bundle_manifest` take the registry as a keyword.
- AppBundle `schema_version` 5 adds bounded expressions on top of V4 and accepts every V4 bundle
  unchanged. A visibility `when` may combine conditions with `all`, `any`, and `not`, with 2 to 8
  conditions per list, nesting depth 3, and at most 8 leaves per rule. A `state_text` rule may fill
  up to 8 named placeholders from scalar state or selector counts, as in `"{open} open of {total}"`.
  Python replay, Node reducer conformance, the static shell, React, and the generated Playwright
  proof all evaluate the same rules. V3 and V4 reducers, shells, and React apps stay byte-identical,
  and every starter keeps its schema version.
- V5 state text takes closed formatters: `integer`, `decimal` and `percent` with 0 to 6 digits,
  `currency` for USD, EUR, GBP, JPY, CHF, and INR, and `date_iso`. They round half away from zero
  in decimal digit space, never call Intl, a locale, or a time zone, and render any input they do
  not accept as plain V4 text. `conformance/formatters/vectors.json` holds 161 cases that the
  Python reference and the generated TypeScript both pass.
- A V1 to V4 bundle that uses a V5 construct fails with `APP_V5_FEATURE_REQUIRES_SCHEMA_VERSION_5`,
  whose fix is to set `schema_version` to 5. V5 rules fail closed with
  `APP_VISIBILITY_CONDITION_ARITY_INVALID`, `APP_VISIBILITY_CONDITION_TOO_DEEP`,
  `APP_VISIBILITY_CONDITION_TOO_MANY_LEAVES`, `APP_STATE_TEXT_VALUES_INVALID`,
  `APP_STATE_TEXT_VALUES_MISMATCH`, `APP_STATE_TEXT_SELECTOR_MISSING`,
  `APP_STATE_TEXT_SELECTOR_SOURCE_UNSUPPORTED`, and `APP_STATE_TEXT_FORMAT_INVALID`.
- `agent-app-bundle.schema.json` describes `schema_version` 5, and
  `viewspec.app_agent_schema.APPBUNDLE_V5_PROMPT_SECTION` holds the agent guidance for it.
- `skills/viewspec/SKILL.md`, an agent skill with `name` and `description` front matter, which
  `npx skills add nxrobins/viewspec --skill viewspec` installs. It teaches the compact form first,
  the lossless fixes and the `--patch` repair loop, Studio's inspector, the rule that a React
  component registry is host input that the agent never writes, and AppBundle V5.
- `docs/concepts/` has one short page each for the substrate, bindings, motifs, regions, the compact
  form, and proof. Each page has one complete example, and a test checks every example with
  `viewspec check`.
- `docs/comparison.md` sets ViewSpec next to json-render, A2UI, and MCP Apps: where each runs, who
  writes the spec, what comes out, what each checks, and what each does not do.

### Changed


- The `agents` extra now needs `mcp>=1.30`. `FastMCP.resource()` takes `meta` from 1.26, and before
  1.30 a settings warning reaches the stderr that `viewspec mcp --json` keeps for its failure report.
- `--freerange` on an IntentBundle or a compiled directory now fails with
  `APP_FREERANGE_TARGET_UNSUPPORTED`, in place of a general request error, and IntentBundle proof
  reports record `checks.freerange: "not_applicable"`. `--pretext` on a target without a probe fails
  with `APP_PRETEXT_TARGET_UNSUPPORTED`.
- `--install` on an `html-tailwind` source now runs the browser proof. It used to do nothing.
- The CLI is five commands. `init` replaces `init-intent`, `init-app`, and `init-design`
  (`viewspec init [intent|app|design]`). `compile` now also compiles an AppBundle, replacing
  `compile-app`. `check` now also validates a source file, replacing `validate-intent` and
  `validate-app`. `prove` takes the source as an argument and also verifies a compiled directory,
  replacing `prove --intent`, `prove-app`, `verify`, and `verify-host`.
- `viewspec studio` is now a small loopback preview that rebuilds and reloads when the source or
  `DESIGN.md` changes. It no longer starts a background daemon: it runs until interrupted.
- `viewspec.__all__` is now the 13 names in the README: `IntentBundle`, `AppBundle`, `ASTBundle`,
  `ViewSpecBuilder`, `compile`, `compile_mcp_app`, `check`, `prove`, `load_design_system`,
  `DesignSystemContext`, `ViewSpecError`, `ERROR_CODES`, and `__version__`. The concrete errors stay
  importable from `viewspec`. `compile()` now also accepts an `AppBundle`; `prove()` now takes a
  source path first.
- The three React dependency seeds pin `vite` 8.3.5, replacing 8.0.16, which carried a HIGH
  advisory, and declare the `source-map-js>=1.2.2` floor as an npm override.
- Lists and dicts rendered as text use compact JSON separators, `["Ann","Bob"]` and `{"a":1}`
  instead of `["Ann", "Bob"]` and `{"a": 1}`, so page text and artifact hashes change for every
  bundle that binds such a value.
- Dependabot opens one grouped minor-and-patch pull request a week for pip, the three npm seeds
  and GitHub Actions, and groups each ecosystem's security updates into one pull request, so an
  npm security fix updates the seeds together. It proposes no semver-major version update
  and never proposes the packages pinned as contracts in the code, tests or workflows;
  `CONTRIBUTING.md` gives the hand-bump steps for a major update in each ecosystem and for each
  of those packages. Pip version updates move the exact pins
  (`versioning-strategy: increase-if-necessary`) and leave the dependency ranges in
  `pyproject.toml`, the minimum versions the package asks of its users, alone while they allow
  the new release.
  `cryptography` allows up to 52.x. The classifiers declare Linux and macOS; CI runs on
  Linux plus a Windows job that checks the corpus goldens, and does not exercise macOS.
- The source archive ships `tests/`, `conformance/`, `proto/`, the changelog, the contributing
  guide and the security policy, so it carries the library tests, the conformance corpus and the
  schema source. The full suite still needs a git checkout: some tests import or read
  `scripts/`, `demos/`, `docs/`, `examples/`, `integrations/` or `.github/`, or the root files
  `requirements-ci.txt` and `.pre-commit-config.yaml`, none of which the archive includes.
  The package version is read from `src/viewspec/_version.py` alone.
- The protobuf schema source is committed as `proto/universal_ui.proto` with a regeneration
  script and a typed `.pyi` stub next to `py.typed`; CI checks the source against the generated
  code. The `dev` extra pins `grpcio-tools` 1.80.0, which bundles protoc 31.1 and
  ships wheels for Python 3.11 through 3.14.
- Internal planning notes moved to `docs/internal/`; `docs/README.md` indexes the documentation;
  README states the evaluated version of its evidence, the supported platforms and the
  compatibility horizon (D-2 to D-7, H-1). `CONTRIBUTING.md` and `CODE_OF_CONDUCT.md` were added
  (H-2); the release checklist tags and publishes each release (R-7) and says that the site
  deploy does not wait for the PyPI check.
- The Pretext E2E workflow now pins npm to its major.minor line (10.9) instead of the exact patch
  release 10.9.8. Each Node release bundles one npm version, so a later Node patch bump that moves
  npm within 10.9 no longer needs a separate npm edit. The job still requires a plain
  major.minor.patch npm version, and Python, Node, Bun and Playwright stay pinned exactly.
- The Pretext E2E result contract now requires at least three tests with none failed, errored or
  skipped, instead of an exact count, so adding an e2e test no longer fails the gate.
- The single-column product surface detector matches its primary role the way the workspace
  detector does. A role now counts as primary when any of its words is `main` or `primary`,
  ignoring case, where every character other than an ASCII letter or digit separates words;
  before, only the exact roles `main`, `primary`, `primary_column` and `workspace_primary` did.
  `Main`, `Primary Column`, `primary-column` and `main_content` now match, and so do `not_main`,
  `non-primary`, `main-nav`, `main_navigation` and `primary-footer`, as they already did inside a
  workspace; `domain`, `remain` and `mainstream` do not. This changes compiled output: a bundle
  whose root has a single child region, a `stack` whose role newly matches, and no other regions
  now compiles to the `single_column_v1` product surface. Its HTML and TSX output, on all three
  targets, gains product-role styling for the page shell, the column and the dashboard, form,
  detail and hero motifs in it, and, when the root has a one-line `title` that no binding shows
  and the column holds no `hero`, an implicit page header that shows that title. Recompile such
  bundles and review the output. No corpus output changes.
- The React Tailwind recipe tables (`RECIPE_BY_KEY` and the rest) are read once, at import, into
  `DEFAULT_TAILWIND_RECIPE_REGISTRY`. Reassigning or editing them afterwards changes neither what
  the emitter writes nor what `viewspec check` accepts or `viewspec prove` reports.
  `viewspec check` and `check_artifact_dir()` verify React Tailwind artifacts against the default
  registry, so an artifact whose classes came from another registry fails them with
  `TAILWIND_INVENTORY_MISMATCH`.
- Generated React apps start from React and React DOM 19.3.1 (was 19.2.7), Tailwind CSS and
  `@tailwindcss/vite` 4.3.3 (was 4.3.0), `@vitejs/plugin-react` 6.1.2 (was 6.0.2), `@types/react`
  and `@types/react-dom` 19.3.0 (was 19.2.16 and 19.2.3), and `@types/node` 25.9.9 (was 25.5.0).
  The shipped template's `package.json` and lockfile change, so the hashes of every generated
  React app's package files change too. The other two React dependency seeds move to the same
  versions of the packages they declare.

- Releases reach PyPI through `.github/workflows/publish.yml` and PyPI Trusted Publishing. A
  maintainer starts it with the id of the SDK Reliability run that built the release, and it uploads
  that run's exact wheel and sdist once a reviewer approves the `pypi` environment. No PyPI token is
  stored in the repository, and each file carries a provenance attestation.
  `docs/release-checklist.md` lists the steps and the one-time setup.
- `SECURITY.md` says what a refused `viewspec prove` writes (nothing, into a directory it does not
  own) and how the static shell is scanned: by context, so tags, attribute names, attribute values,
  script blocks, and text are each checked for what can run or fetch there.
- `docs/compatibility.md` covers the compact authoring form and `agent-intent-compact.schema.json`,
  and the AppBundle Node.js messages and README lines say V3 to V5.
- `integrations/claude-code/SKILL.md` is now a short pointer to `skills/viewspec/SKILL.md`.
- The README's Agents section, `docs/README.md`, `demos/llms.txt`, and `demos/llms-full.txt` lead
  with the compact form and the repair loop, and list the concept pages, the comparison, and the
  skill. The two `llms` files also cover `viewspec init compact` and `viewspec init registry`, the
  six MCP tools, `--patch`, `--canonical-out`, `--registry`, the Studio inspector, the `mcp-app`
  target, and AppBundle V5.
- The AppBundle headings in `docs/getting-started.md` and `docs/agent-integration.md` say V1 to V5.
- `agent-system-prompt.txt` (`viewspec.agent.AGENT_SYSTEM_PROMPT`) is now generated from the contract
  registries by `viewspec.agent_prompt.build_agent_system_prompt()`. It asks for the compact form by
  default, as `viewspec.compact.json`, and for the canonical form, as `viewspec.intent.json`, only
  for `bulk_action` and AppBundle screens. Its proof commands name the compact source, as the agent
  skill does. It lists the common mistakes first. It shows one complete compact document between
  `<example>` and `</example>` and one compact motif per kind, and each of them passes
  `viewspec check` with no fixes. It carries the repair loop and the AppBundle `schema_version` 5
  guidance. Its contract part and its AppBundle part each stay within 6,000 bytes. The compact
  schema publishes the motif examples as `x-viewspec-examples`. `correction_prompt` now matches the
  source: a compact source is asked for the full compact document (`repair_mode`
  `regenerate_full_compact_document`) and told that `$.view_spec` paths name the document
  `--canonical-out` writes. `retry_command` and `patch_command` name the file that was checked, and
  the report adds `source_format`. Both forms ask for the whole document unless the host asks for an
  RFC 6902 JSON Patch.
- The AppBundle V3 to V5 reducer conformance status gains a third value, `initial_state_only`: the
  generated reducer matched the Python reference at the initial state, and no replay assertion with
  an event ran. `passed` now means that a replay assertion of at least one event passed. The status
  is the same in `shell_manifest.json` (`state_ir.reducer_conformance`), in the conformance report
  of `state_manifest.json` and of the compile and proof reports (new `status` and `initial_replay`
  fields), and in `APP_PROOF.md`. The shell manifest adds `replay_assertion_count` beside
  `replay_ok`, and `APP_PROOF.md` says `not run: no replay assertions` instead of `passed` for a
  bundle that declares none.
- Aesthetic profile colours change where the contrast proof, now measured from the artifact, found
  text below WCAG AA. On `html-tailwind` and `mcp-app`, `aesthetic.data_dense` and
  `aesthetic.neon_cyber` put the table on the ground of their `surface.subtle` token and its row
  headers on that of `surface.strong`, as the artifact resolves them, in rules scoped to the
  profile's root and appended after the base stylesheet (their light ink was 1.23:1 and 1.13:1 on the
  white table). A DESIGN.md whose `colors.surface` repaints those tokens repaints the tables with
  them, as it does the hero and cards, so the starter DESIGN.md that `prove` applies keeps its dark
  ink on white tables. Artifacts of the other profiles keep their stylesheet. The
  `tone.muted` ink darkens in `calm_ops` (`#5d7268` to `#596d64`), `premium_saas` (`#6b668d` to
  `#656085`), `editorial_product` (`#85715f` to `#756354`) and `executive_review` (`#51647a` to
  `#506278`), on every target that applies style tokens. On `react-tailwind-tsx`, `neon_cyber`'s
  hero, detail terms and detail descriptions take light ink, its field groups, generic surfaces and
  list items a dark ground, and its data table a light one; `data_dense`'s hero eyebrow is
  `text-blue-800`; the detail terms of `premium_saas` and `data_dense` are `text-slate-600` and those
  of `editorial_product` `text-rose-700`; and `premium_saas` comparison items sit on white cards. The
  Tailwind recipe registry digest changes with the overlays.

### Removed


- The hosted SaaS client and everything built on it: `compile_remote`, `compile_auto`,
  `compile_app_remote`, `compile_artifact_remote`, the hosted verification client, signed usage
  receipts (`verify_usage_receipt`, `verify_signed_receipt`), `CompilerAPIError`, `DesignRequest`,
  `CompileResponse`, `ViewSpecBuilder.attach_design()`, and the `remote` extra. The `cryptography`
  and `httpx` dependencies are gone. SwiftUI and Flutter were hosted-only, so they are gone too.
- IntentPatch and Converge: `viewspec patch-targets`, `patch-preview`, `patch-apply`, and every
  `converge-*` command, with their Python APIs and published schemas. Regenerate a bundle or apply a
  standard JSON Patch, then run `viewspec check`.
- Review, private Share, and creation rooms: `viewspec review*`, `studio-create`, `studio-accept`,
  `studio-agent-task`, `studio-share-prepare`, `.vsreview` archives, and Studio's Comment and Approve
  loop, `--compare`, `--share`, and `--brief`.
- Every MCP tool except `init`, `compile`, `check`, `prove`, and `studio`. `init-agent`,
  `export-agent-assets`, and `check-agent-assets` are gone; the agent prompt and schemas stay
  published and importable.
- `viewspec doctor`, `lift`, `diff`, `diff-intent`, `diff-app`, `verify-host`, and `verify --repair-out`.
- 247 names from `viewspec.__all__`. Modules such as `viewspec.agent` and `viewspec.intent_tools`
  remain importable but are internal. `load_design_system()` no longer accepts `lint`.
- The `HOSTED_ONLY_FIELD` validation code: those fields are now rejected as `UNKNOWN_FIELD`.
- `demos/launch-assets/` and the Git LFS migration script that was to move them.
- The agent UI evaluation harness, the Studio production canary, the refinement scorecards, the
  human study protocol, and the internal audit and planning documents.

### Fixed


- The Pretext probe no longer reports `line_count_mismatch` for a line Chromium wraps inside the
  probe's 4 pixel fit tolerance, which failed healthy text. This also changes the probe that
  `react-tailwind-app` generates.
- `--force` refuses an output directory that holds the source or DESIGN.md. It used to delete them
  along with the old output.
- The landing page's section headings render at their designed 25px to 40px. A missing space around
  `+` in `calc()` made every `h2` inherit the 16px body size. A static check and a browser test now
  cover this. The `.sub` and `.lead` rules failed the same way; they are removed and stay at 16px.
- Non-ASCII text in list and dict bindings renders as UTF-8 instead of `\u` escapes.
- The declared protobuf requirement matches the generated schema: `protobuf>=6.31.1,<8`. The
  package did not import with protobuf 5.x.
- The local review daemon no longer answers an agent poll with `REVIEW_SERVER_START_FAILED` when a
  temporary file or candidate directory disappears while the session storage is being sized:
  the size walk skips entries that vanish between listing and inspection and still rejects
  symbolic links.
- The React Tailwind emitter no longer writes to another module's globals: it assigned seven
  attributes on `recipes.py` on every call. Emits with different recipe registries can run at the
  same time, and `tailwind_recipe_registry_digest()` no longer depends on names that earlier code
  reassigned. Compiled output and the default registry digest are unchanged.

- `prove` measures contrast from the compiled artifact. It used to report `a11y_contrast: "passed"`
  from a table of colour pairs chosen by profile name, without reading the colours the artifact was
  written with: a DESIGN.md that set every colour to white passed with a minimum ratio of 4.55. Now
  every text node's ink is checked against the background of its nearest ancestor that paints one,
  read for `html-tailwind` and `mcp-app` from the document's inline styles (DESIGN.md colours
  included) and `<style>` rules, and for `react-tailwind-tsx` from the classes each node is emitted
  with. A node below its threshold fails with `A11Y_CONTRAST_BELOW_AA`, which names the node, both
  colours and the ratio, so the white design now fails at 1.0:1. A colour the proof cannot resolve to
  an sRGB value fails it with the new code `A11Y_CONTRAST_UNRESOLVED`, which names the node and the
  value. The Tailwind palette gains `red-50`, the ground of the error-state recipes. `react-tsx`
  proofs, whose inline style objects the measurement does not read, report `a11y_contrast:
  "not_applicable"` instead of a pass. The proof's `a11y` section adds `contrast_source`,
  `contrast_unresolved` and `contrast_unresolved_labels`, and each failure label now names a node.
- `check` accepts the html-tailwind and mcp-app output that `compile` writes for text with two
  spaces, a leading or trailing space, a newline, a tab, or a no-break space. It collapsed the
  whitespace in each element's text and compared the result with the manifest's text as written: a
  table value `"Ada  Lovelace"` passed `check` on the source and compiled, and then `check` on the
  output and `prove` failed with "text does not match manifest props", and `compile --target
  mcp-app`, `compile_mcp_app()` and `app.render()` failed with `CHECK_FAILED`. Both sides are now
  collapsed before they are compared.
- The default AppBundle target, `html-tailwind-app`, no longer fails on ordinary text. Its shell scan
  read the whole HTML as raw text, so text such as "HTTP: 502 Bad Gateway", "Worker (night shift)" or
  "Nodes online = 12" in a screen, the app title, or a route label passed `viewspec check` and then
  failed `viewspec compile` with `APP_SHELL_NETWORK_SURFACE_REJECTED` or
  `APP_SHELL_EMBEDDING_UNSUPPORTED`, for surfaces that were not there. The scan now reads markup by
  context: tags and attributes for event handlers, embeds, links, import maps, and remote URLs;
  script blocks for worker construction; text and JSON data only for a full URL, which is still
  rejected wherever it appears. A rejection names what matched, in at most 40 characters, and where.
  Markup that is not in the form the compiler writes is still scanned whole.
- A compact document rejects an integer with magnitude above 2^53 (`9007199254740992`) with
  `INTEGER_OUT_OF_SAFE_RANGE`, as the canonical form does. Normalization stores values as 64-bit
  doubles, so a table row whose value was `9007199254740993` passed `viewspec check`, compiled, and
  showed `9007199254740992` on the page. `check`, `compile`, and `prove` now stop before
  normalization and name the value's compact path, such as `$.motifs[0].rows[0].value`. The check
  covers every value the builder stores, at any depth: the root title, item labels, values,
  descriptions, and `values` entries, the title, eyebrow, and description of hero and state motifs,
  and input labels and values. Write such identifiers as JSON strings.
- In the agent lift, a `<button>` whose `type` is empty or unknown submits its form, as the HTML spec
  gives a missing or invalid type the Submit Button state. `type=""` and `type="bogus"` used to make
  it a plain button, so a form call did not click it. Only `type="button"` and `type="reset"` do not
  submit.
- The agent lift resolves ids in their own frame or shadow root. A browser snapshot flattens
  same-origin frames and open shadow roots into one document, and the lift looked ids up across all
  of it: two frames that each had `<input id="email">` both took the first frame's label, and a
  shadow-DOM combobox took the page's `#results` list as its own. The in-page library now marks each
  element outside the page that has or names an id (`id`, `for`, `form`, `list`, `aria-labelledby`,
  `aria-controls`, `aria-owns`, and the like) with `data-lift-scope`: `1` for a frame, `0.2` for a
  shadow root in the page. A label's `for` and a field's `form` resolve in that scope only, as the
  browser resolves them; an ARIA reference that its shadow root does not have falls back to the
  element's document, as the in-page library does when it names the element. A snapshot without the
  hint reads as before.
- A date, time, `datetime-local`, month, or week field's `min` and `max` are read the way its values
  are before the agent lift compares them. A limit was compared as text, and only when it was as long
  as the value: `min="09:00:00"` did not bound the value `08:30`, and a custom date field's
  `min="20/11/2026"` was compared with `2026-11-19` letter by letter. A limit that cannot be read is
  ignored, as the browser ignores it.
- A form tool call also leaves to the browser a `pattern` with more than two quantifiers that leave a
  choice (`*`, `+`, `?`, `{2,}`, `{1,3}`; not an exact count such as `{3}`), as it did a quantified
  group. Quantifiers in a row backtrack without any group: on a 1000-character value,
  `[a-z]+[a-z]+[a-z]+x` takes 0.4 s in Python's `re` and `.*.*.*.*x` more than 20 s. Marks after a
  backslash, inside a character class, and in a group's `(?:` are not counted.
- `compile_html()` and `lift_html()` keep text in page order around inline elements. Text that came
  after an element used to move before it: `<p>Hello <b>world</b> today</p>` compiled to
  `<p>Hello  today<b>world</b></p>`, and the agent lift named a link `', series 12 Doctor Who'`. Agent
  lift names, messages, values, and `visible_text()` now join text as the browser's `innerText`
  does: an inline element's text runs into the text around it, and a block element's text is set
  apart. `LiftNode.text_runs` holds a node's own text split at its children; `to_json()` leaves it out.
- The agent lift counts a control inside another control when the outer one does not own its
  content. A clickable or focusable element the lift only guessed (a `div` with a click listener)
  gives way to the real controls inside it, so the W3C combobox inside such a `div` is found. A tree
  item or menu item keeps the link inside it, so that link and its URL are found. Native links and
  buttons, and ARIA roles whose content is part of them (`button`, `tab`, `checkbox`, `combobox`,
  and the like), still own what they hold.
- `select` on a read-only combobox or listbox plans a `choose` step instead of `AGENT_ACTION_READONLY`.
  ARIA defines `aria-readonly` on a combobox as "not editable, but otherwise operable", and a
  select-only combobox (react-select without search, Ant Design) opens on a click. `fill` on a
  read-only field is still refused.
- A combobox `<input>` whose value is empty takes as its value the text its widget shows beside it,
  as react-select and Ant Design do: the text of the nearest ancestor that has any, without the
  input, lists and options, live regions, labels, buttons, and other fields, and never past a form, a
  list item, a table cell, or a section. The view showed such a combobox with no value, and a diff
  after a choice showed only the widget's announcement.
- `select` on a plain text or search field plans a `choose` step instead of `AGENT_ACTION_UNSUPPORTED`:
  the browser types the value and picks the suggestion that shows, or refuses when no list opens.
  Wikipedia's search box is a plain field until it has focus, then a combobox. A field that cannot
  offer options (a number input, a checkbox) is still refused.
- An ARIA option that shows a description under its title is named by its title, the first line of
  its text, so "Alan Turing" is one option and not the three that start with it. The lift joins text
  as the page lays it out when a browser snapshot marks elements whose layout differs from their
  tag's default (`data-lift-display`: `block` on a span shown as a line of its own, `inline` on a div
  that runs into its line); without the hint, it goes by the tag.
- A form tool call checks each text and number argument the way the browser's constraint validation
  will when the form is sent: an email or URL field's format, `minlength`, `maxlength`, `pattern`,
  `min`, `max`, `step`, and a required field given an empty value. A call the browser would refuse is
  `AGENT_FORM_ARGUMENTS_INVALID` with the reason, before anything happens in the browser; the browser
  shows its own refusal only in a tooltip the page never has. Agent lift controls carry `pattern`,
  `min_length`, `max_length`, and `step`, and form tool schemas say `minLength`, `maxLength`, and
  `pattern`. A single `fill` is not checked: a person can type anything into the field. A secret
  field's value is never shown in the reason ("the value is shorter than 8 characters"). A `pattern`
  with a quantified group (`(a+)+`), or a long one, is left to the browser, since it could make
  Python's `re` run without bound on a value made to defeat it; the browser's refusal reaches the
  agent through the step's `invalid` list.
- A field that nothing labels (`<p>Date: <input>`, as jQuery UI's datepicker demo has) is named by
  the text written beside it: the text just before it in its block, or just after a bare checkbox or
  radio, or the inline element next to it, when it is a short, label-like phrase, without its colon.
  A sentence or a heading is not taken for a label. An id or name such as `datepicker` marks a text
  field as a date field, as `date` already did.
- `viewspec studio` reloads the preview after an edit made right after the page loads. The page
  learned which build it showed from its first status poll, half a second after load, so an edit
  that rebuilt before that poll left the old build on screen until the next edit. Each page now
  carries the generation of its build.
- Names follow two more accessible-name rules, found on the W3C ARIA Authoring Practices examples:
  each element `aria-labelledby` names contributes its own `aria-label` before its text (so a button
  that names itself and a neighbour is "Remove Recipient Name 1", not "X Recipient Name 1"), and an
  `<input role="combobox">` named for a date (the APG Date Picker Combobox) is a date field whose
  `select` opens its calendar.
- Agent lift controls carry the ARIA state a click toggles: `pressed` (`aria-pressed`), `selected`
  (`aria-selected`), `expanded` for any control, not only comboboxes and listboxes, and `sort`, the
  `aria-sort` of the column header a sort button sits in. A diff after a click on a toolbar button,
  a tab, a disclosure, or a table's sort button names the change instead of "no change". `fill`
  on a control that is not an input, a textarea, or an ARIA text box (a select-only `div` combobox)
  is refused with `AGENT_ACTION_UNSUPPORTED` before the browser acts, pointing to `select`.
- The `react-tailwind-app` browser proof clicks once for each replay event and each `repeat`, as
  Python replay applies them. The generated test used to skip every `action_id` event and to click
  a repeated event once, so the proof of a valid bundle failed or checked fewer clicks than the
  replay applied. An `action_id` event clicks its action on its screen, which applies every
  mutation of that trigger, as replay does, and `state_action_count` counts the clicks.
- The `react-tailwind-app` browser proof clicks once for consecutive `mutation_id` events that
  list every mutation of one action in declared order with the same `payload_values`. No click
  applies only part of an action, so any other `mutation_id` event of an action with more than one
  mutation now fails the `react-tailwind-app` compile with `APP_REACT_REPLAY_EVENT_NOT_CLICKABLE`,
  which names the replay, the event, and the mutations of one click. It used to compile, and its
  browser proof failed on a state that did not match, without the cause. The static shell target
  is unchanged.
- The `react-tailwind-app` browser proof no longer checks the resource field text of a binding
  that a `state_text` rule targets. The rule replaces that text, so the proof failed for each
  replay that expected the record. The rule's `expect_text` checks that element.
- The React app verifier requires `state_text_assertion_count` in the runtime report, returns it
  under `assertions`, and `APP_PROOF.md` lists it. The generated test wrote the count, but the
  verifier dropped it. A runtime report without the count fails with
  `APP_REACT_VERIFY_REPORT_INVALID`.
- The typecheck tests that run the pinned `tsc` skip when Node.js is not on `PATH`, as the other
  Node tests do. They used to fail there.
- Every AppBundle schema version rejects an integer above 2^53 in magnitude in `resources`,
  `state`, `mutations`, `selectors`, `visibility`, and `state_replay_assertions` with
  `APP_STATE_INTEGER_OUT_OF_SAFE_RANGE`. Python kept such an integer exact while the generated
  runtime read the nearest double, so text, equality, and replay could disagree. A V1 to V4
  bundle that holds one used to validate and now fails; write larger identifiers as strings.
- A V4 visibility rule whose `when` is `null` fails with `APP_VISIBILITY_CONDITION_INVALID` at its
  `when`. It used to be dropped without an issue, so its target never hid. A missing `when` is
  still reported once, as `APP_VISIBILITY_FIELD_REQUIRED`.
- The generated reducer escapes `<`, `>`, and `&` in its JSON literals in every AppBundle schema
  version, as V5 already did. A V4 static shell inlines the reducer in a `<script>` element, so a
  template, state value, or mutation value holding `</script>` ended the script there: the shell
  failed to compile, or it compiled with the runtime broken and a script element made from the
  data. The escape keeps every value, and a V3 or V4 reducer whose data has none of the three
  characters keeps its bytes.
- AppBundle V4 state text renders the same string in the bake, the replay, and the runtime. The
  generated reducer used to fill `{value}` with a replacement string, so a value holding `$&`,
  `$'`, `` $` ``, or `$$` showed different text at runtime than in the compiled screen and the
  replay. It now inserts the value literally. Python also renders numbers as JavaScript `String()`
  does, so `1e-05` bakes as `0.00001`, `1e21` as `1e+21`, and an integer beyond 2^53 as the double
  the runtime holds. V4 reducers change by that one line; every corpus golden is unchanged.
- `viewspec check` reports `APP_SCHEMA_VERSION_REQUIRED` for an AppBundle whose `schema_version`
  is an array or an object. It used to raise `TypeError`.
- AppBundle V3 to V5 reducer conformance no longer reports `passed` when nothing was replayed. It
  always replays the initial state with zero events and compares the state, every selector, every
  visibility verdict, and every state text between the Python reference and the generated reducer.
  A bundle whose screens are baked from one answer while the page computes another now fails
  `viewspec compile` with `APP_STATE_REDUCER_CONFORMANCE_FAILED`, and the message names the value
  that differs and both answers. Before, with no replay assertion, it compiled and recorded
  `reducer_conformance: "passed"`.
- `viewspec check`, plain `viewspec prove`, and `AppBundle.load` run an AppBundle's
  `state_replay_assertions` through the Python reference, without Node, and fail with the existing
  `APP_STATE_REPLAY_STATE_MISMATCH`, `APP_STATE_REPLAY_SELECTOR_MISMATCH`,
  `APP_VISIBILITY_REPLAY_MISMATCH`, or `APP_STATE_TEXT_REPLAY_MISMATCH` code when an expectation is
  wrong. Before, both passed and only `viewspec compile` or `viewspec prove --with-shell` failed.
  `viewspec compile` now lists every failed expectation instead of the first one.
- A test of the agent lift no longer fails when Hypothesis draws a string that the lift's JSON
  already contains, such as a key name.

### Security


- `viewspec check` rejects inline event handlers (`CHECK_INLINE_EVENT_HANDLER`), `javascript:`,
  `vbscript:` and non-image `data:` URL schemes on every URL-bearing attribute
  (`CHECK_UNSAFE_URL_SCHEME`), unclosed `<script` openers (`CHECK_UNCLOSED_SCRIPT`), remote
  `feImage` and `ping` targets, auto-fetch URLs written as `http:` or `https:` without `//`
  (`src="https:evil.example/x"`), and CSS auto-fetch references hidden behind CSS escapes,
  comments or `image-set()`. It also rejects markup that browsers and Python's `html.parser` parse
  differently, where active content could hide from the scan (`CHECK_AMBIGUOUS_MARKUP`):
  comments, `<![CDATA[` and other `<![` sections, declarations other than `<!DOCTYPE html>`,
  processing instructions, raw-text elements such as `<style>` or `<title>` inside `<svg>` or
  `<math>`, the elements `noscript`, `textarea`, `xmp`, `noembed`, `noframes`, `plaintext` and
  `iframe`, a `<title>`, `<style>` or `<script>` whose text holds nested markup or whose end tag
  carries a solidus or attributes, and NUL characters. The rules scan the raw text, so they do
  not depend on how a given Python release recovers from malformed HTML. Compiler and raw-HTML
  import output never contains these constructs. Raw-HTML
  artifacts fail closed unless every element carries a manifest node id with the exact attribute
  set (`CHECK_RAW_HTML_DOM_UNGOVERNED`). The `<style>`, `<script>` and `<meta>` scans are linear
  with a block cap (`CHECK_SCAN_LIMIT_EXCEEDED`) instead of quadratic.

- A refused `viewspec prove` no longer writes into an output directory it does not own, so the
  `--force` it recommends can no longer delete that directory. It used to write `proof_report.json`,
  `PROOF.md` and `support_bundle.json` (for an AppBundle, `app_proof_report.json`, `APP_PROOF.md`
  and `app_support_bundle.json`) into the `--out` directory it had just refused, and those files
  are what `--force` takes as proof that a directory is ViewSpec's: the next `--force` removed the
  directory and everything in it. The CLI and the MCP `prove` tool both did this after
  `PROVE_OUTPUT_EXISTS`, an unknown target or kind, an internal error, or a mistyped AppBundle
  path. A proof now writes report files into its output directory only when it created that
  directory, or when the directory was already empty or held a ViewSpec output. Otherwise it writes
  nothing there, and an IntentBundle proof writes only a `--report-out` file outside it.
  `PROVE_OUTPUT_EXISTS` and `APP_PROOF_OUTPUT_EXISTS` offer `--force` only for a directory it would
  replace, and otherwise ask for a new `--out`. An AppBundle proof refused on an empty directory now
  writes its report there, as an IntentBundle proof does.

## [0.3.0b12] - 2026-10-14

### Fixed

- Studio creation and review offer an accessible, copyable agent handoff with the exact local
  project, preserved task or active session, and recovery instructions. The handoff contains no
  access tokens and includes a manual-copy fallback when clipboard access is unavailable.
- `studio-agent-task` validates the preserved first-creation task and reference, checks in to its
  exact active room, and returns the agent task. Browser refreshes cannot impersonate agent
  activity; after a minute without activity, Studio offers Resume agent with the same brief.
- Review stops displaying Agent working after a minute without delivery activity. Resuming
  returns the same outstanding batch without resetting feedback or approving a change.
- Browser coverage executes the actual copied creation and review commands, verifies inactivity
  and recovery, preserves the brief through a failed candidate, and checks mobile copy fallback.

## [0.3.0b11] - 2026-10-14

### Fixed

- The `react-app` starter uses readable incident-record typography and stacks fields at mobile
  widths in both Static and Live renderers. Wider layouts retain three columns, and both screens
  have bounded content width and source-declared responsive presentation.
- Generated implicit app titles use compact mobile sizing instead of a large title card. Titles
  with printable Unicode characters render with their exact source provenance; one-line controls
  and the existing byte limit remain enforced.
- A browser release regression checks actual word geometry, clipping, navigation labels, long
  German fixture values, and heading presence at 390, 768, and 1440 pixels independently of
  cross-target coherence.

## [0.3.0b10] - 2026-10-14

### Fixed

- Studio keyboard annotation now reaches visible semantic headings, data fields, and actions
  through roving focus. Up/Down and Home/End move, Enter/Space selects, and selection is announced.
  Hidden or disabled targets leave the annotation order; Preview restores original tab order and
  native controls.
- Closing a request panel returns focus to the selected element in its originating preview,
  including fields whose DOM identity also appears on an inactive screen. Both visible mobile
  comparison frames are keyboard reachable from the initial launch.

## [0.3.0b9] - 2026-10-14

### Fixed

- Studio renders the exact current and proposed interfaces side by side before approval,
  without changing canonical source. Both versions must render and pass a source-bound
  comparison handshake; failed previews and changed source or design block approval.
- The approval comparison shares viewport, navigation, and scroll, supports Live or Static
  rendering and fit or full-size inspection, and can show the initial state or active declared
  checkpoint. Rejection stays available when the proposed result cannot render.

## [0.3.0b8] - 2026-10-13

### Added

- Release checks install the exact homepage command into a clean environment outside the
  checkout, open the brief/reference creation room, complete a checked candidate handoff,
  and launch the advertised Static/React comparison with a cold dependency install and a
  Chromium render check. Website deployment requires the same flow to pass against PyPI.
- The first Studio-capable package release includes the local Preview → Comment → Approve
  workflow and the packaged creation/review daemons. Archive checks now require those modules
  and the locked React build resources in both wheel and source distributions.
- Private Studio review now has a concrete replay-safe API→review ingress. Its HMAC contract binds
  the protocol, direction, method, path, exact creation headers, archive hash, timestamp, and nonce;
  a durable bounded nonce store rejects replay across process restarts; production composition can
  close direct creation; reserved internal headers are stripped from external routes before adapter
  dispatch; and the authenticated response is bound back to the originating request nonce. A
  production-like integration test proves the full create → reviewer comment → owner approval
  journey without forwarding paid or internal credentials.
- An empty workspace can now enter Studio with one agent-facing command: `viewspec studio
  --brief-file ...`. The local creation room preserves the existing task-bound acceptance contract,
  truthfully shows waiting, checking, and bounded repair states, retries only after candidate bytes
  change, and replaces the same browser tab with the checked Preview → Comment → Approve product.
  It exposes no source, schema, filesystem path, or capability to the browser and retains a
  hash-bound transition receipt with proof and timing evidence.
- Studio now has a fail-closed, explicit private-review path. `studio --share` verifies a
  short-lived Ed25519-signed production-canary release before rendering Share; the first click
  prepares and discloses the exact package without upload, and only a second confirmation creates
  a link through the daemon-held credential. Returned ingress and revision identities must match
  before owner or reviewer fragment-capability links are shown.
- The production canary verifier can emit the exact unsigned, hash-bound Share release payload for
  the production API's separate receipt signer. Missing, incomplete, expired, tampered, or
  differently originated releases keep the browser control and local upload endpoints unavailable.
- Studio comparisons now include browser-observed **Target coherence**. Exact visible static/React
  semantic pairs are checked for text, geometry, typography, and color; one deterministic mismatch
  is explained in human language, and **Review this** carries its exact checked identity into the
  existing Comment → proposal → Approve loop. The UI and machine contract retain
  `visual_parity: not_proven`.
- Dedicated Chromium coverage injects a real geometry mismatch, proves exact source-bound review
  routing and recovery, and carries a second detected mismatch through an approved semantic source
  change and coherent static/React rebuild.
- AppBundle V4 can now declare bounded scalar `state_text` projections that update the same
  exactly-once semantic binding in Static and React. The shared reducer evaluator, baked initial
  text, stable DOM marker, replay `expect_text` assertion, generated browser proof, and Studio
  checkpoint summary make the visible outcome—not only internal state—part of the checked contract.
- The retained Field Dispatch Core and Deep fixtures now prove the review counter as visible text:
  one click reveals `Review count: 1`, while the two-event replay lands both targets on
  `Review count: 2`. The recurring Studio Chromium journey exercises both outcomes at mobile,
  tablet, and desktop widths.

### Changed

- The shipped React build, browser proof, and evaluation locks now use source-map-js 1.2.2,
  fixing CVE-2026-93749. The bounded dependency regression verifies that excessive indexed
  source-map offsets are rejected and ordinary indexed maps still resolve correctly.
- Production Share canary initialization now freezes an exact build manifest: role-specific API
  and review/worker images, common backend and SDK revisions, and the SDK wheel hash. Live app
  provenance must match that manifest, and altered manifests stop resume before execution. This
  replaces the incorrect identical-image requirement; production deployment and Share remain gated.
- Private Share readiness now requires the daemon-held API credential, matching the backend's
  active paid beta eligibility check. The public receipt-key fetch remains anonymous, credentials
  stay out of browser state and daemon metadata, and private HTTP transport refuses redirects and
  environment proxies while enforcing the response-size limit during streaming. Production Share
  still requires a separately authorized signed canary release.
- Shipped React builds, browser proof, and the active evaluation seed now share the same locked
  build dependencies, including PostCSS 8.5.26 and Nano ID 3.3.18 security fixes. CI audits all three
  locks, checks shared package integrity, exercises bounded dependency regressions, and independently
  rebuilds checked Studio packages with the shipped worker seed. Direct React/Vite/integration
  versions and archived evaluation evidence are unchanged; new generated artifact identities change.
- The optional `remote` extra now requires `cryptography>=50.0.1,<51`, removing the old
  upper bound that prevented installation of current security fixes. Signed usage, artifact,
  verification, and Studio Share receipts retain their existing Ed25519 wire format.
- Studio is now canvas-first. Its proof, state, conversation, request, and approval rail is inert
  and outside the layout by default, opens at the exact moment context is needed, and closes with an
  explicit control or Escape. At 1280×720, the Desktop product now fits at least 84% instead of
  roughly 60% without changing its checked 1440×1000 viewport.
- Studio now keeps exact target viewports inside an automatically fitted review canvas. Mobile
  comparisons remain side by side; Tablet and Desktop show one canonical Live surface with the
  exact paired Static target mounted and selectable inside Details. Horizontal overflow is absent,
  and both targets remain unchanged for interaction, replay, and Target Coherence.
- Static and React AppBundle targets now share one app-shell markup and sizing contract. React
  screen roots retain the declared route path, while button, badge, shell-kicker, and route-button
  primitives use explicit inherited typography and line-height so browser defaults cannot create
  responsive target drift.
- Agent asset schema version 15 teaches managed agents the additive State Text V0 contract and
  preserves the boundary that live resource rebinding remains React-only.

## [0.3.0b7] - 2026-08-13

### Added

- The structured patch surface is now the documented default agent edit path for existing
  IntentBundle and AppBundle source. Managed agent instructions, the agent system prompt, and the
  integration docs state a two-lane rule — `patch-targets` → `patch-preview` → `patch-apply` for a
  declared value, a whole-file rewrite for anything additive or structural — and explicitly prohibit
  line-based or text-diff editing of bundle JSON and identical failing-command retries.
- Agent UI eval protocol v2.3 installs the shipped managed instruction block into the ViewSpec arm
  workspaces with `viewspec init-agent`, so the evaluation measures the guidance ViewSpec actually
  ships instead of a copy maintained inside the runner. `code-first` still receives no ViewSpec
  guidance, and each session binds the block's identity under
  `environment.inputs.managed_agent_instructions`. v2.2 and v2.3 results are not directly
  comparable.
- New read-only `viewspec patch-targets` command, `list_intent_patch_targets` MCP tool, and
  `intent_patch_targets` / `intent_patch_targets_file` Python API. They return a source's exact
  `base_source_sha256` plus one ready-to-fill stub per legally patchable target, carrying the
  operation, its fixed fields with the exact current old value, its single replacement field, and
  allowed values where the vocabulary is closed, so an agent never computes a source hash or derives
  the operation vocabulary by hand. `--op`, `--screen`, and `--limit` bound large sources, and
  `counts` stays pre-truncation so a truncated response cannot read as full coverage.

- Freerange numeric scope v2 now binds every eligible mutation and selector operation occurrence
  to the independently emitted state contract, an ordered inventory digest, the exact generated
  helper set, and runtime call sites. Reports expose exact operation coverage in addition to 100%
  required-function analysis.
- Pretext native-DOM profile/runtime v2 now binds every eligible checked-manifest text surface to
  an independently observed DOM inventory at every declared route and viewport. Reports expose
  eligible-surface counts, digests, coverage-contract identity, and per-matrix inventories.
- The dedicated opt-in E2E suite now injects division-by-zero, asserted out-of-bounds, unsafe-font,
  unsupported-wrapping, and real-overflow defects and requires real Freerange/Bun and
  Pretext/Chromium rejection. The recurring CI guard requires all three E2E scenarios to execute.
- The agent UI evaluation runner now records controlled model/runtime provenance, Codex tool and
  skill activity, authored-source and semantic diffs, per-phase timings, criterion transitions,
  proof artifact identities, and browser runtime/screenshot/text-geometry telemetry.
- AppBundle screens can now compile one deterministic, hash-bound PresentationPlan for static and
  React, with bounded breakpoint variants, named areas, motif item layouts, surface/typography
  tokens, and native semantic-anchor proof at 390, 768, and 1440 pixels.
- Bound list resource views can declare one `repeat` field-presentation contract that generates
  stable per-record nodes and bindings with canonical resource/record/field provenance. Equal
  visible scalar values across different records are now proved by identity instead of rejected.
- State replay events can name a screen/action pair plus a bounded repeat count; replay failures
  now retain exact assertion, event, mutation, path, expected, actual, selector, and visibility
  context.

### Fixed

- Release builds pin Hatchling 1.31.0 so published archives retain broadly supported Core Metadata
  2.4 instead of silently changing metadata format with the ambient build backend.
- Generated V4 reducers now typecheck state-equality visibility rules with a correctly narrowed
  `VisibilityWhen` union.
- React proof reports externalize complete analyzer payloads to a bounded, hash-linked
  `app_analysis_evidence.json` so successful large Freerange/Pretext evidence cannot overflow the
  bounded operational report.
- Pretext failed runtime items now identify the exact screen, route, viewport, surface, IR binding,
  and reported status without exposing text content.
- Embedded AppBundle screen roots no longer emit nested `<main>` landmarks, and static/React
  compilation now rejects any semantic tag divergence for the same IR identity.

## [0.3.0b6] - 2026-07-22

### Added

- An opt-in `prove-app --target react-tailwind-app --freerange` phase for manifest-scoped generated
  numeric helpers, pinned exactly to `@chenglou/freerange` `0.0.1`, plus a read-only
  `doctor --freerange` Bun readiness probe.
- Machine evidence for applicable Freerange scopes, including complete required-function coverage,
  bounded findings and contracts, source/configuration/tool hashes, transcript hashes, runtime
  identity, timings, and stable failure codes. Apps with no numeric scope report
  `not_applicable`, not `passed`.
- An opt-in `prove-app --target react-tailwind-app --pretext` native-DOM text-layout proof, pinned
  exactly to `@chenglou/pretext` `0.0.8`, with an `Arial, sans-serif` support profile, loaded-font
  Chromium observations at 390×844, 768×1024, and 1440×1000, and width-independent preparation
  cache reuse. It composes with `--freerange` and does not itself require Bun.
- Bounded `text_layout` and `analyses.pretext` evidence for scope, environment, coverage, cache,
  observations, package identity, hashes, phases, timings, and stable failures. Apps with no
  eligible compiler-owned text surfaces report `not_applicable`, not `passed`.
- A committed, environment-gated real-browser E2E suite for standalone Pretext and composed
  Freerange + Pretext proofs, including fresh package installation, exact engine identities,
  Chromium coverage/cache checks, phase integrity, and durable proof artifacts.
- A dedicated Pretext E2E workflow for relevant changes, weekly recurrence, and manual dispatch,
  with pinned Python, Node/npm, Bun, and Playwright versions, all-skipped-run rejection, and 30-day
  JUnit, toolchain, log, and proof retention.

### Changed

- Exact React AppBundle verification now runs strict TypeScript checking before optional Freerange
  analysis and before Vite build and Chromium runtime verification.
- When Pretext is requested, exact React AppBundle verification observes unchanged native DOM in
  Chromium, validates its text-layout report after the browser phase, and rechecks package and
  artifact integrity. With both options, Freerange remains between TypeScript and Vite build.

### Security

- Freerange verification fails closed on runtime, package, version, integrity, protocol, coverage,
  contract, finding, limit, timeout, and proof-input mutation failures. Bun must be installed explicitly;
  `--install` permits only the proof's pinned `npm ci --ignore-scripts` dependency step and does not
  install Bun.
- Pretext verification validates the exact lock URL, npm integrity, installed package tree,
  manifest-derived scope, protocol, full cross-viewport coverage, cache invariants, line counts,
  overflow, and immutable inputs. Unsupported or contradictory evidence fails with
  `APP_PRETEXT_*`; it is not cross-browser, Retina, canvas-rendering, or pixel-perfect proof.

## [0.3.0b5] - 2026-07-21

### Added

- ViewSpec Review V0, a local-first loopback browser review workflow for IntentBundle and
  AppBundle sources with manifest-backed semantic annotations, exact revision identity,
  acknowledgement-based agent batches, semantic diffs, and last-good-artifact reloads.
- IntentPatch V1 as the additive `local_v1` contract for bounded semantic transactions: strict
  source-bound operations, deterministic previews, candidate compile/check proof, exact approval
  tokens, inverse patches, crash-consistent atomic apply, and durable receipts.
- A historical bug-prevention ledger with executable invariants, property and browser guards, and
  a distribution auditor that rejects version drift, unsafe archive paths, repository bloat, and
  oversized release artifacts.
- Durable Converge Sessions V1 for Review- and verifier-driven semantic repair, with source-bound
  legal-operation tasks, three-attempt/ten-minute limits, cycle detection, checksum-protected local
  state, and strict set-wise progress certificates backed by property tests.
- A human approval panel in ViewSpec Review that shows semantic before/after and progress proof,
  withholds both write capabilities from browser and agent status, and applies or rejects only the
  exact current preview after the existing origin, cookie, frame nonce, and handshake checks.
- Agent-safe Converge MCP adapters, expert CLI commands, public Python types, the published
  `converge-task.schema.json` contract and example, and agent asset schema version 13.
- Crash-consistent Converge recovery from durable IntentPatch receipts, resumable post-apply
  verification, immutable terminal-session archives, complete nine-operation task generation,
  exact verifier-context binding, bounded CLI readers, and custom-state Review integration.
- A fixed ten-case core-workflow corpus spanning AppBundle queue/detail screens, collection and
  outcome states, dense operational and dashboard surfaces, forms, landing pages, multi-step
  workflows, and settings.
- Same-revision product-quality evidence for all ten cases: canonical mobile, tablet, and desktop
  screenshots plus DOM, accessibility, and log artifacts, with a scored rubric and eight explicit
  refinement gates.
- A receipt-backed semantic-correction proof for every corpus case, plus journey, determinism,
  negative-corpus, and correction regression tests.

### Changed

- CI now treats lint, byte compilation, static public-site contracts, browser demo regressions,
  historical prevention guards, and bounded wheel/sdist inspection as mandatory release gates.
- Semantic root titles now project into traceable page headers when a brief does not author an
  explicit header; starter queue, dashboard, collection-state, and verifier-capture behavior were
  refined for clearer hierarchy, actions, state meaning, and initial-value evidence.
- The beginner workflow now leads with `viewspec prove`, gives failures a bounded next action, and
  documents the validate, compile, check, verify, and semantic-correction loop against the public
  ten-case corpus.
- No covered `local_v1` surface was removed or deprecated; the release is additive within the
  pre-1.0 compatibility policy.

### Security

- Review is loopback-only and binds browser events, batches, revision updates, cookies, frame
  nonces, and handshakes to the exact session and checked artifact; stale or cross-origin authority
  fails closed.
- IntentPatch treats Review and verifier output as proposal evidence only. Source writes require
  the exact approval token for the re-proved base, candidate, semantic diff, compile/check result,
  optional verification result, and inverse patch under an interprocess transaction lock.
- Convergence approval uses a private random 256-bit outer capability; stale authority, changed
  source bytes, out-of-task targets, evidence substitution, corrupt state, and post-apply verifier
  drift all fail closed without silently rebasing or continuing.
- Existing shared state directories are rejected without permission mutation, and already-applied
  candidates can be reconciled only from exact source hashes plus matching durable receipts.

## [0.3.0b4] - 2026-07-12

### Added

- `viewspec verify` for canonical mobile, tablet, and desktop browser conformance with
  integrity-addressed screenshots, DOM snapshots, accessibility evidence, stable `VERIFY_*`
  diagnostics, deterministic result identities, and status-specific exit codes.
- Deterministic `VerificationRepairPlan` output with canonical source-node paths, grouped
  cross-viewport repair directives, recurrence fingerprints, and exact retry lineage.
- Typed hosted `/v1/verifications` client contracts with idempotent job identities, bounded
  evidence decoding, complete artifact-set checks, and independently verified Ed25519 receipts.
- `compile_until_conformant_remote(...)`, a bounded paid workflow that combines hosted
  compile-and-verify attempts with a caller-owned semantic repair agent, plan stability,
  no-progress detection, and auditable convergence runs.
- A five-case executable public conformance corpus covering AppBundle queue/detail screens,
  data-dense and landing intents, and editable form action payloads in real Chromium.
- A canonical, dependency-free IntentBundle envelope boundary shared byte-for-byte with the
  hosted compiler, with stable error codes and JSON paths plus property-based cross-process
  parity tests.
- Typed hosted artifact compiler identity, including the deterministic compiler build id,
  source revision, contract profile, API and SDK versions, and IntentBundle contract digest.
- `compile_app_remote(...)` and `AppBundleBuildResponse` for paid, verified hosted builds of
  complete React/Tailwind AppBundle projects. The client validates nested paths, every file hash,
  the complete outer manifest, deterministic build identity, and the Ed25519 build receipt before
  returning or materializing source.
- `verify_signed_receipt(...)` as the receipt-type-neutral verifier; `verify_usage_receipt(...)`
  remains a backward-compatible alias.
- Customer-side Ed25519 verification for hosted usage receipts through
  `ReceiptPublicKey` and `verify_usage_receipt(...)`.
- Property-based remote error tests that preserve hosted error codes, JSON paths, HTTP status,
  request ids, and retry metadata on `CompilerAPIError`.

### Changed

- React/Tailwind verification accepts CSS display blockification for `inline-flex` controls and
  verifies both editable and manifest-backed static action payload bindings.
- Browser process failures retain the stable Playwright assertion line instead of replacing it
  with Node startup warnings, and blank runtime failures normalize to valid retry diagnostics.
- Hosted browser workers can use one prebuilt read-only Node dependency bundle, eliminating
  per-attempt package network access while preserving explicit local `--install` behavior.
- Hosted and local parsing now agree with JSON Schema integer semantics for
  `schema_version: 1.0`, and release checks reject any source drift in the shared boundary.
- Hosted compile metadata, health, and paid artifacts identify the exact immutable compiler
  revision that produced them.
- `demos/openapi.json` is generated from the running hosted API's typed route models and exposes
  only the public contract; admin, webhook, legacy, health, and readiness routes are excluded.
- The `remote` extra now includes `cryptography` for Ed25519 receipt verification, and the
  development extra includes Hypothesis for contract properties.
- Hosted artifact verification now ties provenance filename, role, hash, entry count, and
  diagnostics metadata back to the already verified artifact files.

### Security

- Repair attempts are bound to a verified parent, exact next attempt, stable plan, and
  owner-scoped hosted lineage before worker admission or quota use.
- Hosted verification rejects evidence path traversal, undeclared or duplicate files, forged
  hashes, oversized artifact sets, result/artifact divergence, and receipt/result drift.
- Hosted usage receipts are independently verifiable without sharing service signing material.
- Hosted artifact clients reject provenance or diagnostics metadata that diverges from the
  integrity-addressed files.

## [0.3.0b3] - 2026-07-11

### Added

- `compile_artifact_remote(...)` and typed hosted artifact response models for paid
  HTML/Tailwind, React TSX, SwiftUI, and Flutter delivery. The client fails closed on unsafe
  filenames, content or artifact-set hash mismatches, input drift, and forged build identity.
- A no-store checkout success page that exchanges Stripe's one-time Checkout session for an API
  key, removes the session id from browser history, and never writes the key to browser storage.
- Static OpenAPI discovery for plans, paid artifacts, signed usage receipts, checkout claim, and
  API-key rotation and revocation.
- Cross-repository commercial contract checks covering price, quota, custom motifs, checkout URL,
  artifact targets, signed receipts, and the exact production-canary starter.

### Changed

- Hosted product copy now matches the enforced paid contract: Pro is $149/month for 10,000 hosted
  compile calls/day, up to five custom motifs per compile, four integrity-checked artifact targets,
  signed usage receipts, and email support.
- Hosted integration documentation now distinguishes the free local compiler, portable AST
  compile response, and paid artifact-delivery response.

### Security

- Hosted artifact clients verify every file and the aggregate deterministic build identity before
  returning generated source to an agent workflow.
- Checkout key delivery is one-time and deliberately avoids local or session storage.

## [0.3.0b2] - 2026-07-11

### Added

- IntentBundle documents may declare an optional root `schema_version` (integer `1`). A document
  without the field is schema version 1; any other value fails closed with
  `UNSUPPORTED_SCHEMA_VERSION`. Starters, `viewspec init-intent`, and the exported agent example
  are now self-describing, and `viewspec.starter_intent_payload()` is the canonical starter
  payload helper.
- `viewspec.ERROR_CODES`: the closed, enumerable registry of every stable machine-readable code
  the local tool surface emits, enforced two-way by the test suite.
- PEP 561 `py.typed` marker ships in the wheel, so type checkers consume the SDK's inline
  annotations.
- `SECURITY.md` (private vulnerability reporting, the no-network posture, and the
  `--allow-outside-cwd` boundary) and `docs/compatibility.md` (the `local_v1` stability policy).
- AppBundle `schema_version: 4`: bounded `visibility_v0` conditional show/hide rules with baked
  initial visibility, `expect_visibility` replay proof, an `evaluateViewSpecVisibility` reducer
  export, and a bounded Static Shell V0 runtime that toggles visibility on declared action
  clicks.
- Runnable AppBundle React app generation: `viewspec init-app --template react-app`,
  `compile-app --target react-tailwind-app`, and `prove-app --target react-tailwind-app --install`
  now produce and verify a bounded Vite/React/Tailwind app with browser-history routes,
  host-provided resources, state mutations/selectors, visibility, and exact-artifact host proof.
- Fail-closed accessibility proofs across emitters: scoped WCAG AA contrast enumeration and
  accessible-name presence (including structural label-input association).

### Changed

- Agent asset schema version is now `11` (latest exported assets reflect the IntentBundle
  `schema_version` refresh and the runnable React app target prompt/public-surface updates).
- Documentation corrections: the Node.js requirement applies to AppBundle V3/V4 reducer
  conformance (previously stated as V3-only), and stale beta labeling was removed from the raw
  HTML import docs.
- Demo and public-site copy now aligns pricing, provenance language, and the Pro checkout link
  with `demos/public-facts.json`.

## [0.3.0b1] - 2026-07-11

- Rolled in commit `42d4c8e` ("Roll changelog for 0.3.0b1 beta"); the version string itself was set in `d8d0d3b` on 2026-05-10, its entries were carried forward unchanged into `0.3.0b2`, and the release was never tagged.

## [0.2.0] - 2026-05-03

Pre-changelog release line, dated from the version bump in commit `ac0c2a3`; it was never tagged.
The public surfaces as of this release are described in the README, `docs/`, and
`demos/public-facts.json` at that commit.

Versions `0.3.0b8`, `0.3.0b6`, `0.3.0b4`, `0.3.0b2`, `0.3.0b1`, and `0.2.0` were not tagged on
the remote, so they have no compare links below; the `0.3.0b9` and `0.3.0b7` links therefore each
span two betas.

[Unreleased]: https://github.com/nxrobins/viewspec/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/nxrobins/viewspec/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nxrobins/viewspec/compare/v0.3.0b12...v0.4.0
[0.3.0b12]: https://github.com/nxrobins/viewspec/compare/v0.3.0b11...v0.3.0b12
[0.3.0b11]: https://github.com/nxrobins/viewspec/compare/v0.3.0b10...v0.3.0b11
[0.3.0b10]: https://github.com/nxrobins/viewspec/compare/v0.3.0b9...v0.3.0b10
[0.3.0b9]: https://github.com/nxrobins/viewspec/compare/v0.3.0b7...v0.3.0b9
[0.3.0b7]: https://github.com/nxrobins/viewspec/compare/v0.3.0b5...v0.3.0b7
[0.3.0b5]: https://github.com/nxrobins/viewspec/compare/v0.3.0b3...v0.3.0b5
[0.3.0b3]: https://github.com/nxrobins/viewspec/releases/tag/v0.3.0b3
