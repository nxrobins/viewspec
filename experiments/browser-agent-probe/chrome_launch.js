// How the bridge starts Chrome. It lives apart from bridge.js so that a test can hold it against
// what Playwright itself passes to the browser.
//
// The bridge runs Chrome (new headless), not the headless shell that Playwright uses by default.
// Speculation rules (a <script type="speculationrules">, in the HTML or added by a script, or a
// Speculation-Rules header) make Chromium's prefetch service fetch the URLs they list, and it never
// hands those requests to the bridge's request handler or to DevTools interception. No switch turns
// it off, and a CSP that allows inline scripts allows inline rules. Chrome's "Preload pages" setting
// does: with it off, Chromium refuses every speculative prefetch before contact, in every context
// of the browser. The headless shell has no such setting.
//
// Chrome, unlike the shell, also has services that make requests nobody asked for. Every one that a
// net log showed (Chrome for Testing 148, a fresh profile, 45 seconds) is turned off below, and
// tests/test_browser_bridge_network_e2e.py checks with a net log that none of them is made.

const fs = require("fs");
const path = require("path");

// Playwright's own --disable-features list, copied from Playwright 1.60.0 (chromiumSwitches.ts).
// Chromium keeps only the last --disable-features it is given, so the bridge's own entries would
// turn these back on. Instead the bridge drops Playwright's copy (ignoreDefaultArgs) and passes this
// list with its entries added. The copy holds for one Playwright version, so the bridge refuses to
// start with any other; a test compares it with what Playwright passes.
const PLAYWRIGHT_VERSION = "1.60.0";
const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "BoundaryEventDispatchTracksNodeRemoval",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "Translate",
  "AutoDeElevate",
  "RenderDocument",
  "OptimizationHints",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
];

// The AI-mode eligibility check (www.google.com/async/folae); autofill crowdsourcing, which asks
// content-autofill.googleapis.com about every page with a form; preconnects to the search engine.
const BRIDGE_DISABLED_FEATURES = [
  "AimEligibilityService",
  "AimEnabled",
  "AimServerEligibilityEnabled",
  "AimServerRequestOnStartupEnabled",
  "AutofillServerCommunication",
  "PreconnectToSearch",
];

// Google sign-in (accounts.google.com/ListAccounts) and push messaging check-in
// (android.clients.google.com/checkin) have no off switch. Their addresses are moved to port 9,
// which Chromium refuses to contact (ERR_UNSAFE_PORT), so they fail inside the browser and never
// reach the gate.
const NOWHERE = "http://127.0.0.1:9";
const NOWHERE_SWITCHES = [
  `--gaia-url=${NOWHERE}/`,
  `--google-apis-url=${NOWHERE}/`,
  `--lso-url=${NOWHERE}/`,
  `--oauth-account-manager-url=${NOWHERE}/`,
  `--gcm-checkin-url=${NOWHERE}/checkin`,
  `--gcm-registration-url=${NOWHERE}/register`,
  `--gcm-mcs-endpoint=${NOWHERE}`,
];

// The profile: "Preload pages" off (2: no preloading).
const PREFERENCES = { net: { network_prediction_options: 2 } };
// The browser: no network time queries (clients2.google.com/time), no secure-DNS probes of the
// system resolver's DNS-over-HTTPS server. The gate resolves every name the browser connects to.
const LOCAL_STATE = {
  network_time: { network_time_queries_enabled: false },
  dns_over_https: { mode: "off" },
};

// Writes the settings into a new, empty user data folder.
function seedProfile(dir) {
  fs.mkdirSync(path.join(dir, "Default"));
  fs.writeFileSync(path.join(dir, "Default", "Preferences"), JSON.stringify(PREFERENCES));
  fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify(LOCAL_STATE));
}

// The options for chromium.launchPersistentContext: the caller's, with Chrome and its settings.
function chromeOptions(options, playwrightVersion) {
  if (playwrightVersion !== PLAYWRIGHT_VERSION) {
    throw new Error(
      `boundary: the bridge's Chrome settings were taken from Playwright ${PLAYWRIGHT_VERSION}, and this is ` +
        `Playwright ${playwrightVersion}. Install ${PLAYWRIGHT_VERSION} (npm ci), or update chrome_launch.js.`,
    );
  }
  return {
    ...options,
    channel: "chromium",
    ignoreDefaultArgs: [`--disable-features=${PLAYWRIGHT_DISABLED_FEATURES.join(",")}`],
    args: [
      ...(options.args || []),
      `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, ...BRIDGE_DISABLED_FEATURES].join(",")}`,
      ...NOWHERE_SWITCHES,
    ],
  };
}

// The options for the Rust driver's chromium.launch: the same Chrome, switches and settings. Its host
// owns the profile and writes PREFERENCES and LOCAL_STATE into it. Chromium keeps only the last
// --disable-features, so the whole list goes after the host's own.
function rustChromeOptions(options) {
  return {
    ...options,
    args: [
      ...(options.args || []),
      `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, ...BRIDGE_DISABLED_FEATURES].join(",")}`,
      ...NOWHERE_SWITCHES,
    ],
    preferences: PREFERENCES,
    localState: LOCAL_STATE,
  };
}

module.exports = {
  BRIDGE_DISABLED_FEATURES,
  NOWHERE,
  PLAYWRIGHT_DISABLED_FEATURES,
  PLAYWRIGHT_VERSION,
  chromeOptions,
  rustChromeOptions,
  seedProfile,
};
