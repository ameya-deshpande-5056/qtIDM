"use strict";

// The page a declarativeNetRequest redirect sends a file navigation to.
//
// The URL arrives in the query string as `?src=<original url>`, inserted by the
// rule's regexSubstitution. It is read as one raw value, not with
// URLSearchParams, because a query-based download URL contains `&` and that
// would split it.
//
// Behaviour:
//   * the service worker accepts the URL -> qtIDM owns the transfer, the page
//     shows the result and no browser download exists;
//   * the service worker declines or fails -> the URL goes back to the browser
//     after a higher-priority allow rule is added, so the rule cannot catch it
//     again and loop.
const stateNode = typeof document !== "undefined" ? document.getElementById("state") : null;
const detailNode = typeof document !== "undefined" ? document.getElementById("detail") : null;

function setState(title, detail, isError) {
  if (stateNode) {
    stateNode.textContent = title;
    stateNode.classList.toggle("error", !!isError);
  }
  if (detailNode) detailNode.textContent = detail || "";
}

function targetFromLocation(search) {
  const value = typeof search === "string" ? search : "";
  const raw = value.startsWith("?src=") ? value.slice(5) : "";
  if (/^https?:/i.test(raw)) return raw;
  try {
    const decoded = decodeURIComponent(raw);
    if (/^https?:/i.test(decoded)) return decoded;
  } catch (_) {}
  return "";
}

// Last-resort loop guard: if this exact URL already reached this page in this
// tab a moment ago, do not route it again.
function seenRecently(url) {
  try {
    const key = "qtidm-handoff-seen";
    const now = Date.now();
    const stored = JSON.parse(sessionStorage.getItem(key) || "{}");
    const previous = Number(stored[url] || 0);
    stored[url] = now;
    const keys = Object.keys(stored);
    if (keys.length > 20) delete stored[keys[0]];
    sessionStorage.setItem(key, JSON.stringify(stored));
    return previous > 0 && now - previous < 5000;
  } catch (_) {
    return false;
  }
}

async function giveBack(url) {
  try {
    await chrome.runtime.sendMessage({ type: "allowNavigation", url });
  } catch (_) {}
  setState("Left to the browser", url);
  location.replace(url);
}

async function run() {
  const url = targetFromLocation(location.search);
  if (!url) {
    setState("Nothing to route", "The address does not contain an HTTP or HTTPS download.", true);
    return;
  }
  if (seenRecently(url)) {
    await giveBack(url);
    return;
  }
  let reply = null;
  try {
    reply = await chrome.runtime.sendMessage({ type: "navigationIntent", url });
  } catch (_) {
    reply = null;
  }
  if (reply && reply.handled === true) {
    setState("Sent to qtIDM", url);
    return;
  }
  if (reply && reply.ok === true) {
    setState("Left to the browser", url);
    location.replace(url);
    return;
  }
  await giveBack(url);
}

run();
