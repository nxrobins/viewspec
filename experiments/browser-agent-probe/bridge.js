// A Playwright browser session driven over stdio, one JSON object per line.
//
//   request:  {"id": 1, "cmd": "open", "url": "https://example.com", "policy": <Boundary.browser_config()>}
//   response: {"id": 1, "ok": true, "result": {...}}  or  {"id": 1, "ok": false, "error": "..."}
//
// Commands:
//   open      {url, download_dir, policy}    load a page; returns its status and server HTML. A
//                                          policy is required (see boundary.py). Every
//                                          connection of the browser passes the gate
//   snapshot  {collect_secrets}            the composed-tree snapshot (see lift_inpage.js), with what
//                                          the page wrote into its message regions and how busy it is
//   aria      {}                           Playwright's ARIA snapshot of the body
//   reload    {}                           reload the page
//   targets   {requests: [{key, ref}]}     capture identities and blocked state in one page call;
//                                          no selector candidates or per-control Playwright work
//   locate    {requests: [{key, ref, role, name}]}
//                                          for each ref: a verified locator, its identity (tag, name,
//                                          and the items around it), and what blocks it, if anything
//   act       {op, ref, locator, end_ref, end_locator, value, values, files}
//                                          run one planned step (see below)
//   writes    {}                           the writes, navigations, and other requests that were
//                                          stopped, the dialogs the page raised, and the tabs it opened
//   private   {addresses}                  which of these addresses the gate takes for private
//   document  {}                           the id of the current document (see lift_inpage.js)
//   wait_change {timeout_ms}               wait until the DOM changes, a field holds something else,
//                                          or the page navigates
//   confirm   {items: [{key, ref, locator}]}
//                                          ask Playwright whether each locator finds exactly the
//                                          element its ref names (the probe checks page-checked ones)
//   close     {}
//
// The fixed session policy classifies each request's destination, method and channel. Refused
// writes are recorded and fail unless the operator explicitly enables simulation. Every redirect
// target is checked before contact. Frames stay on the current top document's exact origin;
// worker execution and new-tab requests are refused because their response coverage is incomplete.
//
// With download_dir, a "download" step saves the file a click downloads in that folder, under a
// safe name the page cannot turn into a path, and never over another file. Without it, nothing is
// saved. A download that any other step starts is not saved either; the step reports its name.
//
// A step also reports what the page did in answer that no reading of the page shows: the dialogs it
// raised (alert, confirm, prompt), which are dismissed as Playwright dismisses them by default; the
// tabs it opened, which are closed and not followed; and how much it reacted (DOM mutations, and
// requests started and still in flight).

const crypto = require("crypto");
const dns = require("dns").promises;
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { RequestActivity } = require("./readiness");
const { execSync } = require("child_process");

// MCP hosts often start servers with a small environment (no NODE_PATH), so look for Playwright
// next to this file, then on NODE_PATH, then in npm's global folder.
// The version goes with it: the Chrome settings hold for one version (see chrome_launch.js).
function loadPlaywright() {
  try {
    return { ...require("playwright"), version: require("playwright/package.json").version };
  } catch (error) {
    // Not installed locally or on NODE_PATH.
  }
  try {
    const root = execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { ...require(path.join(root, "playwright")), version: require(path.join(root, "playwright", "package.json")).version };
  } catch (error) {
    process.stderr.write(
      "Playwright for Node was not found. Run `npm install playwright` in " +
        `${__dirname}, or set NODE_PATH to the folder that holds it.\n`,
    );
    process.exit(2);
  }
}

const backend = process.env.VIEWSPEC_BROWSER_BACKEND || "playwright";
if (!["playwright", "rust"].includes(backend)) throw new Error("Unknown browser backend");
const { chromium, version: playwrightVersion } = backend === "rust" ? require("./rust_browser") : loadPlaywright();
const { chromeOptions, rustChromeOptions, seedProfile } = require("./chrome_launch");

const LIBRARY = ["editor_inpage.js", "lift_inpage.js"].map(file => fs.readFileSync(path.join(__dirname, file), "utf8")).join("\n");
const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type=hidden])",
  "select",
  "textarea",
  "summary",
  "[role=button]",
  "[role=link]",
  "[role=tab]",
  "[role=menuitem]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=switch]",
  "[role=textbox]",
  "[role=combobox]",
  "[contenteditable='']",
  "[contenteditable=true]",
  "[onclick]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");
const ACTION_TIMEOUT = 5000;
const DOWNLOAD_START_TIMEOUT = 4000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

let browser = null;
let page = null;
let policyInstalled = false;
let writes = [];
let passedWrites = [];
let sessionPolicy;
let navigations = [];
let mainNavigations = 0;
let feedbackNavigations = 0;
let downloadDir = null;
let expectingDownload = false;
let strayDownloads = [];
let navigationRequests = 0;
// What the page did that a reading of it does not show. Each dialog and each opened tab has a
// sequence number, and so has each request, so a step can report the ones that came after it began.
let dialogs = [];
let popups = [];
let eventSeq = 0;
let activity = new RequestActivity();
let formBackgroundStreams = null;
let formRun = null;
// Whether the mandatory request handler has been installed, and how many requests for
// a page of their own the tabs that the page opened have made so far.
let routing = false;
let tabRequests = 0;
const TAB_REQUEST_TIMEOUT = 2000;

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (error) {
    return "null";
  }
}

// ---- The boundary -------------------------------------------------------------------------------
// A session started with a policy (see boundary.py) runs inside three limits. This file keeps two:
//
//   the gate      a proxy on this computer that every connection of the browser passes. It decides
//                 where the browser may go: in a sealed session only the listed origins and hosts,
//                 in an open one any public address, and never an address on this computer or a
//                 private network that is not listed. A check on requests alone cannot do this:
//                 Playwright does not hand its request handler a redirect or a WebSocket, so a
//                 redirect to another origin, and a socket to anywhere, went out unseen.
//   the handler   the request handler, which sees the method and the address of each request it
//                 is handed: it stops a write that no rule allows and an address a rule denies.
//
// The policy is fixed when the browser starts. Nothing the agent sends can change it.
let limits = null; // {sealed, origins, endpoints, writes: {all, rules}, deny, storage_state}
let gate = null; // The proxy: {server, port}.
let refusals = []; // What the gate or the handler stopped that is not a write or a page: {seq, url, reason}.
const MAX_REFUSALS = 200;

// Addresses that are this computer or a private network. A page on the public web has no business
// with them, and a request to one can read a router, a database, or a cloud's metadata service.
// boundary.py judges the address written in a link the same way; a test holds the two together.
const PRIVATE = new net.BlockList();
for (const [subnet, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) {
  PRIVATE.addSubnet(subnet, bits, "ipv4");
  // The same range written as an IPv6 address that stands for an IPv4 one (::ffff:127.0.0.1). The
  // rule is this narrow on purpose: Node reads every IPv4 address as such an IPv6 address, so one
  // rule for all of ::ffff:0:0/96 would call the whole IPv4 internet private.
  PRIVATE.addSubnet(`::ffff:${subnet}`, 96 + bits, "ipv6");
}
for (const [subnet, bits] of [["::", 127], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) {
  PRIVATE.addSubnet(subnet, bits, "ipv6");
}
const isPrivate = (address) => PRIVATE.check(address, net.isIPv6(address) ? "ipv6" : "ipv4");

// The same matching as boundary.py: "*" is any run of characters, and nothing else is special.
function globMatches(pattern, text) {
  const body = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${body}$`).test(text);
}

function refuse(url, reason) {
  refusals.push({ seq: ++eventSeq, url, reason });
  if (refusals.length > MAX_REFUSALS) refusals.shift();
}

// Whether the browser may connect to host:port, and the addresses to connect to, IPv4 first. The
// name is looked up here and the connection made to one of those very addresses, so a name cannot
// answer with a public address for the check and a private one for the connection.
async function vet(host, port) {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const name = net.isIPv6(bare) ? `[${bare}]` : bare;
  const listed = limits.endpoints.includes(`${name}:${port}`) || limits.endpoints.includes(`${name}:*`);
  if (limits.sealed && !listed) throw new Error("it is not a listed origin or host");
  const family = net.isIP(bare);
  const found = family ? [{ address: bare, family }] : await dns.lookup(bare, { all: true });
  if (!found.length) throw new Error("the name has no address");
  if (!listed && found.some((item) => isPrivate(item.address))) {
    throw new Error("it is on this computer or a private network");
  }
  return found.sort((a, b) => a.family - b.family).map((item) => item.address);
}

// A connection to the first of the addresses that answers. A name often has an IPv6 address that
// this computer cannot reach, and an IPv4 one that it can.
const DIAL_TIMEOUT = 8000;
function dial(addresses, port) {
  return new Promise((resolve, reject) => {
    const attempt = (index) => {
      if (index >= addresses.length) return reject(new Error("no address answered"));
      const socket = net.connect({ host: addresses[index], port, timeout: DIAL_TIMEOUT });
      const next = () => {
        socket.destroy();
        attempt(index + 1);
      };
      socket.once("error", next);
      socket.once("timeout", next);
      socket.once("connect", () => {
        socket.removeListener("error", next);
        socket.removeListener("timeout", next);
        socket.setTimeout(0);
        resolve(socket);
      });
    };
    attempt(0);
  });
}

async function startGate() {
  const server = http.createServer(async (request, response) => {
    // A plain http request, with the whole address in its first line.
    let target;
    let address;
    try {
      target = new URL(request.url);
      [address] = await vet(target.hostname, target.port || "80");
    } catch (error) {
      refuse(request.url, String(error.message || error));
      response.writeHead(403, { "Content-Type": "text/html", Connection: "close" });
      return response.end(stubHtml("Request blocked", `${request.method} ${request.url}`));
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"];
    const out = http.request(
      { host: address, port: target.port || 80, method: request.method, path: target.pathname + target.search, headers, setHost: false },
      (answer) => {
        response.writeHead(answer.statusCode, answer.statusMessage, answer.headers);
        answer.pipe(response);
      },
    );
    out.on("error", () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
    request.pipe(out);
  });
  // A tunnel: every https request, and every WebSocket.
  server.on("connect", async (request, socket, head) => {
    // Node removed its own error listener from this socket before emitting "connect". Until this
    // handler adds one, a client reset (ECONNRESET) is an unhandled error that stops the bridge.
    // So the listener comes first, and serves every stage: while the name is vetted, after a
    // refusal, during the dial and inside the tunnel. A reset leaves the far side nothing to carry.
    let out;
    socket.on("error", () => out?.destroy());
    const match = /^(.+):(\d+)$/.exec(request.url);
    let addresses;
    try {
      if (!match) throw new Error("it is not a host and a port");
      addresses = await vet(match[1], match[2]);
    } catch (error) {
      refuse(request.url, String(error.message || error));
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    try {
      out = await dial(addresses, Number(match[2]));
    } catch (error) {
      return socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    }
    // The browser left while the gate dialled: its "close" has passed, so drop the new connection now.
    if (socket.destroyed) return out.destroy();
    out.on("error", () => socket.destroy());
    socket.on("close", () => out.destroy());
    out.on("close", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    out.write(head);
    out.pipe(socket);
    socket.pipe(out);
  });
  server.on("clientError", (error, socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

function writeAllowed(method, url) {
  if (!limits) return false;
  const origin = originOf(url.replace(/^ws(s?):/i, "http$1:"));
  if (!limits.origins.includes(origin)) return false;
  return limits.writes.all || limits.writes.rules.some((rule) => (rule.method === "*" || rule.method === method) && globMatches(rule.pattern, url));
}

function requestPolicy(method, address, { document = false, frameOrigin = null, socket = false, eventSource = false, methodOverride = false } = {}) {
  if (!limits) throw new Error("boundary: no session policy is installed");
  // Classification is independent of permission: a POST remains a write when its destination
  // is denied. Every refusal must retain that fact for the authoritative action journal.
  const reads = limits.reads || { policy: "permissive", rules: [], mutations: [] };
  const raw = typeof address === "string" ? address : "";
  const rawQuery = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1).split("#")[0] : "";
  let write = socket || eventSource || methodOverride || !SAFE_METHODS.has(method);
  write ||= [...new URLSearchParams(rawQuery).keys()].some((key) => key.toLowerCase() === "_method")
    || reads.mutations.some((pattern) => globMatches(pattern, raw))
    || limits.writes.rules.some((rule) => rule.method === method && globMatches(rule.pattern, raw));
  let target;
  try {
    target = new URL(address);
  } catch {
    return { reason: "the address is invalid or carries credentials", write };
  }
  target.hash = ""; // Fragments select client state and never reach an HTTP endpoint.
  const url = target.href;
  write ||= [...target.searchParams.keys()].some((key) => key.toLowerCase() === "_method")
    || reads.mutations.some((pattern) => globMatches(pattern, url))
    || limits.writes.rules.some((rule) => rule.method === method && globMatches(rule.pattern, url));
  if (/[\u0000-\u0020\u007f\\]/.test(address) || /^[a-z]+:\/\/[^/]*@/i.test(address) || target.username || target.password) {
    return { reason: "the address is invalid or carries credentials", write };
  }
  const schemes = socket ? ["ws:", "wss:"] : ["http:", "https:"];
  if (!schemes.includes(target.protocol)) return { reason: "only web addresses are allowed on this channel", write };
  if (limits.deny.some((pattern) => globMatches(pattern, url))) return { reason: "a rule denies this address", write };
  const origin = socket ? originOf(url.replace(/^ws(s?):/i, "http$1:")) : target.origin;
  if (document && frameOrigin !== null && origin !== frameOrigin) {
    return { reason: "frame origin must match the top document", write };
  }
  const onOrigin = limits.origins.includes(origin);
  const endpoint = `${target.hostname}:${target.port || (["https:", "wss:"].includes(target.protocol) ? "443" : "80")}`;
  const extraHost = (limits.hosts || []).includes(target.hostname) || (limits.hosts || []).includes(endpoint);
  if (limits.sealed && !onOrigin && (document || socket || !extraHost)) {
    return { reason: document ? "document origin not allowed" : "it is not a listed origin or host", write };
  }
  const permission = eventSource ? "EVENTSOURCE" : method;
  const explicitWrite = writeAllowed(permission, url);
  if (write) {
    return { reason: explicitWrite ? null : "write permission required", write: true };
  }
  if (reads.policy === "explicit" && !reads.rules.some((pattern) => globMatches(pattern, url))) {
    return { reason: "this read has not been classified by the operator", write: false };
  }
  return { reason: null, write: false };
}

// Playwright routes only the first request of a redirect chain. Chromium's response pause runs
// before following each Location, including HTTPS, so policy is checked before the next contact.
// Popup requests are refused by the context route, and by the tab guard where Playwright routes
// none (see installTabGuard): their first response has no installed guard.
// Workers are disabled by an enforced document CSP because their sockets lack a complete hook.
async function installResponsePolicy(target) {
  const cdp = await target.context().newCDPSession(target);
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const mainFrameId = frameTree.frame.id;
  cdp.on("Audits.issueAdded", ({ issue }) => {
    const detail = issue.details.contentSecurityPolicyIssueDetails;
    if (!detail || detail.isReportOnly || !detail.violatedDirective.startsWith("frame-src")) return;
    const address = detail.blockedURL || "frame";
    refuse(/^(data|blob):/i.test(address) ? address.slice(0, address.indexOf(":") + 1) : address,
      "document security policy blocked a frame");
  });
  await cdp.send("Audits.enable");
  cdp.on("Fetch.requestPaused", async (event) => {
    try {
      const isDocument = event.resourceType === "Document";
      const headers = event.responseHeaders || [];
      const location = headers.find((header) => header.name.toLowerCase() === "location");
      if ([301, 302, 303, 307, 308].includes(event.responseStatusCode) && location) {
        let address;
        let reason;
        let verdict;
        let method = event.request.method;
        if ((event.responseStatusCode === 303 && method !== "HEAD") || ([301, 302].includes(event.responseStatusCode) && method === "POST")) method = "GET";
        try {
          if (/[\u0000-\u0020\u007f\\]/.test(location.value)) throw new Error("ambiguous redirect");
          address = new URL(location.value, event.request.url).href;
          verdict = requestPolicy(method, address, {
            document: isDocument,
            frameOrigin: isDocument && event.frameId !== mainFrameId ? originOf(target.url()) : null,
            eventSource: event.resourceType === "EventSource",
            methodOverride: Object.keys(event.request.headers).some((name) => ["x-http-method-override", "x-method-override", "x-http-method"].includes(name.toLowerCase())),
          });
          reason = verdict.reason;
          // route.continue header overrides propagate through redirects in Playwright. Never
          // forward operator credentials to a different origin, even another listed one.
          if (!reason && Object.keys(limits.headers || {}).length && originOf(address) !== originOf(event.request.url)) {
            reason = "credential headers may not follow a cross-origin redirect";
          }
        } catch {
          reason = "the redirect address is invalid";
          address = event.request.url;
        }
        if (reason) {
          if (verdict?.write || !SAFE_METHODS.has(method)) {
            writes.push({ method, url: address, state: "blocked", resource_type: event.resourceType.toLowerCase(), redirect: true });
          }
          if (isDocument) navigations.push({ url: address, reason });
          else refuse(address, reason);
          if (isDocument) {
            await cdp.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 204, body: "" });
          } else {
            await cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
          }
          return;
        }
        if (verdict.write) passedWrites.push({ method, url: address, state: "passed", redirect: true });
      }
      const redirect = [301, 302, 303, 307, 308].includes(event.responseStatusCode) && location;
      if (isDocument && event.responseStatusCode >= 200 && ![204, 205, 304].includes(event.responseStatusCode) && !redirect && !event.responseErrorReason) {
        // An extra CSP is intersected with any site policy; it cannot weaken it. The policy is
        // inherited by srcdoc/about:blank/blob children and applied before document code runs.
        // Chromium has already processed security headers when continueResponse changes them.
        // Re-fulfilling the document makes CSP part of the response before parsing starts.
        const { stream } = await cdp.send("Fetch.takeResponseBodyAsStream", { requestId: event.requestId });
        const chunks = [];
        let size = 0;
        const deadline = Date.now() + 10000;
        try {
          while (true) {
            let timer;
            const part = await Promise.race([
              cdp.send("IO.read", { handle: stream, size: 65536 }),
              new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("document response-policy timeout")), Math.max(0, deadline - Date.now())); }),
            ]).finally(() => clearTimeout(timer));
            const chunk = Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8");
            size += chunk.length;
            if (size > 10 * 1024 * 1024) throw new Error("document exceeds the response-policy size limit");
            chunks.push(chunk);
            if (part.eof) break;
          }
        } finally {
          await cdp.send("IO.close", { handle: stream }).catch(() => {});
        }
        await cdp.send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: event.responseStatusCode,
          responsePhrase: event.responseStatusText,
          responseHeaders: [
            // Speculation rules cannot prefetch (see launch); the header would still fetch its rules.
            ...headers.filter((header) => !["content-encoding", "content-length", "transfer-encoding", "speculation-rules"].includes(header.name.toLowerCase())),
            { name: "Content-Security-Policy", value: `worker-src 'none'; object-src 'none'; frame-src ${originOf(event.request.url)}` },
          ],
          body: Buffer.concat(chunks).toString("base64"),
        });
      } else {
        await cdp.send("Fetch.continueRequest", { requestId: event.requestId });
      }
    } catch (error) {
      // An unavailable interception API must never turn a failed check into permission.
      refuse(event.request.url, "the response policy could not be checked");
      await cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    }
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
}

// The context route is asked only about the requests Playwright intercepts, and in a new tab
// Playwright starts intercepting a moment after the tab exists. A tab that the page drives at once
// (window.open(''), then a form written into the blank tab and submitted) can start its request in
// that moment, and then no route is asked at all; Playwright 1.60 also lets a paused request go
// unrouted while it has no frame for it. Holding each new tab until a guard is ready does not help:
// Chromium holds a new tab only for a page it loads itself, not for one its opener writes. So every
// request is checked once more, on the browser. This handler is in place before the page loads, so
// a request in any tab starts out intercepted; Chromium asks it after Playwright's own handler and
// holds the request until it answers. A request of the page the agent reads goes on: the context
// route has judged it. Any other is refused and recorded as the context route records a new tab's
// request. Each request of the page costs one more round trip to the bridge.
async function installTabGuard(target) {
  const pageCdp = await target.context().newCDPSession(target);
  const frames = new Set(); // The frames of the page the agent reads, by id.
  const learnFrames = async () => {
    const { frameTree } = await pageCdp.send("Page.getFrameTree");
    const walk = (node) => {
      frames.add(node.frame.id);
      for (const child of node.childFrames || []) walk(child);
    };
    walk(frameTree);
  };
  await learnFrames();
  const cdp = await browser.newBrowserCDPSession();
  // The browser's tabs by id. A tab's id is also the id of its top frame.
  const tabs = new Set();
  cdp.on("Target.targetCreated", ({ targetInfo }) => {
    if (targetInfo.type === "page") tabs.add(targetInfo.targetId);
  });
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  const check = async (event) => {
    // A frame the page added a moment ago is in its frame tree before the frame can ask for anything.
    if (event.frameId && !frames.has(event.frameId)) await learnFrames();
    if (event.frameId && frames.has(event.frameId)) {
      await cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
      return;
    }
    const { request } = event;
    const address = request.url + (request.urlFragment || "");
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const navigation = event.resourceType === "Document";
    const top = navigation && tabs.has(event.frameId);
    if (top) tabRequests += 1;
    const verdict = requestPolicy(request.method, address, {
      document: navigation,
      frameOrigin: navigation && !top ? originOf(target.url()) : null,
      eventSource: event.resourceType === "EventSource" || /text\/event-stream/i.test(headers.accept || ""),
      methodOverride: ["x-http-method-override", "x-method-override", "x-http-method"].some((name) => name in headers),
    });
    const reason = verdict.reason || "new tabs have no installed response policy";
    const mark = { new_tab: true };
    let answer = null;
    if (verdict.write) {
      const parts = request.postDataEntries || [];
      const postBuffer = parts.length ? Buffer.concat(parts.map((part) => Buffer.from(part.bytes || "", "base64"))) : null;
      answer = recordBlockedWrite({
        method: request.method, url: address, resourceType: event.resourceType.toLowerCase(), headers,
        postData: postBuffer ? postBuffer.toString("utf8") : null, postBuffer, navigation,
      }, { ...mark, reason }, { allowSimulation: false });
    }
    if (top) navigations.push({ url: address, reason, ...mark });
    else refuse(address, reason);
    if (!answer) {
      await cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
      return;
    }
    await cdp.send("Fetch.fulfillRequest", {
      requestId: event.requestId,
      responseCode: answer.status,
      responseHeaders: [
        ...Object.entries(answer.headers).map(([name, value]) => ({ name, value })),
        { name: "content-type", value: answer.contentType },
      ],
      body: Buffer.from(answer.body).toString("base64"),
    });
  };
  cdp.on("Fetch.requestPaused", (event) => {
    check(event).catch(() => {
      // A request the guard could not check is never sent. Only a tab or a browser on its way out
      // makes the check fail: the request is gone by then, or about to be.
      cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    });
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}

function readableDocument(address) {
  return /^https?:\/\//i.test(address) && (!limits.sealed || limits.origins.includes(originOf(address)));
}

async function ensureLibrary() {
  if (!readableDocument(page.url())) throw new Error("boundary: the requested document is unavailable");
  await page.evaluate(LIBRARY);
}

// The browser's profile: a new folder for each bridge, with the settings of chrome_launch.js (among
// them "Preload pages" off, which keeps speculation rules from fetching what the policy refuses).
let profileDir = null;
process.on("exit", () => {
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
});

async function launch() {
  // With a policy, the browser has one way out: the gate. "<-loopback>" sends requests to this
  // computer through it too; Chromium would otherwise let those go round a proxy.
  if (!gate) throw new Error("boundary: the network gate must start before Chromium");
  const base = {
    proxy: { server: `http://127.0.0.1:${gate.port}`, bypass: "<-loopback>" },
    // WebRTC and QUIC send packets that are not requests and would not pass the gate.
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic"],
  };
  // Both backends run Chrome with chrome_launch.js's switches and profile settings. Playwright gets
  // a persistent context on a profile the bridge seeds; the Rust host seeds the profile it owns.
  const options = backend === "rust" ? rustChromeOptions(base) : chromeOptions(base, playwrightVersion);
  // On CI's Linux runners Chrome once failed to start in about 400 launches: its first page or the
  // browser closed while Playwright waited for it. That did not happen here in 300 launches, so a
  // failed start is tried once more from a new profile (nothing has loaded yet), and the whole error,
  // with Playwright's browser log, goes to stderr for the operator. The agent gets one line.
  let failure;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      if (backend === "rust") return await chromium.launch(options);
      if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
      profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "viewspec-bridge-profile-"));
      seedProfile(profileDir);
      // The profile's own context only carries the settings. Each page still gets a context of its
      // own from browser.newPage, and those contexts read the settings from this profile.
      const context = await chromium.launchPersistentContext(profileDir, options);
      for (const idle of context.pages()) await idle.close();
      return context.browser();
    } catch (error) {
      failure = error;
      process.stderr.write(`bridge: Chrome did not start (attempt ${attempt} of 2): ${String(error.message || error)}\n`);
    }
  }
  throw new Error(
    "Chromium did not start. Set PLAYWRIGHT_BROWSERS_PATH to the folder with Playwright's browsers, " +
      "or run `npx playwright install chromium`. " +
      String(failure.message || failure).split("\n")[0],
  );
}

async function open({
  url, download_dir: dir = null, policy = null,
}) {
  if (!policy) throw new Error("boundary: opening a page requires a session policy");
  const config = JSON.stringify({ policy, dir });
  if (page && config !== sessionPolicy) throw new Error("boundary: session policy cannot change");
  limits = policy;
  const verdict = requestPolicy("GET", url, { document: true });
  if (verdict.reason) throw new Error("boundary: " + verdict.reason);
  if (page && !policyInstalled) {
    // Initialization failed before every guard was active; discard the partial context.
    await page.context().close();
    page = null;
  }
  if (page) {
    // Reuse the context and keep the identities of its cookies and storage across opens.
    writes = [];
    passedWrites = [];
    navigations = [];
    refusals = [];
    dialogs = [];
    popups = [];
    return loadDocument(url);
  }
  sessionPolicy = config;
  if (!gate) gate = await startGate();
  if (!browser) browser = await launch();
  page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
    // A service worker would answer requests from its own cache and make requests of its own.
    serviceWorkers: "block",
    ...(policy.initial_state ? { storageState: policy.initial_state } : {}),
  });
  if (policy?.cookies && Object.keys(policy.cookies).length) {
    await page.context().addCookies(Object.entries(policy.cookies).map(([name, value]) => ({
      name, value, url: policy.origins[0], httpOnly: true, sameSite: "Strict",
    })));
  }
  writes = [];
  navigations = [];
  refusals = [];
  downloadDir = dir ? path.resolve(dir) : null;
  strayDownloads = [];
  page.on("download", (item) => {
    if (!expectingDownload) strayDownloads.push(item);
  });
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigationRequests += 1;
  });
  page.on("framenavigated", (frame) => {
    feedbackNavigations += 1;
    if (frame !== page.mainFrame()) return;
    mainNavigations += 1;
    checkLanding(frame.url());
  });
  await watchPageEvents(page);
  routing = true;
  tabRequests = 0;
  // The route is on the context, not on the page. A tab that the page opens is another page of
  // the same context, and a route on the page alone never sees its requests: a form that posts
  // into a new tab was sent, and a link that opens one could leave the allowed origins. The
  // context is this page's own (browser.newPage makes one for each page) and goes when it closes.
  const main = page;
  await page.context().route("**/*", async (route) => {
    const request = route.request();
    const from = placeOf(request, main);
    const mark = from.main ? {} : { new_tab: true };
    if (from.top && !from.main) tabRequests += 1;
    const address = request.url();
    const operatorHeaders = originOf(address) === limits.origins[0] ? limits.headers || {} : {};
    const headers = { ...request.headers(), ...operatorHeaders };
    const verdict = requestPolicy(request.method(), address, {
      document: request.isNavigationRequest(),
      frameOrigin: request.isNavigationRequest() && !from.top ? originOf(main.url()) : null,
      eventSource: request.resourceType() === "eventsource" || /text\/event-stream/i.test(headers.accept || ""),
      methodOverride: ["x-http-method-override", "x-method-override", "x-http-method"].some((name) => name in headers),
    });
    // Simulation only applies to otherwise valid, supported write destinations. Invalid
    // destinations and unsupported channels are never turned into simulated success.
    if (from.main && verdict.write && verdict.reason === "write permission required") return blockWrite(route, mark);
    let reason = verdict.reason;
    if (!reason && !from.main) reason = "new tabs have no installed response policy";
    if (reason) {
      const blockedWrite = verdict.write ? blockWrite(route, { ...mark, reason }, { allowSimulation: false }) : null;
      if (from.top) navigations.push({ url: address, reason, ...mark });
      else refuse(address, reason);
      if (blockedWrite) return blockedWrite;
      if (from.top && from.main) return route.fulfill({ status: 204, body: "" });
      return route.abort("blockedbyclient");
    }
    if (verdict.write) passedWrites.push({ method: request.method(), url: address, state: "passed", ...mark });
    const forwardedHeaders = Object.keys(operatorHeaders).length ? headers : undefined;
    return route.continue(forwardedHeaders ? { headers: forwardedHeaders } : {});
  });
  // A WebSocket sends whatever the page likes, and it is never handed to the handler above. So a
  // socket is a write: it connects only where a WEBSOCKET rule (or every write) is allowed.
  await page.context().routeWebSocket(/^wss?:/i, (socket) => {
    const verdict = requestPolicy("WEBSOCKET", socket.url(), { socket: true });
    if (!verdict.reason) {
      passedWrites.push({ method: "WEBSOCKET", url: socket.url(), state: "passed" });
      return socket.connectToServer();
    }
    writes.push({ method: "WEBSOCKET", url: socket.url(), state: "blocked", resource_type: "websocket", content_type: null, post_data: null, post_data_b64: null });
    refuse(socket.url(), verdict.reason);
    return socket.close({ code: 1008, reason: "blocked" });
  });
  await installResponsePolicy(page);
  await installTabGuard(page);
  policyInstalled = true;
  return loadDocument(url);
}

async function loadDocument(url) {
  let response;
  try {
    response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  } catch (error) {
    const refused = navigations.at(-1);
    if (!refused) throw error;
    const code = refused.reason.includes("origin") ? "boundary-origin:" : "boundary:";
    throw new Error(code + " " + refused.reason);
  }
  await settle({navigation: true});
  return { url: page.url(), status: response ? response.status() : null, static_html: response ? await response.text() : "" };
}

// A blocked HTTP request is never sent. Simulation is an explicit operator decision and
// changes only what the page sees. Both dispositions are authoritative in the outcome journal.
async function blockWrite(route, mark = {}, options = {}) {
  const request = route.request();
  const buffer = request.postDataBuffer();
  return route.fulfill(recordBlockedWrite({
    method: request.method(), url: request.url(), resourceType: request.resourceType(),
    headers: request.headers(), postData: request.postData(), postBuffer: buffer,
    navigation: request.isNavigationRequest(),
  }, mark, options));
}

// Record a write the bridge stopped, and make the answer the page gets instead. The request is
// described plainly ({method, url, resourceType, headers with lower-case names, postData,
// postBuffer, navigation}), so that the context route and the new-tab guard record it the same way.
function recordBlockedWrite(request, mark = {}, { allowSimulation = true } = {}) {
  const simulated = allowSimulation && Boolean(limits?.simulate_writes);
  const state = simulated ? "blocked-and-simulated" : "blocked";
  const { headers, postBuffer: buffer } = request;
  writes.push({method: request.method, url: request.url, resource_type: request.resourceType,
    state, content_type: headers["content-type"] || null, post_data: request.postData,
    post_data_b64: buffer ? buffer.toString("base64") : null, ...mark});
  const html = request.navigation;
  const json = !html && /(?:application\/(?:[^;, ]+\+)?json)/i.test(
    (headers.accept || "") + "," + (headers["content-type"] || ""));
  const responseHeaders = {
    "cache-control": "no-store", "x-content-type-options": "nosniff",
    "x-viewspec-blocked": "1", "access-control-expose-headers": "X-ViewSpec-Blocked",
  };
  if (headers.origin && originOf(headers.origin) === headers.origin) {
    responseHeaders["access-control-allow-origin"] = headers.origin;
    responseHeaders["access-control-allow-credentials"] = "true";
    responseHeaders.vary = "Origin";
  }
  return {status: simulated ? 200 : 403, headers: responseHeaders,
    contentType: html ? "text/html" : json ? "application/json" : "text/plain",
    body: html ? stubPage("Write blocked", request) : json ? JSON.stringify({blocked: true, state, sent: false}) : state};
}

// The small page that answers a request the bridge stopped.
function stubHtml(heading, line) {
  return `<!doctype html><title>Blocked</title><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(line)}</p>`;
}
function stubPage(heading, request) {
  return stubHtml(heading, `${request.method} ${request.url}`);
}

// Recover the previous document if Chromium commits an error or a non-web navigation.
let landing = Promise.resolve();
function checkLanding(address) {
  if (readableDocument(address)) return;
  navigations.push({ url: address, reason: "a redirect led off the listed origins" });
  landing = landing.then(() => page.goBack({ waitUntil: "load", timeout: 5000 }).catch(() => {}));
}

// Where a request comes from. ``top``: it asks for the page of a tab itself, not for a frame in it
// or for something a page loads. ``main``: it belongs to the page the agent reads, not to a tab that
// page opened.
function placeOf(request, main) {
  let frame = null;
  try {
    frame = request.frame();
  } catch (error) {
    // Playwright has no page yet for the first request of a new tab, and no frame at all for a
    // request that a service worker makes.
  }
  if (frame) return { top: request.isNavigationRequest() && frame.parentFrame() === null, main: frame.page() === main };
  const worker = typeof request.serviceWorker === "function" && request.serviceWorker();
  return { top: !worker && request.isNavigationRequest(), main: Boolean(worker) };
}

// A tab asks for its page a moment after the click that opened it has returned. Wait until the
// requests of the tabs this step opened have been checked (and stopped, if they are writes or leave
// the allowed origins), so that the step which opened a tab is the one whose result reports what
// was stopped. The wait is bounded: nothing is let through for the lack of it.
async function tabRequestsChecked(count) {
  const deadline = Date.now() + TAB_REQUEST_TIMEOUT;
  while (routing && tabRequests < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Close a tab the page opened, through Chromium rather than Playwright's page.close(). Playwright
// stops handing a page's requests to routes as soon as close() is called on it, before the tab is
// gone, and a request the tab made meanwhile was left to the teardown. Closed this way, the context
// route goes on refusing and recording the tab's requests until Chromium has destroyed the tab.
async function closeTab(popup) {
  try {
    const cdp = await popup.context().newCDPSession(popup);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    await cdp.send("Target.closeTarget", { targetId: targetInfo.targetId });
  } catch (error) {
    // The tab closed itself first, or the browser is going: nothing is left to close.
  }
}

// Record the dialogs a page raises, the tabs it opens, and the requests it has in flight.
async function watchPageEvents(target) {
  dialogs = [];
  popups = [];
  activity = new RequestActivity();
  formBackgroundStreams = null;
  target.on("dialog", async (dialog) => {
    // What Playwright does when nothing listens: leave a page that asks before it unloads, and
    // dismiss every other box. A listener must do it itself, or the page waits for ever.
    const accept = dialog.type() === "beforeunload" || (dialog.type() === "confirm" && limits.confirm === "accept");
    dialogs.push({
      seq: ++eventSeq,
      type: dialog.type(),
      message: dialog.message(),
      answer: accept ? "accepted" : "dismissed",
    });
    await (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
  });
  // Chromium says that a page asks for a new window as it asks (window.open, a link with a target,
  // a form), with the address. Playwright's own "popup" event comes only once the new page has an
  // answer from its server, which can be long after the step that opened it has returned.
  let asked = false;
  try {
    const cdp = await target.context().newCDPSession(target);
    await cdp.send("Page.enable");
    cdp.on("Page.windowOpen", (event) => popups.push({ seq: ++eventSeq, url: event.url }));
    asked = true;
  } catch (error) {
    // Not Chromium: fall back to the address the new page has when Playwright reports it.
  }
  target.on("popup", (popup) => {
    if (!asked) popups.push({ seq: ++eventSeq, url: popup.url() });
    closeTab(popup); // The agent reads one page. A tab it cannot see is not kept.
  });
  const watched = activity;
  target.on("request", request => watched.started(request));
  target.on("response", response => watched.response(response));
  target.on("requestfinished", request => watched.finished(request));
  target.on("requestfailed", request => watched.finished(request, true));
}

async function settle({navigation = false} = {}) {
  await landing; // Keep redirect containment independent from readiness.
  // Yield for handlers/rendering before reading a field again. This is an observation boundary,
  // not a claim that validation, a save, or an arbitrary future timer has completed.
  await page.evaluate(() => new Promise(resolve => {
    const timer = setTimeout(resolve, 50);
    requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
  })).catch(error => {
    if (!/Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
  });
  if (navigation) await activity.wait(() => activity.blockers().length === 0, 1000);
}

async function prepareSubmit(navigationId, timeoutMs) {
  if (formBackgroundStreams === null) throw new Error("form-unknown: no current form readiness scope");
  const deadline = performance.now() + Math.max(0, timeoutMs);
  const remaining = () => Math.max(0, deadline - performance.now());
  await page.evaluate(() => window.__viewspecLift.finalizeForm());
  const gate = async () => {
    requireObservation(navigationId);
    const status = await page.evaluate(() => window.__viewspecLift.formStatus());
    if (!status.valid) throw new Error("form-unknown: the observed form or submission semantics changed; submission withheld");
    return status.enabled && !status.busy && activity.blockers(formBackgroundStreams).length === 0;
  };
  const wait = async () => {
    const result = await activity.wait(gate, remaining());
    if (result.state !== "ready" || remaining() <= 0)
      throw new Error("form-pending: preparation did not become ready within the remaining budget; submission withheld");
  };
  await wait();
  const status = await page.evaluate(() => window.__viewspecLift.formStatus());
  const target = await handleOf(status.target_ref);
  if (!target) throw new Error("form-unknown: the bound submitter disappeared; submission withheld");
  const isForm = await target.evaluate(el => el.tagName === "FORM");
  if (!isForm) {
    await target.scrollIntoViewIfNeeded({timeout: Math.max(1, remaining())});
    requireObservation(navigationId);
    if (remaining() <= 0) throw new Error("form-pending: readiness budget expired before focus; submission withheld");
    await target.focus({timeout: Math.max(1, remaining())});
  }
  await settle();
  await wait(); // Include validation started by blur, scrolling, and submitter focus.
  requireObservation(navigationId);
  return {target, resolvedBy: "form", deadline, readiness: {state: "ready", waited_ms: Math.round(timeoutMs - remaining())}};
}

async function formProgress() {
  if (!formRun) return {};
  const live = await page.evaluate(() => window.__viewspecLift?.formProgress()).catch(() => null);
  if (live) formRun.progress = live;
  const counts = {passed: 0, blocked: 0, "blocked-and-simulated": 0};
  for (const item of [...writes.slice(formRun.writeMark), ...passedWrites.slice(formRun.passedMark)])
    if (item.state in counts) counts[item.state]++;
  return {...formRun.progress, writes: counts};
}

async function snapshot({ collect_secrets: collectSecrets = false }) {
  await ensureLibrary();
  // Playwright reports both new documents and same-document history/hash navigations. Keep the
  // generation from before the snapshot: a route change during observation must expire it too.
  const navigationId = mainNavigations;
  const result = await page.evaluate(
    ([selector, secrets]) => ({...window.__viewspecLift.snapshot(selector, secrets), url: location.href, title: document.title}),
    [INTERACTIVE_SELECTOR, collectSecrets],
  );
  // How busy the page is: DOM mutations so far in this document, requests so far, and the sequence
  // numbers of the requests still in flight.
  const observedActivity = {
    mutations: result.recorder.mutations,
    requests: activity.sequence,
    pending: [...activity.pending.values()],
    network: activity.counts(),
    feedback_navigation: feedbackNavigations,
  };
  const cookies = await page.context().cookies();
  if (navigationId !== mainNavigations) throw new Error("read-interrupted: the page changed during snapshot");
  return { ...result, credential_values: cookies.map((cookie) => cookie.value),
    navigationId, activity: observedActivity };

}

// ---- Locators -----------------------------------------------------------------------------------
// A locator is verified when Playwright finds exactly one element for it and that element is the
// one the ref names. CSS candidates come first (best first); a role-and-name locator is the fallback.

async function sameElement(locator, ref) {
  try {
    return await locator.evaluate((el, expected) => window.top.__viewspecLift.refOf(el) === expected, ref, {
      timeout: 1000,
    });
  } catch (error) {
    return false;
  }
}

async function uniqueAndSame(locator, ref) {
  try {
    return (await locator.count()) === 1 && (await sameElement(locator, ref));
  } catch (error) {
    return false; // A selector Playwright cannot parse.
  }
}

function playwrightCode(frames, { css, role, name, text }) {
  let code = "page";
  for (const frame of frames) code += `.frameLocator(${JSON.stringify(frame)})`;
  if (css) return `${code}.locator(${JSON.stringify(css)})`;
  if (role) return `${code}.getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)}, exact: true })`;
  return `${code}.getByText(${JSON.stringify(text)}, { exact: true })`;
}

function buildLocator(spec) {
  let scope = page;
  for (const frame of spec.frames || []) scope = scope.frameLocator(frame);
  if (spec.css) return scope.locator(spec.css);
  if (spec.role) return scope.getByRole(spec.role, { name: spec.name, exact: true });
  if (spec.text) return scope.getByText(spec.text, { exact: true });
  return null;
}

async function locateOne(request, frameCache, info) {
  if (!info.connected) return { strategy: null, reason: "not in the page" };
  // The frame chain: one verified selector per iframe, outermost first.
  const frames = [];
  let scope = page;
  for (const frame of info.frames) {
    let chosen = frameCache.get(frame.ref);
    if (chosen === undefined) {
      chosen = null;
      for (const candidate of frame.candidates) {
        if (candidate.unique === false) continue;
        if (await uniqueAndSame(scope.locator(candidate.css), frame.ref)) {
          chosen = candidate.css;
          break;
        }
      }
      frameCache.set(frame.ref, chosen);
    }
    if (chosen === null) return { strategy: null, reason: "frame has no unique selector" };
    frames.push(chosen);
    scope = scope.frameLocator(chosen);
  }
  // Stable attributes and content anchors first, then role and name, then a structural path.
  const tryCss = async (kinds) => {
    for (const candidate of info.candidates) {
      if (candidate.unique === false || !kinds.includes(candidate.kind)) continue;
      if (await uniqueAndSame(scope.locator(candidate.css), request.ref)) {
        return { strategy: "css", kind: candidate.kind, frames, css: candidate.css, playwright: playwrightCode(frames, { css: candidate.css }) };
      }
    }
    return null;
  };
  const byAttribute = await tryCss(["attr", "anchored"]);
  if (byAttribute) return byAttribute;
  if (request.role && request.name) {
    const locator = scope.getByRole(request.role, { name: request.name, exact: true });
    if (await uniqueAndSame(locator, request.ref)) {
      return {
        strategy: "role",
        kind: "role",
        frames,
        role: request.role,
        name: request.name,
        playwright: playwrightCode(frames, { role: request.role, name: request.name }),
      };
    }
  }
  if (request.name) {
    // An element with no role (a clickable <div>) can still be found by its exact visible text.
    const locator = scope.getByText(request.name, { exact: true });
    if (await uniqueAndSame(locator, request.ref)) {
      return {
        strategy: "text",
        kind: "text",
        frames,
        text: request.name,
        playwright: playwrightCode(frames, { text: request.name }),
      };
    }
  }
  const byPath = await tryCss(["path"]);
  if (byPath) return byPath;
  return { strategy: null, reason: "no selector finds exactly this element" };
}

// Normal observations capture identity and blocked state only. Target resolution and current
// actionability checks still run on every action; exportable selectors are opt-in diagnostics.
async function requireReading(docId, navigationId) {
  if (docId === undefined && navigationId === undefined) return; // Diagnostic callers without a saved reading.
  const current = await page.evaluate(() => window.__viewspecLift.docId);
  if (current !== docId || navigationId !== mainNavigations) {
    throw new Error("read-interrupted: snapshot and target identities belong to different readings");
  }
}

async function targets({ requests, doc_id: docId, navigation_id: navigationId }) {
  await ensureLibrary();
  await requireReading(docId, navigationId);
  const infos = await page.evaluate(
    (refs) => window.__viewspecLift.readTargets(refs),
    requests.map((request) => request.ref),
  );
  await requireReading(docId, navigationId);
  return Object.fromEntries(requests.map(({ key, ref }) => [key, {
    strategy: null,
    identity: infos[ref]?.identity || null,
    feedback_scope: infos[ref]?.feedback_scope || null,
    form_revision: infos[ref]?.form_revision || null,
    dialog_revision: infos[ref]?.dialog_revision || null,
    blocked: infos[ref]?.blocked || null,
  }]));
}

// Most diagnostic locators are checked in the page, in one call: a stable attribute or a content anchor that
// matches only this element there. Playwright checks the rest (role and name, exact text, a path
// across a shadow root), one by one. A locator is used only when a ref has gone stale, and then
// only one by attribute or anchor, and only if the one element it finds has the control's identity
// (see resolveTarget), so a page-checked locator that Playwright reads differently fails safely.
async function locate({ requests, doc_id: docId, navigation_id: navigationId }) {
  await ensureLibrary();
  await requireReading(docId, navigationId);
  const infos = await page.evaluate(
    (refs) => window.__viewspecLift.locateAll(refs),
    requests.map((request) => request.ref),
  );
  const frameCache = new Map();
  const results = {};
  for (const request of requests) {
    const info = infos[request.ref];
    if (info && info.chosen) {
      const { css, kind, frames } = info.chosen;
      results[request.key] = { strategy: "css", kind, frames, css, checked: "page", playwright: playwrightCode(frames, { css }) };
    } else {
      results[request.key] = await locateOne(request, frameCache, info || { connected: false });
    }
    // What the control is, and what stops a person from using it now: read in the page, with the
    // same code that checks them before a step runs.
    results[request.key].identity = (info && info.identity) || null;
    results[request.key].feedback_scope = info?.feedback_scope || null;
    results[request.key].form_revision = info?.form_revision || null;
    results[request.key].dialog_revision = info?.dialog_revision || null;
    results[request.key].blocked = (info && info.blocked) || null;
  }
  await requireReading(docId, navigationId);
  return results;
}

// ---- Actions ------------------------------------------------------------------------------------
// What a step acts on is the control the view showed, not whatever sits where it was. Its identity
// (see lift_inpage.js) is its tag, its name, and the items around it: the card or row it belongs to.
//
//   by ref    the same element, while it still reads the same and sits in the same items;
//   by css    a stable attribute or a content anchor that finds one element with that identity;
//   by name   the one visible element with that identity, wherever the page drew it.
//
// A position (a structural path, "the third button") is never trusted: after a re-render it finds
// whatever is third now. When several elements have the identity, the step is refused rather than
// one of them picked.
const quoted = (text) => JSON.stringify(text === null || text === undefined ? "" : text);
function describeIdentity(identity) {
  const what = identity.name === null ? `the <${identity.tag}>` : quoted(identity.name);
  return identity.items.length ? `${what} in ${quoted(identity.items[0].label)}` : what;
}

async function resolveTarget(ref, spec) {
  await ensureLibrary();
  // A spec from an older caller has no identity: its tag and name stand in for one.
  const identity =
    spec && (spec.identity || (spec.tag ? { tag: spec.tag, name: spec.expect_name ?? null, items: [] } : null));
  let rewritten = null; // The item the page has written around the element since the view.
  if (ref) {
    const element = await handleOf(ref);
    if (element) {
      const change = identity
        ? await page.evaluate(([r, id]) => window.__viewspecLift.changedSince(r, id), [ref, identity])
        : null;
      if (!change) return { target: element, resolvedBy: "ref" };
      await element.dispose();
      if (change.kind === "name") {
        throw new Error(`drift: the control read as ${quoted(identity.name)} now reads ${quoted(change.now)}`);
      }
      // The same element now belongs to another item (a list that reuses its elements). The control
      // the view showed may be in the page all the same, in the element that holds its item now.
      // (An element that left the page between the two calls is looked for like any other.)
      if (change.kind === "item") rewritten = change.now;
    }
  }
  if (!identity) throw new Error(`stale: the control ${ref} is no longer in the page`);
  if (rewritten === null && spec.strategy === "css" && (spec.kind === "attr" || spec.kind === "anchored")) {
    const locator = buildLocator(spec);
    const count = await locator.count().catch(() => 0);
    if (count === 1) {
      const differs = await locator
        .evaluate((el, id) => window.top.__viewspecLift.differsFrom(el, id), identity)
        .catch(() => "gone");
      if (differs === null) return { target: locator, resolvedBy: "css" };
      // The locator finds something else now. It is not trusted; the identity decides.
    }
  }
  const what = describeIdentity(identity);
  const found = await page.evaluate((id) => window.__viewspecLift.successor(id), identity);
  if (found.state === "one") {
    const element = await handleOf(found.ref);
    if (element) return { target: element, resolvedBy: "name" };
  }
  if (found.state === "many") {
    throw new Error(`ambiguous: ${found.count} controls on the page are ${what}, and nothing tells them apart`);
  }
  if (found.state === "moved") {
    const places = found.items.length ? ` in ${found.items.map(quoted).join(", ")}` : " elsewhere";
    throw new Error(`drift: ${what} is gone; the page shows ${quoted(identity.name)}${places}`);
  }
  if (rewritten !== null) {
    const now = rewritten ? `belongs to ${quoted(rewritten)}` : "belongs to another item";
    throw new Error(`drift: the element read as ${what} now ${now}`);
  }
  throw new Error(`stale: ${what} is no longer in the page`);
}

// A control can be read without being usable: a dialog covers it, or the page has switched it off.
// Refuse at once and say what is in the way, rather than wait for a click that cannot land.
const KEY_OPS = new Set(["fill", "select", "choose", "choose_set", "choose_date", "choose_date_range"]);
async function refuseIfBlocked(target, op) {
  if (op === "scroll" || op === "submit") return;
  const check = (settled) =>
    target
      .evaluate((el, [keys, inView]) => window.top.__viewspecLift.blockedNow(el, keys, inView), [KEY_OPS.has(op), settled])
      .catch(() => null);
  // First what no scroll can change: an inert section, a dialog over the whole page. A control in
  // such a place may not scroll into view at all. Then, with the control in view, what is over it.
  let blocked = await check(false);
  if (!blocked) {
    await target.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    blocked = await check(true);
  }
  if (blocked) throw new Error(`blocked: ${quoted(blocked.name)} is ${blocked.reason}`);
}

// The element to click to open a control: the control itself, or, when a person could not see or hit
// it (react-select draws a 1 px, transparent input and shows the widget around it), the nearest
// ancestor with a box at least a few pixels wide and high, which is the widget the person clicks.
const MIN_CLICK_PX = 4;
async function clickableWidget(target) {
  const box = await target.boundingBox();
  if (box && box.width >= MIN_CLICK_PX && box.height >= MIN_CLICK_PX) return target;
  const widget = await target.evaluateHandle((el, min) => {
    for (let node = el.parentElement; node; node = node.parentElement) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= min && rect.height >= min) return node;
    }
    return el;
  }, MIN_CLICK_PX);
  return widget.asElement() || target;
}

// Choose the option named ``value`` from a custom combobox or listbox. If the option is not in the
// list yet, open the list: type the value into an editable combobox key by key (most filter as you
// type), or click the control. Then wait for the option, waking on DOM changes, and click the one
// match.
async function choose(target, value, spec, navigationId, values = null) {
  let ref = await target.evaluate(el => window.top.__viewspecLift.refOf(el));
  const deadline = Date.now() + ACTION_TIMEOUT;
  const norm = text => text.trim().replace(/\s+/g, " ").toLowerCase();
  const same = (a, b) => JSON.stringify(a.map(norm).sort()) === JSON.stringify(b.map(norm).sort());
  let changed = false;
  let completion = "ui";
  let popupRef = null;
  let applied = false;
  let operation = "replace";
  const read = async () => {
    const state = await page.evaluate(r => window.__viewspecLift.choiceState(r), ref);
    if (!applied && popupRef && state.popup_ref && popupRef !== state.popup_ref) {
      throw new Error("choose: the owned popup was replaced; observe again");
    }
    popupRef ||= state.popup_ref;
    return state;
  };
  // Every browser interaction checks the original observation's route and the owner's identity.
  // A new observation is not silently substituted during an operation.
  const guard = async () => {
    requireObservation(navigationId);
    ({target} = await resolveTarget(ref, spec));
    ref = await target.evaluate(el => window.top.__viewspecLift.refOf(el));
    requireObservation(navigationId);
  };
  const pause = async () => {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await page.evaluate(ms => window.__viewspecLift.nextChange(ms), Math.min(left, 100));
    await guard();
    return true;
  };
  const editSearch = async (searchRef, text) => {
    await guard();
    const current = await read();
    if (current.search_ref !== searchRef) throw new Error("choose: the search input changed; observe again");
    const search = await handleOf(searchRef);
    if (!search) throw new Error("choose: the search input disappeared; observe again");
    await refuseIfBlocked(search, "fill");
    requireObservation(navigationId);
    await search.fill("", {timeout: ACTION_TIMEOUT});
    popupRef = null; // A new query may rebuild its owned results; no option is bound yet.
    // fill and typing can both run page code; revalidate before sending the next interaction.
    await guard();
    if ((await read()).search_ref !== searchRef) throw new Error("choose: the search input changed; observe again");
    if (text) await search.type(text, {timeout: ACTION_TIMEOUT});
  };
  const clickOption = async option => {
    await guard();
    const current = await read();
    const now = current.options.find(o => o.ref === option.ref);
    const unchanged = (state, now) => now && now.signature === option.signature && !now.disabled &&
      (!option.query || JSON.stringify(state.query) === JSON.stringify(option.query)) &&
      (!option.popup_ref || state.popup_ref === option.popup_ref) && ["select", "navigate"].includes(now.kind);
    if (!unchanged(current, now)) {
      throw new Error("choose: the option or its selected state changed; observe again");
    }
    const element = await handleOf(option.ref);
    if (!element) throw new Error("choose: the option disappeared; observe again");
    await refuseIfBlocked(element, "click");
    requireObservation(navigationId);
    const latest = await read();
    const last = latest.options.find(o => o.ref === option.ref);
    if (!unchanged(latest, last)) {
      throw new Error("choose: the option changed before clicking; observe again");
    }
    requireObservation(navigationId);
    await page.evaluate(([r,o]) => window.__viewspecLift.armChoice(r,o), [ref,option]);
    let stopped;
    try {
      await element.click({timeout: ACTION_TIMEOUT});
    } finally {
      stopped = await page.evaluate(() => window.__viewspecLift?.finishChoice()).catch(() => null);
    }
    if (stopped) throw new Error(stopped);
    changed = true;
    await settle();
  };
  const result = (verified, selected, chosen = selected.join(", ")) => ({verified, chosen,
    selection: {changed, selected, operation, completion, persistence: "unverified"}});
  try {
    await guard();
    let state = await read();
    operation = state.operation;
    const contract = {adapter: state.adapter, operation, mode: state.mode, commit: state.commit};
    const initialSelected = [...state.selected];
    if (operation === "add" && values === null && state.selection_known && state.selected.some(v => norm(v) === norm(value))) {
      return result(true, state.selected, value);
    }
    let searched = false;
    if (!state.expanded) {
      const editable = await target.evaluate(el => /^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.readOnly && el.getAttribute("aria-readonly") !== "true");
      if (editable && values === null) {
        // Plain search inputs may acquire their combobox role only after typing.
        await refuseIfBlocked(target, "fill");
        requireObservation(navigationId);
        await target.fill("", {timeout: ACTION_TIMEOUT});
        await guard();
        await target.type(value, {timeout: ACTION_TIMEOUT});
        searched = true;
      } else {
        const trigger = await clickableWidget(target);
        await refuseIfBlocked(trigger, "click");
        requireObservation(navigationId);
        await trigger.click({timeout: ACTION_TIMEOUT});
      }
      await guard();
      state = await read();
    }
    let desired;
    if (values !== null) {
      if (state.mode !== "multiple") throw new Error("choose: the control no longer supports multiple selection");
      if (state.search_ref && state.coverage !== "complete") {
        const query = await handleOf(state.search_ref);
        if (query && await query.inputValue().catch(() => "")) {
          await editSearch(state.search_ref, "");
          state = await read();
        }
      }
      while ((!state.expanded || state.state === "loading") && await pause()) state = await read();
      if (state.coverage !== "complete" || !state.selection_known) {
        throw new Error("choose: the complete selected set is unknown; use the visible controls");
      }
      const requested = values.map(v => {
        const matches = state.options.filter(o => o.kind === "select" && norm(o.label) === norm(v));
        if (matches.length !== 1) throw new Error(`choose: ${matches.length ? "more than one option matches" : "no option named"} ${JSON.stringify(v)}`);
        return matches[0];
      });
      const scopes = requested.map(o => o.scope).filter(Boolean);
      if (new Set(scopes).size !== scopes.length) throw new Error("choose: requested options conflict in an exclusive group");
      desired = requested.map(o => o.label);
      const changes = state.options.filter(o => o.selected !== desired.includes(o.label));
      if (changes.some(o => o.disabled || o.kind !== "select")) throw new Error("choose: a required selection change is disabled or has unknown meaning");
      // Reconcile one delta at a time. Fresh selected-state evidence prevents repeat calls toggling.
      for (const option of changes) {
        if (Date.now() >= deadline) throw new Error("choose: selection budget expired; observe the partial selection");
        await guard();
        const before = await read();
        if (!before.selection_known || before.coverage !== "complete") throw new Error("choose: selected-set coverage changed; observe again");
        const current = before.options.find(o => o.ref === option.ref);
        if (!current) throw new Error("choose: an option was replaced; observe again");
        if (current.name !== option.name || current.label !== option.label || current.kind !== option.kind || current.destination !== option.destination) {
          throw new Error("choose: an option changed meaning; observe again");
        }
        if (current.selected === desired.includes(current.label)) continue;
        await clickOption(current);
        await guard();
        state = await read();
        if (state.options.find(o => o.ref === current.ref)?.selected !== desired.includes(current.label)) return result(false, state.selected);
      }
      state = await read();
      if (!same(state.selected, desired)) return result(false, state.selected);
    } else {
      if (state.mode === "multiple") throw new Error("choose: multiple selection requires an array with the exact selected set");
      // A fill does not prove that this widget ran its search lifecycle. Refresh editable
      // discovery with native keyboard events even when the text already matches.
      if (!searched && state.search_ref && state.coverage !== "complete") {
        const search = await handleOf(state.search_ref);
        if (search && await search.isEditable()) {
          await editSearch(state.search_ref, value);
          state = await read();
        }
      }
      let found = await page.evaluate(([r,v]) => window.__viewspecLift.findOption(r,v), [ref,value]);
      // A page can replace the control while it is searched (a plain search field that becomes a
      // combobox on focus). A stale ref is resolved again by pause(), not read as a missing option.
      const waiting = (f) => f.state === "stale" || (f.state === "missing" && !f.unsupported && f.coverage !== "complete");
      while (waiting(found) && await pause()) {
        found = await page.evaluate(([r,v]) => window.__viewspecLift.findOption(r,v), [ref,value]);
      }
      if (found.state !== "found") {
        if (found.state === "stale") throw new Error("choose: the control was replaced and not found again; observe again");
        if (found.state === "action") throw new Error(`choose: ${JSON.stringify(found.name)} is a ${found.kind} action, not a supported selection; inspect and use its explicit control`);
        if (found.state === "ambiguous") throw new Error(`choose: more than one option matches ${JSON.stringify(value)}: ${found.names.slice(0, 10).join(", ")}. No rollback was attempted`);
        if (found.state === "disabled") throw new Error(`choose: the option ${JSON.stringify(value)} is disabled`);
        throw new Error(`choose: no option named ${JSON.stringify(value)}; ${found.unsupported ? "the popup has unsupported controls" : "no matching visible option"}. The popup was left as observed; no rollback was attempted`);
      }
      desired = [found.label];
      const before = await target.evaluate(el => ({value: "value" in el ? el.value : null,
        expanded: window.top.__viewspecLift.choiceState(window.top.__viewspecLift.refOf(el)).expanded}));
      // A selected marker does not commit a different query in an editable input. Only skip
      // activation when the shared descriptor also establishes the current selection.
      if (found.selected !== true || (contract.adapter === "aria" && !(await read()).selection_known)) {
        await clickOption(found);
      }
      if (mainNavigations !== navigationId) return result(null, desired);
      // A known immediate-apply widget may already have replaced its whole sidebar.
      if (contract.adapter === "gitea-sidebar" && contract.commit === "immediate") applied = true;
      await guard();
      state = await read();
      if (contract.adapter !== "gitea-sidebar") {
        const verify = () => page.evaluate(([r,o,label,b,contract,expected]) => {
          const lift = window.__viewspecLift;
          const current = lift.choiceState(r);
          // A closing animation may temporarily remove ownership evidence. Wait for the
          // original contract; never substitute a weaker adapter to verify its effects.
          if (Object.entries(contract).some(([key,value]) => current[key] !== value) ||
              current.state === "loading") return {verified: null, selected: []};
          if (contract.operation === "add") {
            if (!current.selection_known) return {verified: null, selected: []};
            const canonical = values => values.map(v => v.trim().replace(/\s+/g, " ").toLowerCase()).sort();
            return {verified: JSON.stringify(canonical(current.selected)) === JSON.stringify(canonical(expected)),
              selected: current.selected};
          }
          return {verified: lift.showsChoice(r,o,label,b), selected: current.selected};
        }, [ref,found.ref,found.label,before,contract,[...initialSelected,found.label]]);
        let verification = await verify();
        while (verification.verified !== true && await pause()) verification = await verify();
        return result(verification.verified, operation === "add" ? verification.selected :
          verification.verified ? desired : [], found.label);
      }
    }
    state = await read();
    // Only this tested adapter defines Escape as an apply/close action. Unknown widgets are not
    // closed during success or failure cleanup. In particular, Escape is never claimed as undo.
    if (state.adapter === "gitea-sidebar") {
      const commit = state.commit;
      if (state.expanded) {
        await guard();
        await refuseIfBlocked(target, "choose");
        requireObservation(navigationId);
        await target.press("Escape", {timeout: ACTION_TIMEOUT});
        await settle();
      }
      applied = true; // Verify a known apply/rerender; no further option interactions follow.
      completion = commit === "form" ? "form_pending" : "closed";
      await guard();
      state = await read();
      while ((!state.selection_known || state.expanded || !same(state.selected, desired)) && await pause()) state = await read();
      return result(state.selection_known && !state.expanded && same(state.selected, desired), state.selected);
    }
    return result(true, desired);
  } catch (error) {
    error.selection = {changed, operation, completion, persistence: "unverified", rollback: "not_attempted"};
    throw error;
  }
}

// Scroll once, then wait (up to waitMs) for the page to answer: an infinite list loads more items
// after a scroll, often after a server call. The wait wakes on each DOM change and ends once the
// area holds more elements than before, not counting loading indicators (a live region that says
// "Loading…", a progress bar, an aria-busy subtree): a page that shows one first and adds its items
// later gets the rest of the wait. ``loaded`` says whether the area holds more elements.
async function scroll(ref, direction, waitMs) {
  await ensureLibrary();
  const first = await page.evaluate(([r, d]) => window.__viewspecLift.scrollStep(r, d), [ref, direction]);
  if (first.stale) throw new Error(`stale: the control ${ref} is no longer in the page`);
  const deadline = Date.now() + Math.max(0, Math.min(waitMs, 30000));
  const read = async () => (await page.evaluate((r) => window.__viewspecLift.scrollNow(r), first.area)) || first.after;
  let changed = false;
  let now = first.after;
  while (now.items <= first.before.items) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const woke = await page.evaluate((ms) => window.__viewspecLift.nextChange(ms), left).catch(() => true);
    if (!woke) break; // Nothing changed before the deadline.
    changed = true;
    now = await read();
  }
  await settle();
  now = await read();
  return {
    page: first.page,
    moved: first.after.top !== first.before.top,
    changed,
    loaded: now.items > first.before.items,
    at_end: now.atEnd,
    at_start: now.atStart,
    top: now.top,
    height: now.height,
  };
}

// The element behind an in-page ref, or null when the page has removed it since.
async function handleOf(ref) {
  const lookup = (id) => {
    const element = window.top.__viewspecLift.get(id);
    return element?.ownerDocument === document ? element : null;
  };
  for (const frame of page.frames()) {
    // A frame action needs a handle created in that frame for native hit testing.
    const handle = await frame.evaluateHandle(lookup, ref).catch(() => null);
    if (handle?.asElement()) return handle.asElement();
    if (handle) await handle.dispose();
  }
  return null;
}

// Pick the date ``iso`` (YYYY-MM-DD) from the calendar of a custom date field: open the calendar (by
// a click on the field, or on a calendar button beside it), go to the right month (with the
// calendar's month and year lists, or its next and previous buttons), and click the day.
async function fillTypedDate(target, iso) {
  const value = await target.evaluate((el, date) => window.top.__viewspecLift.dateFillValue(el, date), iso);
  if (value === null) return null;
  await refuseIfBlocked(target, "fill");
  await target.fill(value, {timeout: ACTION_TIMEOUT});
  await settle();
  return {verified: await target.evaluate((el, date) => window.top.__viewspecLift.showsDate(window.top.__viewspecLift.refOf(el), date), iso), chosen: iso};
}

async function chooseDate(target, iso, activate = false) {
  const typed = await fillTypedDate(target, iso);
  if (typed !== null) return typed;
  const ref = await target.evaluate((el) => window.top.__viewspecLift.refOf(el));
  // The calendars shown before this step opened one: a calendar that shows after the click is the
  // field's, wherever the page put it; one that was already there elsewhere is not.
  let seen = null;
  const read = () => page.evaluate(([r, d, s]) => window.__viewspecLift.readCalendar(r, d, s), [ref, iso, seen]);
  const changed = (ms = 1500) => page.evaluate((t) => window.__viewspecLift.nextChange(t), ms).catch(() => true);
  const clickRef = async (r) => {
    const handle = await handleOf(r);
    if (!handle) throw new Error("choose_date: the calendar changed before the step could act on it; try again");
    await handle.click({ timeout: ACTION_TIMEOUT });
  };
  let info = await read();
  seen = info.visible || [];
  let openedBy = null; // What this step clicked to open the calendar, to close it again on failure.
  if (info.state === "closed" || activate) {
    await refuseIfBlocked(target, "choose_date");
    await target.click({ timeout: ACTION_TIMEOUT });
    await changed();
    info = await read();
    if (info.state === "open") openedBy = "field";
  }
  if (info.state === "closed") {
    const opener = await page.evaluate((r) => window.__viewspecLift.calendarOpener(r), ref);
    if (opener) {
      await clickRef(opener);
      await changed();
      info = await read();
      if (info.state === "open") openedBy = opener;
    }
  }
  if (info.state !== "open") throw new Error(`choose_date: no calendar opened for ${iso}`);
  try {
    return await pickDay(info, read, changed, clickRef, target, ref, iso);
  } catch (error) {
    // Leave the page as it was: close the calendar this step opened, so another field's calendar
    // is not mistaken for it later.
    await target.press("Escape", { timeout: ACTION_TIMEOUT }).catch(() => {});
    if (openedBy && openedBy !== "field" && (await read()).state === "open") await clickRef(openedBy).catch(() => {});
    throw error;
  }
}

async function pickDay(info, read, changed, clickRef, target, ref, iso) {
  const [year, month] = iso.split("-").map(Number);
  let usedLists = false;
  for (let step = 0; step < 240 && !info.target; step++) {
    if (info.monthList && info.yearList && !usedLists) {
      if (!info.yearList.years.includes(year)) throw new Error(`choose_date: the calendar offers no year ${year}`);
      const yearHandle = await handleOf(info.yearList.ref);
      if (!yearHandle) {
        // The calendar redrew itself since it was read (jQuery UI does, right after it opens): read it again.
        await changed(300);
        info = await read();
        continue;
      }
      await yearHandle.selectOption({ label: String(year) });
      // A calendar may redraw itself when the year changes (jQuery UI replaces its month list too),
      // so the month list is taken from a fresh reading.
      await changed(300);
      info = await read();
      const monthHandle = info.monthList ? await handleOf(info.monthList) : null;
      if (!monthHandle) {
        usedLists = true; // The arrows take it from here.
        continue;
      }
      await monthHandle.selectOption({ index: month - 1 });
      usedLists = true;
      await changed();
      info = await read();
      continue;
    }
    if (!info.shown) throw new Error("choose_date: cannot tell which month the calendar shows");
    // A calendar may show several months side by side: from info.shown to info.last.
    const last = info.last || info.shown;
    const ahead = (year - last.y) * 12 + (month - last.m);
    const behind = (year - info.shown.y) * 12 + (month - info.shown.m);
    if (ahead <= 0 && behind >= 0) throw new Error(`choose_date: the calendar shows the month, but no day for ${iso}`);
    const button = ahead > 0 ? info.next : info.prev;
    if (!button) throw new Error(`choose_date: the calendar has no ${ahead > 0 ? "next" : "previous"} month button`);
    const before = info.shown;
    await clickRef(button);
    await changed();
    info = await read();
    if (info.state !== "open" || !info.shown || (info.shown.y === before.y && info.shown.m === before.m)) {
      throw new Error("choose_date: the calendar did not move to another month");
    }
  }
  if (!info.target) throw new Error(`choose_date: could not reach ${iso} in the calendar`);
  if (info.target.disabled) throw new Error(`choose_date: ${iso} is not available in the calendar`);
  await clickRef(info.target.ref);
  await settle();
  const verified = await page.evaluate(([r, d]) => window.__viewspecLift.showsDate(r, d), [ref, iso]);
  return { verified, chosen: iso, calendar_ref: info.calendar_ref };
}

// Pick a date range: the start day, then the end day. ``end`` is the field that holds the end of a
// pair, or null for one field that holds the whole range. A range picker keeps its calendar open
// after the first day and waits for the second; otherwise the end field's own calendar is opened.
async function chooseDateRange(target, end, value) {
  const [startIso, endIso] = value.split("/");
  if (end) {
    const formats = await Promise.all([target, end].map((field, i) => field.evaluate(
      (el, iso) => window.top.__viewspecLift.dateFillValue(el, iso), i ? endIso : startIso)));
    if (formats.every(v => v !== null)) {
      const start = await fillTypedDate(target, startIso);
      if (start.verified !== true) return start;
      const finish = await fillTypedDate(end, endIso);
      const held = await target.evaluate((el, iso) => window.top.__viewspecLift.showsDate(window.top.__viewspecLift.refOf(el), iso), startIso);
      return {verified: held === false || finish.verified === false ? false : held === null || finish.verified === null ? null : true, chosen: value};
    }
  }
  const ref = await target.evaluate((el) => window.top.__viewspecLift.refOf(el));
  const endRef = end ? await end.evaluate((el) => window.top.__viewspecLift.refOf(el)) : ref;
  const endField = end || target;
  // The calendars shown before anything opened: the one still open after the start day is the
  // range picker, wherever the page put it (see chooseDate).
  let seen = null;
  const read = () => page.evaluate(([r, d, s]) => window.__viewspecLift.readCalendar(r, d, s), [endRef, endIso, seen]);
  const changed = (ms = 1500) => page.evaluate((t) => window.__viewspecLift.nextChange(t), ms).catch(() => true);
  const clickRef = async (r) => {
    const handle = await handleOf(r);
    if (!handle) throw new Error("choose_date_range: the calendar changed before the step could act on it; try again");
    await handle.click({ timeout: ACTION_TIMEOUT });
  };
  seen = (await read()).visible || [];
  const first = await chooseDate(target, startIso, Boolean(end));
  const info = await read();
  // A shared, still-open picker is already waiting for its second day. Clicking its end input
  // can reset the range. Require explicit end-field ownership of the picker used for the start;
  // proximity to an independent field's calendar is insufficient to keep clicking in it.
  // Some range widgets fill both endpoints only after the second day; verify the pair below.
  const shared = info.state === "open" && info.owned && info.calendar_ref === first.calendar_ref;
  if (info.state === "open" && (!end || shared)) {
    try {
      await pickDay(info, read, changed, clickRef, endField, endRef, endIso);
    } catch (error) {
      await endField.press("Escape", { timeout: ACTION_TIMEOUT }).catch(() => {});
      throw error;
    }
  } else if (end) {
    await chooseDate(end, endIso, true);
  } else {
    throw new Error(`choose_date_range: the calendar closed after ${startIso}, before the end could be picked`);
  }
  const verified = end
    ? await page.evaluate(([a, b, s, e]) => window.__viewspecLift.showsDate(a, s) && window.__viewspecLift.showsDate(b, e), [ref, endRef, startIso, endIso])
    : await page.evaluate(([r, s, e]) => window.__viewspecLift.showsRange(r, s, e), [ref, startIso, endIso]);
  return { verified, chosen: value };
}

// A file name the page cannot turn into a path: no folders, no control characters, no leading dot.
function safeFileName(suggested) {
  const base = String(suggested || "").split(/[\\/]/).pop() || "";
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^[.\s]+/, "").trim();
  if (!clean) return "download";
  if (clean.length <= 200) return clean;
  const ext = path.extname(clean).slice(0, 20);
  return clean.slice(0, 200 - ext.length) + ext;
}

// A path in the download folder that holds no file yet: "name.pdf", then "name (1).pdf", ...
function freePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 0; n < 1000; n++) {
    const candidate = path.join(dir, n === 0 ? name : `${stem} (${n})${ext}`);
    if (!path.resolve(candidate).startsWith(dir + path.sep)) break;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`download: no free file name for ${name} in the download folder`);
}

// Click the control, wait for the download it starts, and save it in the download folder.
async function download(target) {
  if (!downloadDir) throw new Error("download: this session has no download folder");
  expectingDownload = true;
  let item;
  try {
    [item] = await Promise.all([
      page.waitForEvent("download", { timeout: DOWNLOAD_START_TIMEOUT }),
      target.click({ timeout: ACTION_TIMEOUT }),
    ]);
  } catch (error) {
    throw new Error("download: no download started when the control was clicked");
  } finally {
    expectingDownload = false;
  }
  const failure = await item.failure();
  if (failure) throw new Error(`download: the download failed (${failure})`);
  const file = freePath(downloadDir, safeFileName(item.suggestedFilename()));
  await item.saveAs(file);
  await item.delete().catch(() => {});
  const bytes = fs.statSync(file).size;
  if (bytes > MAX_DOWNLOAD_BYTES) {
    fs.unlinkSync(file);
    throw new Error(`download: ${path.basename(file)} is larger than 50 MB, so it was not kept`);
  }
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const name = path.basename(file);
  return {
    verified: true, // Saved, whole, in the download folder.
    chosen: name,
    download: { file: name, path: file, bytes, sha256, suggested: item.suggestedFilename(), url: item.url() },
  };
}

// The downloads that steps other than "download" started: not saved, only named.
async function dropStrayDownloads() {
  const names = [];
  for (const item of strayDownloads) {
    names.push(item.suggestedFilename());
    await item.cancel().catch(() => {});
    await item.delete().catch(() => {});
  }
  strayDownloads = [];
  return names;
}

// Give files to a file input, or to the file chooser that a button opens (its file input is often
// hidden). A chooser's accept and multiple are checked here; a file input's were checked when the
// step was planned. Returns the names the input holds afterwards.
async function upload(target, files) {
  const payload = (files || []).map((f) => ({ name: f.name, mimeType: f.mime_type, buffer: Buffer.from(f.data_b64, "base64") }));
  const isInput = await target.evaluate((el) => el.tagName === "INPUT" && el.type === "file");
  let input = target;
  if (isInput) {
    await target.setInputFiles(payload, { timeout: ACTION_TIMEOUT });
  } else {
    let chooser;
    try {
      [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: ACTION_TIMEOUT }),
        target.click({ timeout: ACTION_TIMEOUT }),
      ]);
    } catch (error) {
      throw new Error("upload: the control did not open a file chooser");
    }
    input = chooser.element();
    if (!chooser.isMultiple() && payload.length > 1) {
      throw new Error(`upload: the file chooser takes one file, not ${payload.length}`);
    }
    const accept = await input.evaluate((el) => el.getAttribute("accept") || "");
    for (const file of payload) {
      const ok = await page.evaluate(
        ([a, n, t]) => window.__viewspecLift.acceptsFile(a, n, t),
        [accept, file.name, file.mimeType],
      );
      if (!ok) throw new Error(`upload: ${file.name} (${file.mimeType}) is not a type the chooser accepts (${accept})`);
    }
    await chooser.setFiles(payload, { timeout: ACTION_TIMEOUT });
  }
  await settle();
  const names = await input.evaluate((el) => [...(el.files || [])].map((f) => f.name));
  return { verified: JSON.stringify(names) === JSON.stringify(payload.map((f) => f.name)), chosen: names.join(", ") };
}

// Run a step that the bridge drives through the page's own widgets (a list it opens and types in,
// a calendar it pages through, a scroll it waits on). What those widgets say on the way and take
// back again is how the step works, not the page's answer, so the notes of it are marked as asides
// (see the recorder in lift_inpage.js). A message that is still on the page afterwards is reported
// like any other.
async function asAside(run) {
  const from = await page.evaluate(() => window.__viewspecLift.noteSeq()).catch(() => null);
  try {
    return await run();
  } finally {
    if (from !== null) await page.evaluate((seq) => window.__viewspecLift.asideSince(seq), from).catch(() => {});
  }
}

function requireObservation(navigationId) {
  if (!Number.isInteger(navigationId) || navigationId !== mainNavigations) {
    throw new Error("stale-view: the page navigated or changed route since this view; observe it and plan again");
  }
}

async function act({
  op, ref, locator: spec, end_ref: endRef, end_locator: endSpec, value, values, files,
  wait_ms: waitMs = 2500, navigation_id: navigationId, form_submit: formSubmit = false, readiness_timeout_ms: readinessTimeout = 5000,
}) {
  // A surviving DOM node and an identical name do not identify the same product on another route.
  // Check every step here, including form steps and scrolling, rather than once per Python plan.
  requireObservation(navigationId);
  const submitReadiness = formSubmit ? await prepareSubmit(navigationId, readinessTimeout) : null;
  if (op === "scroll" && !ref && !spec) {
    const result = await asAside(() => scroll(null, value, waitMs));
    return { resolved_by: "page", verified: null, chosen: null, navigated: false, url: page.url(), scroll: result };
  }
  const { target, resolvedBy } = submitReadiness || await resolveTarget(ref, spec);
  if (formRun && !formSubmit) await target.evaluate(el => window.top.__viewspecLift.touchForm(el));
  if (op === "click") {
    const destination = await target.evaluate((el) => {
      const anchor = el.closest("a[href],area[href]");
      if (!anchor || (anchor.hasAttribute("download") && anchor.protocol === "blob:")) return null;
      return /^https?:$/.test(anchor.protocol) ? null : anchor.href;
    });
    if (destination !== null) {
      navigations.push({ url: destination, reason: "only HTTP and HTTPS document links can be opened" });
      throw new Error("boundary: only HTTP and HTTPS document links can be opened");
    }
  }
  await refuseIfBlocked(target, op);
  // Forget earlier refusals, and mark where the page is, to tell afterwards what this step made it do.
  const mutationMark = await page
    .evaluate(() => (window.__viewspecLift.takeInvalid(), window.__viewspecLift.mutationCount()))
    .catch(() => null);
  const writeMark = writes.length;
  const passedMark = passedWrites.length;
  const requestMark = activity.sequence;
  const eventMark = eventSeq;
  const tabMark = tabRequests;
  // Resolving and scrolling can yield to page code. Refuse if it changed routes in the meantime.
  requireObservation(navigationId);
  const navigationsBefore = mainNavigations;
  const urlBefore = page.url();
  let verified = null;
  let editorInputAttempted = false;
  let chosen = null;
  let selection = null;
  let saved = null;
  strayDownloads = [];
  const requestsBefore = navigationRequests;
  const options = { timeout: formSubmit ? Math.max(1, submitReadiness.deadline - performance.now()) : ACTION_TIMEOUT };
  let contract = null;
  let stopped = null;
  if (formSubmit) {
    const remaining = submitReadiness.deadline - performance.now();
    if (remaining <= 0) throw new Error("form-pending: readiness budget expired before activation; submission withheld");
    const fields = await target.evaluate((el, ms) => window.top.__viewspecLift.armForm(el, ms), remaining);
    contract = {fields, submission: "attempted", readiness: submitReadiness.readiness};
    formRun.progress = {fields, submission: "attempted", preparation: {version: 1, phase: "activating",
      activation: "unknown", reason_code: "document_unavailable", native_submissions: null, prevented_submissions: null}};
    if (fields.some(f => f.status !== "matched")) stopped = fields;
  }
  try {
    if (stopped) {
      // No dispatch: retain the same response journal and cleanup path as an event-time refusal.
    } else if (op === "click") {
      await target.click(options);
    } else if (op === "edit") {
      const operation = value.operations[0];
      await target.evaluate((el, args) => window.top.__viewspecEditor.prepare(el, args.revision, args.operation),
        {revision: value.base_revision, operation});
      try {
        await target.focus(options);
        requireObservation(navigationId);
        await refuseIfBlocked(target, op);
        await target.evaluate(el => {
          window.top.__viewspecEditor.caret(el);
          window.top.__viewspecEditor.guard(el);
        });
        requireObservation(navigationId);
        if (operation.op === "append_paragraph") {
          editorInputAttempted = true;
          await target.press("Enter", options);
          const ready = await target.evaluate(el => window.top.__viewspecEditor.afterParagraph(el));
          if (ready) {
            requireObservation(navigationId);
            await page.keyboard.insertText(operation.text);
          }
        } else if (operation.op === "replace_block_text") {
          // A scoped native selection preserves the heading/paragraph container and its siblings.
          // An empty block can contain a selected filler BR: deleting that would merge/remove it.
          if (await target.evaluate(el => window.top.__viewspecEditor.needsInput(el))) {
            editorInputAttempted = true;
            if (operation.text) await page.keyboard.insertText(operation.text);
            else await target.press("Backspace", options);
          }
        } else {
          editorInputAttempted = true;
          await target.fill(operation.text, options);
        }
        verified = await target.evaluate(el => window.top.__viewspecEditor.verify(el));
      } finally {
        await target.evaluate(el => window.top.__viewspecEditor.cleanup(el)).catch(() => null);
      }
    } else if (op === "fill") {
      if (await target.evaluate(el => window.top.__viewspecEditor.host(el)))
        throw new Error("editor: use a typed edit from the current editor contract");
      const supported = await target.evaluate(el => el.type !== "color" ||
        (!el.hasAttribute("alpha") && (!el.hasAttribute("colorspace") || el.getAttribute("colorspace") === "limited-srgb")));
      if (!supported) throw new Error("form-unknown: this color control requires an unsupported alpha or color space contract");
      await target.fill(value, options);
      verified = await target.evaluate((el, v) => window.top.__viewspecLift.hasValue(el, v), value);
    } else if (op === "check" || op === "uncheck") {
      await (op === "check" ? target.check(options) : target.uncheck(options));
      verified = (await target.evaluate((el) => window.top.__viewspecLift.isChecked(el))) === (op === "check");
    } else if (op === "select") {
      await target.selectOption(values, options);
      verified = await target.evaluate((el, v) => window.top.__viewspecLift.hasSelected(el, v), values);
    } else if (op === "choose" || op === "choose_set") {
      ({ verified, chosen, selection } = await asAside(() => choose(target, value, spec, navigationId, op === "choose_set" ? values : null)));
    } else if (op === "upload") {
      ({ verified, chosen } = await upload(target, files));
    } else if (op === "download") {
      ({ verified, chosen, download: saved } = await download(target));
    } else if (op === "choose_date") {
      ({ verified, chosen } = await asAside(() => chooseDate(target, value)));
    } else if (op === "choose_date_range") {
      const end = endRef || endSpec ? (await resolveTarget(endRef, endSpec)).target : null;
      ({ verified, chosen } = await asAside(() => chooseDateRange(target, end, value)));
    } else if (op === "scroll") {
      const liveRef = await target.evaluate((el) => window.top.__viewspecLift.refOf(el));
      const result = await asAside(() => scroll(liveRef, value, waitMs));
      return { resolved_by: resolvedBy, verified: null, chosen: null, navigated: false, url: page.url(), scroll: result };
    } else if (op === "submit") {
      await target.evaluate(form => form.ownerDocument.defaultView.HTMLFormElement.prototype.requestSubmit.call(form));
    } else {
      throw new Error(`unknown op ${op}`);
    }
  } catch (error) {
    if (formSubmit) await page.evaluate(() => window.__viewspecLift.disarmForm()).catch(() => null);
    if (op === "edit" && editorInputAttempted) {
      // A late route/target error must not look like a refusal before input. The page may autosave.
      throw new Error("editor: the edit was interrupted after input may have started; observe before retrying");
    }
    // An error the step raised on purpose ("download: no download started") stands. Anything else
    // that broke after the page loaded a new document (a click that submits a search) broke because
    // the in-page library the step was using is gone: say that, not what failed inside.
    const text = String(error.message || "");
    const deliberate =
      /^(choose|choose_date|choose_date_range|upload|download|editor|drift|stale|stale-view|ambiguous|blocked|navigated):/.test(text);
    if (mainNavigations !== navigationsBefore && !deliberate) {
      throw new Error(`navigated: the page loaded a new document during ${op}, before the step finished; observe it and plan again`);
    }
    // Playwright waited for the pointer to reach the control and gave up: its log names what took
    // the click instead (something small that refuseIfBlocked does not count as a cover).
    const taker = deliberate ? null : /-\s*(<[^\n]*?)\s+intercepts pointer events/.exec(text);
    if (taker) throw new Error(`blocked: the pointer cannot reach the control; ${taker[1].slice(0, 120)} is over it`);
    throw error;
  }
  if (formSubmit && !stopped) formRun.progress.preparation.activation = "dispatched";
  try {
    await settle();
    // Read state after handlers and bounded settling, not immediately after dispatch.
    if (mainNavigations === navigationsBefore && !stopped) {
      if (op === "edit") verified = await target.evaluate(el => window.top.__viewspecEditor.verify(el));
      if (op === "fill") verified = await target.evaluate((el, v) => window.top.__viewspecLift.hasValue(el, v), value);
      if (op === "check" || op === "uncheck") verified = await target.evaluate((el, desired) =>
        window.top.__viewspecLift.isChecked(el) === desired, op === "check");
      if (op === "select") verified = await target.evaluate((el, v) => window.top.__viewspecLift.hasSelected(el, v), values);
      if ((op === "choose" || op === "choose_set") && verified === true) {
        await target.evaluate((el, args) => window.top.__viewspecLift.acceptFormChoice(
          window.top.__viewspecLift.refOf(el), args.chosen, args.selected), {chosen, selected: selection?.selected});
      }
    }
  } finally {
    if (op === "edit") await target.evaluate(el => window.top.__viewspecEditor.clear(el)).catch(() => null);
    if (formSubmit) stopped ||= await page.evaluate(() => window.__viewspecLift.disarmForm()).catch(() => null);
  }
  if (stopped) {
    contract = {fields: stopped, submission: "withheld"};
    verified = stopped.some(f => f.status === "mismatch") ? false : null;
  }
  // A click or submit the browser refused: the fields that failed their constraints, and why. On a
  // new page the library is gone, and the form was sent, so there is nothing to report.
  const invalid =
    op === "click" || op === "submit" ? await page.evaluate(() => window.__viewspecLift.takeInvalid()).catch(() => []) : [];
  // What the page did in answer. On a new document the count began again, so it says nothing.
  const mutationsNow = await page.evaluate(() => window.__viewspecLift.mutationCount()).catch(() => null);
  const sameDocument = mutationMark !== null && mutationsNow !== null && mutationsNow.doc === mutationMark.doc;
  const reaction = {
    mutations: sameDocument ? mutationsNow.mutations - mutationMark.mutations : null,
    requests: activity.sequence - requestMark,
    pending: [...activity.pending.values()].filter((seq) => seq > requestMark).length,
  };
  const opened = popups.filter((item) => item.seq > eventMark);
  await tabRequestsChecked(tabMark + opened.filter((item) => /^https?:/i.test(item.url)).length);
  const noPage = navigationRequests !== requestsBefore && mainNavigations === navigationsBefore;
  if (op !== "download" && noPage && !strayDownloads.length) {
    // The step asked for a page that never loaded: often a file that downloads instead. Its
    // download event comes a moment after the page went idle, so wait for it, briefly.
    await page.waitForEvent("download", { timeout: 1500 }).catch(() => {});
  }
  return {
    resolved_by: resolvedBy,
    contract,
    verified,
    chosen,
    selection,
    download: saved,
    unsaved_downloads: await dropStrayDownloads(),
    invalid,
    reaction,
    dialogs: dialogs.filter((item) => item.seq > eventMark),
    opened,
    mutation_mark: mutationMark ? mutationMark.mutations : null,
    request_mark: requestMark,
    writes: [...writes.slice(writeMark), ...passedWrites.slice(passedMark)].map(
      ({ method, url, state }) => ({ method, url, state })
    ),
    navigated: mainNavigations !== navigationsBefore,
    url_before: urlBefore,
    url: page.url(),
  };
}

// Wait for the next change: a DOM change anywhere in the composed tree, a field that holds
// something else, or a navigation. A change the page made since the last snapshot counts: the caller
// read the page, did not find what it waits for, and only then began to wait. Returns
// { reason: "mutation" | "navigation" | "timeout" }. The caller reads the page again and decides
// whether the change is the one it waits for.
async function waitChange({ timeout_ms: timeoutMs = 5000 }) {
  const limit = Math.max(0, Math.min(Number(timeoutMs) || 0, 30000));
  await ensureLibrary();
  const navigation = page
    .waitForEvent("framenavigated", { predicate: (frame) => frame === page.mainFrame(), timeout: limit + 50 })
    .then(() => "navigation")
    .catch(() => "timeout");
  const mutation = page
    .evaluate((ms) => window.__viewspecLift.nextChange(ms, true, true), limit)
    .then((changed) => (changed ? "mutation" : "timeout"))
    .catch(() => "navigation"); // The page went away while it was being watched.
  const reason = await Promise.race([navigation, mutation]);
  if (reason === "navigation") await settle();
  return { reason };
}

async function confirm({ items }) {
  await ensureLibrary();
  const results = {};
  for (const item of items) {
    const locator = buildLocator(item.locator);
    results[item.key] = locator ? await uniqueAndSame(locator, item.ref) : false;
  }
  return results;
}

const COMMANDS = {
  feedback_begin: async ({bindings, doc_id: docId, navigation_id: navigationId}) => {
    await ensureLibrary();
    requireObservation(navigationId);
    await requireReading(docId, navigationId);
    return {request_mark: activity.sequence, write_mark: writes.length, passed_mark: passedWrites.length, epoch: activity.epoch,
      navigation: feedbackNavigations,
      samples: await page.evaluate(bs => bs.map(b => window.__viewspecLift.feedbackSample(b)), bindings)};
  },
  feedback_read: async ({bindings, mark, through}) => {
    await ensureLibrary();
    const navigation = feedbackNavigations;
    let samples = navigation === mark.navigation
      ? await page.evaluate(bs => bs.map(b => window.__viewspecLift.feedbackSample(b)), bindings)
      : bindings.map(() => ({state: "scope_changed"}));
    if (navigation !== feedbackNavigations) samples = bindings.map(() => ({state: "scope_changed"}));
    const sameEpoch = mark.epoch === activity.epoch;
    const dispositions = (sameEpoch ? [...writes.slice(mark.write_mark, through?.write_mark), ...passedWrites.slice(mark.passed_mark, through?.passed_mark)] : [])
      .map(({method, url, state}) => ({method, url, state}));
    return {samples, transport: sameEpoch ? activity.since(mark.request_mark, through?.request_mark ?? activity.sequence) : {association: "temporal", truncated: true, requests: []},
      dispositions, revision: activity.revision};
  },
  feedback_wait: async ({revision, timeout_ms: timeoutMs = 100}) => {
    // Network lifecycle events wake immediately; property/DOM changes have a bounded fallback.
    // The caller rechecks its original condition and deadline, never dispatches an action.
    return activity.wait(() => activity.revision !== revision, Math.min(100, Math.max(0, timeoutMs)));
  },
  read_ready: async () => {
    await landing;
    await page.waitForLoadState("domcontentloaded", {timeout: 1000}).catch(() => {});
    return {};
  },
  begin_form: async ({fields, scope, navigation_id: navigationId}) => {
    requireObservation(navigationId);
    await ensureLibrary();
    requireObservation(navigationId);
    formBackgroundStreams = activity.streams();
    formRun = {writeMark: writes.length, passedMark: passedWrites.length, progress: {fields: fields.map((_, i) => ({index: i + 1, status: "unknown"})),
      submission: scope.requested ? "withheld" : "not_requested",
      preparation: {version: 1, phase: "preparing", activation: "not_dispatched", reason_code: "document_unavailable", native_submissions: 0, prevented_submissions: 0}}};
    return page.evaluate(({fields, scope}) => {
      const lift = window.__viewspecLift;
      const result = lift.beginForm(fields, scope);
      return {fields: result, valid: lift.formStatus().valid};
    }, {fields, scope});
  },
  check_form: async ({navigation_id: navigationId, finalize = false, wait_ready: waitReady = false, timeout_ms: timeoutMs = 0}) => {
    requireObservation(navigationId);
    if (finalize) { await page.evaluate(() => window.__viewspecLift.finalizeForm()); await settle(); }
    if (waitReady) {
      if (timeoutMs <= 0) throw new Error("form-pending: dialog preparation budget expired; Save was not activated");
      const ready = await activity.wait(async () => {
        requireObservation(navigationId);
        const status = await page.evaluate(() => window.__viewspecLift.formStatus());
        if (!status.valid) throw new Error("form-unknown: the observed dialog scope changed during preparation");
        return !status.busy && activity.blockers(formBackgroundStreams).length === 0;
      }, Math.max(0, timeoutMs));
      if (ready.state !== "ready") throw new Error("form-pending: dialog preparation remains pending; Save was not activated");
    }
    requireObservation(navigationId);
    return {fields: await page.evaluate(() => window.__viewspecLift.checkForm())};
  },
  form_progress: formProgress,
  clear_form: async () => {
    formBackgroundStreams = null;
    formRun = null;
    await page.evaluate(() => window.__viewspecLift?.clearForm()).catch(() => {});
    return {};
  },
  confirm,
  wait_change: waitChange,
  open,
  snapshot,
  locate,
  targets,
  act,
  aria: async () => ({ aria: await page.locator("body").ariaSnapshot() }),
  reload: async () => {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await settle({navigation: true});
    return { url: page.url() };
  },
  writes: async () => ({ writes, passed_writes: passedWrites, navigations, dialogs, popups, refusals }),
  // Which of these addresses the gate takes for this computer or a private network.
  private: async ({ addresses }) => ({ private: addresses.filter((address) => isPrivate(address)) }),
  document: async () => {
    await ensureLibrary();
    return { doc_id: await page.evaluate(() => window.__viewspecLift.docId), url: page.url() };
  },
  storage_state: async () => page.context().storageState(),
  close: async () => {
    if (browser) await browser.close();
    browser = null;
    page = null;
    return {};
  },
};

const lines = readline.createInterface({ input: process.stdin });
let queue = Promise.resolve();
lines.on("line", (line) => {
  queue = queue.then(async () => {
    let request = {};
    try {
      request = JSON.parse(line);
      const command = COMMANDS[request.cmd];
      if (!command) throw new Error(`unknown command ${request.cmd}`);
      const needsPage = !["open", "close", "private"].includes(request.cmd);
      if (needsPage && (!page || !policyInstalled)) throw new Error("no page is open");
      const result = await command(request);
      process.stdout.write(JSON.stringify({ id: request.id, ok: true, result }) + "\n");
      if (request.cmd === "close") process.exit(0);
    } catch (error) {
      const message = String(error && error.message ? error.message : error).split("\n")[0];
      process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: message, selection: error.selection || null }) + "\n");
    }
  });
});
lines.on("close", async () => {
  await queue;
  if (browser) await browser.close();
  process.exit(0);
});
