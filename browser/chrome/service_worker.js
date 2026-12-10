const hostName = "io.qtidm.native";
// Native messaging protocol version. Bump it whenever a message shape changes
// in a way the native host must understand; the host rejects unknown versions
// instead of silently misreading a request.
const PROTOCOL_VERSION = 2;
const mediaKey = (tabId) => `qtidm-media-${tabId}`;
const settingsKey = "qtidm-settings";
const captureStorage = chrome.storage.session || chrome.storage.local;
const requestHeadersById = new Map();
const requestHeadersByUrl = new Map();
const responseFilenamesByUrl = new Map();
const mediaWriteQueues = new Map();
const modifierByTab = new Map();
let nativePort = null;
let nativeSequence = 0;
let swStreamSequence = 0;
const nativePending = new Map();
const defaultSettings = {
  interceptDownloads: true,
  // Route a GET navigation that ends in a file type through the extension
  // before any response exists, so the browser never creates the download.
  interceptNavigations: true,
  captureMedia: true,
  excludedHosts: "",
  excludedPatterns: "",
  excludedExtensions: "",
  includedExtensions: "",
  minDownloadBytes: 0,
  pauseInterception: false,
  bypassWhenModifier: true,
  // Chrome cannot stop a server-driven download before it registers it, so that
  // case is left to the browser unless the user opts in to the post-start
  // fallback. This is off by default because cancelling a browser download is
  // not direct interception.
  captureAfterStart: false
};

// ---------------------------------------------------------------------------
// Download interception state.
//
// Chrome always creates a DownloadItem before an extension can observe it.
// Manifest V3 has no "onBeforeDownload" hook, and blocking webRequest is
// reserved for policy-installed extensions, so chrome.downloads.onCreated is
// the earliest supported observation point for this browser.
//
// Two properties of that event make a naive listener unsafe:
//   * Chrome replays already recorded downloads through onCreated when the
//     browser launches, including items whose state is "complete" or
//     "interrupted" (chromium issue 451089037). Those are not new downloads.
//   * The MV3 worker is stopped when idle, so anything held only in memory is
//     lost and one event can be handled twice.
//
// Every decision below therefore uses bounded, persisted state held in
// chrome.storage.session, which Chrome clears when the browser exits. That is
// what scopes the gate to one browser session and makes restarts safe.
// ---------------------------------------------------------------------------
const sessionStorage = chrome.storage.session || chrome.storage.local;
const SESSION_KEY = "qtidm-session";
const SEEN_KEY = "qtidm-seen";
const OWN_KEY = "qtidm-own";
const PENDING_KEY = "qtidm-pending";
const MAX_SEEN_IDS = 500;
const MAX_OWN_ENTRIES = 200;
const OWN_URL_TTL_MS = 120000;
const PENDING_TTL_MS = 120000;
// A download that started before the browser session began was restored from
// history, not started by the user now. The margin absorbs clock granularity.
const HISTORY_MARGIN_MS = 2000;

let sessionInfo = null;
let stateLoaded = false;
let stateLoadPromise = null;
const seenIds = new Set();
const ownIds = new Set();
const ownUrls = new Map();
const pendingUrls = new Map();
// Synchronous claim for an event that is still being decided. Two events for
// one download can be queued in the same task, and both would otherwise pass
// the asynchronous gate before either of them marks the download as handled.
const reservations = new Set();

function downloadKey(url) {
  try {
    const parsed = new URL(String(url));
    parsed.hash = "";
    return parsed.href;
  } catch (_) {
    return String(url || "");
  }
}

async function loadState() {
  if (stateLoaded) return;
  if (!stateLoadPromise) {
    stateLoadPromise = (async () => {
      const stored = await sessionStorage.get([SESSION_KEY, SEEN_KEY, OWN_KEY, PENDING_KEY]);
      const now = Date.now();
      let info = stored[SESSION_KEY];
      if (!info || typeof info.startedAt !== "number") {
        info = { id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`, startedAt: now };
        await sessionStorage.set({ [SESSION_KEY]: info });
      }
      sessionInfo = info;
      for (const id of stored[SEEN_KEY] || []) seenIds.add(Number(id));
      const own = stored[OWN_KEY] || {};
      for (const id of own.ids || []) ownIds.add(Number(id));
      for (const [key, expiresAt] of Object.entries(own.urls || {})) {
        if (Number(expiresAt) > now) ownUrls.set(key, Number(expiresAt));
      }
      for (const [key, expiresAt] of Object.entries(stored[PENDING_KEY] || {})) {
        if (Number(expiresAt) > now) pendingUrls.set(key, Number(expiresAt));
      }
      stateLoaded = true;
    })();
    stateLoadPromise.catch(() => { stateLoadPromise = null; });
  }
  return stateLoadPromise;
}

function pruneSet(values, limit) {
  while (values.size > limit) values.delete(values.values().next().value);
}

async function persistSeen() {
  pruneSet(seenIds, MAX_SEEN_IDS);
  try { await sessionStorage.set({ [SEEN_KEY]: [...seenIds] }); } catch (_) {}
}

async function persistOwn() {
  const now = Date.now();
  for (const [key, expiresAt] of ownUrls) if (expiresAt <= now) ownUrls.delete(key);
  pruneSet(ownIds, MAX_OWN_ENTRIES);
  while (ownUrls.size > MAX_OWN_ENTRIES) ownUrls.delete(ownUrls.keys().next().value);
  try {
    await sessionStorage.set({ [OWN_KEY]: { ids: [...ownIds], urls: Object.fromEntries(ownUrls) } });
  } catch (_) {}
}

async function persistPending() {
  const now = Date.now();
  for (const [key, expiresAt] of pendingUrls) if (expiresAt <= now) pendingUrls.delete(key);
  try { await sessionStorage.set({ [PENDING_KEY]: Object.fromEntries(pendingUrls) }); } catch (_) {}
}

// Runs on install and on every update. A new extension run must not inherit the
// decisions of the previous one, so every replay guard, give-back marker and
// cache is dropped, and the navigation rules are rebuilt from the stored
// settings. Only the settings themselves are kept.
async function clearExtensionState() {
  stateLoaded = false;
  stateLoadPromise = null;
  sessionInfo = null;
  seenIds.clear();
  ownIds.clear();
  ownUrls.clear();
  pendingUrls.clear();
  reservations.clear();
  requestHeadersById.clear();
  requestHeadersByUrl.clear();
  responseFilenamesByUrl.clear();
  mediaWriteQueues.clear();
  modifierByTab.clear();
  navAllowRules.clear();
  navAllowLoaded = false;
  try {
    await sessionStorage.remove([SESSION_KEY, SEEN_KEY, OWN_KEY, PENDING_KEY, NAV_ALLOW_KEY]);
  } catch (_) {}
  await syncNavigationRules().catch(() => {});
}

// Returns an empty string when the item is a new download this browser session
// should consider, or a reason string when the item must be left to the browser.
async function downloadGateReason(item) {
  if (!item || typeof item.id !== "number") return "invalid-item";
  const url = item.finalUrl || item.url || "";
  if (!/^https?:/i.test(url)) return "unsupported-scheme";
  // Downloads that this extension created itself (a restore after a refused
  // request) must never be intercepted again, or every failure would loop.
  if (item.byExtensionId && item.byExtensionId === chrome.runtime.id) return "own-download";
  // A restored item arrives with its recorded state. Anything that is not in
  // progress cannot be a new request: completed and cancelled downloads are
  // final, and an interrupted one belongs to the browser.
  if (typeof item.state === "string" && item.state !== "in_progress") return "not-in-progress";
  // A persisted row also keeps the reason it stopped. Chrome stores a cancelled
  // download as interrupted with error USER_CANCELED, while a download that is
  // starting now has no error yet. This is a second, independent signal.
  if (typeof item.error === "string" && item.error) return "restored-error";
  await loadState();
  if (ownIds.has(item.id)) return "own-download";
  const key = downloadKey(url);
  const ownUntil = ownUrls.get(key);
  if (ownUntil) {
    if (ownUntil > Date.now()) return "own-restore";
    ownUrls.delete(key);
  }
  if (seenIds.has(item.id)) return "already-handled";
  const startTime = Number(item.startTime);
  if (Number.isFinite(startTime) && startTime > 0
      && startTime < sessionInfo.startedAt - HISTORY_MARGIN_MS) {
    return "historical";
  }
  const pendingUntil = pendingUrls.get(key);
  if (pendingUntil && pendingUntil > Date.now()) return "duplicate";
  return "";
}

async function rememberHandled(item) {
  await loadState();
  seenIds.add(item.id);
  await persistSeen();
}

function nativeRequest(message) {
  // Keeping a port open lets the host retain its D-Bus session and avoids a
  // process launch for every download.  The fallback keeps the module usable
  // in harnesses and browsers that only expose one-shot native messaging.
  if (typeof chrome.runtime.connectNative !== "function") {
    return chrome.runtime.sendNativeMessage(hostName, { protocol: PROTOCOL_VERSION, ...message });
  }
  if (!nativePort) {
    nativePort = chrome.runtime.connectNative(hostName);
    nativePort.onMessage.addListener((reply) => {
      const pending = nativePending.get(reply?.id);
      if (!pending) return;
      nativePending.delete(reply.id);
      pending.resolve(reply);
    });
    nativePort.onDisconnect.addListener(() => {
      const error = new Error(chrome.runtime.lastError?.message || "qtIDM native host disconnected.");
      for (const { reject } of nativePending.values()) reject(error);
      nativePending.clear();
      nativePort = null;
    });
  }
  return new Promise((resolve, reject) => {
    const id = ++nativeSequence;
    nativePending.set(id, { resolve, reject });
    try { nativePort.postMessage({ protocol: PROTOCOL_VERSION, ...message, id }); }
    catch (error) { nativePending.delete(id); reject(error); }
  });
}

async function settings() {
  return { ...defaultSettings, ...(await chrome.storage.local.get(settingsKey))[settingsKey] };
}

function splitRules(value) {
  return String(value || "").split(/[\s,;]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function splitLines(value) {
  return String(value || "").split(/\r?\n+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Wildcard URL patterns: "*" matches any run of characters and a bare host/path
// such as "example.com/files/*" also matches every scheme.
function matchesUrlPattern(url, patterns) {
  const target = String(url || "").toLowerCase();
  return splitLines(patterns).some((rule) => {
    if (!rule) return false;
    const pattern = rule.includes("://") ? rule : `*://${rule}`;
    const source = pattern.split("*").map(escapeRegExp).join(".*");
    try {
      return new RegExp(`^${source}$`).test(target);
    } catch (_) {
      return false;
    }
  });
}

function isExcluded(url, value) {
  try {
    const parsed = new URL(url);
    let host = parsed.hostname.toLowerCase();
    let pathnameForExt = parsed.pathname;
    if (parsed.protocol === "blob:") {
      try {
        const inner = new URL(parsed.pathname);
        host = inner.hostname.toLowerCase();
        pathnameForExt = inner.pathname;
      } catch (_) {}
    }
    const hostMatch = splitRules(value.excludedHosts).some((rule) => {
      const suffix = rule.startsWith("*.") ? rule.slice(2) : rule;
      return host === suffix || (rule.startsWith("*.") && host.endsWith(`.${suffix}`));
    });
    const extension = pathnameForExt.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
    return Boolean(hostMatch || (extension && splitRules(value.excludedExtensions)
      .map((item) => item.replace(/^\./, "")).includes(extension))
      || matchesUrlPattern(url, value.excludedPatterns));
  } catch (_) {
    return false;
  }
}

function extensionFor(url, filename = "") {
  try {
    const source = String(filename || (url ? new URL(url).pathname : "") || "").toLowerCase();
    return source.match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1] || "";
  } catch (_) {
    const fallback = String(filename || url || "").toLowerCase();
    return fallback.match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1] || "";
  }
}

function shouldIntercept(item, value) {
  const url = item.finalUrl || item.url;
  if (!value.interceptDownloads || value.pauseInterception || isExcluded(url, value)
      || (value.bypassWhenModifier && modifierByTab.get(item.tabId))) return false;
  const extension = extensionFor(url, item.filename || "");
  const included = splitRules(value.includedExtensions).map((item) => item.replace(/^\./, ""));
  if (included.length && (!extension || !included.includes(extension))) return false;
  const total = Number(item.totalBytes ?? item.fileSize ?? -1);
  return !(Number(value.minDownloadBytes) > 0 && total >= 0 && total < Number(value.minDownloadBytes));
}

function forwardedRequestHeaders(details) {
  const headers = {};
  const allowed = new Set([
    "accept", "accept-language", "authorization", "cookie", "origin", "referer", "user-agent"
  ]);
  for (const header of details.requestHeaders || []) {
    const name = String(header.name || "");
    const lower = name.toLowerCase();
    if ((allowed.has(lower) || lower.startsWith("sec-ch-ua") || lower.startsWith("sec-fetch-"))
        && typeof header.value === "string" && header.value) {
      headers[name] = header.value;
    }
  }
  return headers;
}

function rememberRequestHeaders(details) {
  const entry = requestHeadersByUrl.get(details.url) || { detectedAt: Date.now() };
  entry.headers = forwardedRequestHeaders(details);
  entry.detectedAt = Date.now();
  requestHeadersById.set(details.requestId, entry);
  while (requestHeadersById.size > 500) {
    requestHeadersById.delete(requestHeadersById.keys().next().value);
  }
  requestHeadersByUrl.delete(details.url);
  requestHeadersByUrl.set(details.url, entry);
  while (requestHeadersByUrl.size > 200) {
    requestHeadersByUrl.delete(requestHeadersByUrl.keys().next().value);
  }
  return entry.headers;
}

function textToBase64(value) {
  return btoa(unescape(encodeURIComponent(String(value || ""))));
}

function bytesToBase64(bytes) {
  const view = new Uint8Array(bytes);
  let binary = "";
  // Avoid exceeding apply()/argument limits on large request bodies.
  for (let offset = 0; offset < view.length; offset += 0x8000) {
    binary += String.fromCharCode(...view.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function formRequestBody(details) {
  if (details.method !== "POST") return "";
  const fields = details.requestBody?.formData;
  if (!fields) return "";
  const values = [];
  for (const [name, items] of Object.entries(fields)) {
    for (const value of items || []) values.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  }
  return values.join("&");
}

function rawRequestBody(details) {
  if (details.method !== "POST") return "";
  const raw = details.requestBody?.raw;
  if (!Array.isArray(raw)) return "";
  const chunks = raw.filter((part) => part.bytes).map((part) => new Uint8Array(part.bytes));
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (!size) return "";
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytesToBase64(bytes);
}

function rememberRequestDetails(details) {
  const entry = requestHeadersByUrl.get(details.url) || {};
  entry.method = details.method === "POST" ? "POST" : "";
  entry.body = formRequestBody(details);
  entry.bodyBase64 = rawRequestBody(details);
  entry.detectedAt = Date.now();
  requestHeadersByUrl.delete(details.url);
  requestHeadersByUrl.set(details.url, entry);
  while (requestHeadersByUrl.size > 200) requestHeadersByUrl.delete(requestHeadersByUrl.keys().next().value);
}

function recentRequestHeaders(url) {
  const entry = requestHeadersByUrl.get(url);
  if (!entry || Date.now() - entry.detectedAt > 10 * 60 * 1000) {
    requestHeadersByUrl.delete(url);
    return {};
  }
  return entry.headers;
}

function recentRequestInfo(url) {
  const entry = requestHeadersByUrl.get(url);
  if (!entry || Date.now() - entry.detectedAt > 10 * 60 * 1000) return { headers: {}, method: "", body: "", bodyBase64: "" };
  return { headers: entry.headers || {}, method: entry.method || "", body: entry.body || "", bodyBase64: entry.bodyBase64 || "" };
}

function rememberResponseFilename(details) {
  const filename = responseFilename(details);
  if (!filename) return;
  responseFilenamesByUrl.delete(details.url);
  responseFilenamesByUrl.set(details.url, { filename, detectedAt: Date.now() });
  while (responseFilenamesByUrl.size > 200) {
    responseFilenamesByUrl.delete(responseFilenamesByUrl.keys().next().value);
  }
}

function recentResponseFilename(url) {
  const entry = responseFilenamesByUrl.get(url);
  if (!entry || Date.now() - entry.detectedAt > 10 * 60 * 1000) {
    responseFilenamesByUrl.delete(url);
    return "";
  }
  return entry.filename;
}

function hasHeader(headers, name) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

function setHeaderDefault(headers, name, value) {
  if (value && !hasHeader(headers, name)) headers[name] = value;
}

function httpOrigin(value) {
  try {
    const parsed = new URL(value);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : "";
  } catch (_) {
    return "";
  }
}

function firstHttpUrl(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch (_) {}
  }
  return "";
}

function leafFilename(value) {
  const normalized = String(value || "").replace(/\0/g, "").trim();
  if (!normalized) return "";
  return normalized.split("/").pop() || "";
}

function extensionFromMime(mime) {
  if (!mime) return "";
  const cleaned = String(mime).split(";")[0].trim().toLowerCase();
  switch (cleaned) {
    // Audio
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return "m4a";
    case "audio/aac":
    case "audio/x-aac":
    case "audio/aacp":
      return "aac";
    case "audio/ogg":
    case "audio/vorbis":
    case "application/ogg":
      return "ogg";
    case "audio/opus":
    case "audio/x-opus":
      return "opus";
    case "audio/flac":
    case "audio/x-flac":
      return "flac";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/webm":
      return "webm";

    // Video
    case "video/mp4":
      return "mp4";
    case "video/webm":
      return "webm";
    case "video/x-matroska":
      return "mkv";
    case "video/quicktime":
      return "mov";
    case "video/x-flv":
      return "flv";
    case "video/x-msvideo":
      return "avi";
    case "video/3gpp":
      return "3gp";
    case "video/mp2t":
      return "ts";

    // Adaptive manifests
    case "application/vnd.apple.mpegurl":
    case "application/x-mpegurl":
    case "audio/mpegurl":
      return "m3u8";
    case "application/dash+xml":
      return "mpd";

    // Subtitles
    case "text/vtt":
      return "vtt";
    case "application/x-subrip":
      return "srt";
    case "application/ttml+xml":
      return "ttml";
    case "text/x-ssa":
    case "text/x-ass":
      return "ass";

    // Documents & archives
    case "application/pdf":
      return "pdf";
    case "application/zip":
    case "application/x-zip-compressed":
      return "zip";
    case "application/x-tar":
      return "tar";
    case "application/gzip":
    case "application/x-gzip":
      return "gz";
    case "application/x-7z-compressed":
      return "7z";
    case "application/vnd.rar":
    case "application/x-rar-compressed":
      return "rar";
    case "application/epub+zip":
      return "epub";
    case "text/csv":
      return "csv";
    case "text/plain":
      return "txt";
    case "application/json":
      return "json";

    // Images
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";

    default:
      if (cleaned.startsWith("audio/")) return "mp3";
      if (cleaned.startsWith("video/")) return "mp4";
      return "";
  }
}

function browserSuggestedFilename(filename, url, mimeType = "") {
  const captured = leafFilename(filename);
  const response = recentResponseFilename(url);
  let chosen = (!captured || !response || captured === response) ? (captured || response) : captured;

  // Browsers reserve a local name before the extension can cancel the download,
  // so their temporary collision suffix must not become qtIDM's requested name.
  // qtIDM applies its own conflict policy against the real destination.
  if (captured && response && captured !== response) {
    const extensionAt = response.lastIndexOf(".");
    const stem = extensionAt > 0 ? response.slice(0, extensionAt) : response;
    const extension = extensionAt > 0 ? response.slice(extensionAt) : "";
    const collisionSuffix = captured.slice(stem.length, captured.length - extension.length);
    if (captured.startsWith(stem) && captured.endsWith(extension) && /^\(\d+\)$/.test(collisionSuffix)) {
      chosen = response;
    }
  }

  if (chosen) {
    const existingExt = extensionFor("", chosen);
    if (!existingExt) {
      const urlExt = extensionFor(url);
      if (urlExt && !/^(?:php|aspx?|cgi|jsp|html?)$/i.test(urlExt)) {
        chosen = `${chosen}.${urlExt}`;
      } else {
        const mimeExt = extensionFromMime(mimeType);
        if (mimeExt) {
          chosen = `${chosen}.${mimeExt}`;
        }
      }
    }
  }
  return chosen;
}

function responseFilename(details) {
  const disposition = (details.responseHeaders || [])
    .find((header) => String(header.name || "").toLowerCase() === "content-disposition")?.value || "";
  const extended = disposition.match(/filename\*\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  if (extended) {
    const encoded = (extended[1] || extended[2] || "").trim().split("'").slice(2).join("'")
      || (extended[1] || extended[2] || "").trim();
    try {
      return leafFilename(decodeURIComponent(encoded));
    } catch (_) {
      return leafFilename(encoded);
    }
  }
  const regular = disposition.match(/filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]+))/i);
  return leafFilename((regular?.[1] || regular?.[2] || "").replace(/\\"/g, "\""));
}

function sanitizeMediaTitle(rawTitle) {
  let title = String(rawTitle || "")
    .replace(/\0/g, "")
    .replace(/\s+::\s+[^:]+$/, "")
    .trim();
  if (!title) return "";
  title = title
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\]+/g, " - ")
    .replace(/:+/g, " - ")
    .replace(/"/g, "'")
    .replace(/\?/g, "")
    .replace(/\*/g, "_")
    .replace(/</g, "_")
    .replace(/>/g, "_")
    .replace(/\|/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*-+/g, " - ")
    .trim();
  while (title.endsWith(".") || title.endsWith(" ") || title.endsWith("-")) {
    title = title.slice(0, -1).trim();
  }
  return title;
}

function mediaExtension(item) {
  const urlExt = extensionFor(item?.url);
  if (urlExt && !/^(?:php|aspx?|cgi|jsp|html?|m3u8|mpd)$/i.test(urlExt)) {
    return urlExt;
  }
  const capturedExt = extensionFor("", item?.suggestedFilename);
  if (capturedExt && !/^(?:m3u8|mpd)$/i.test(capturedExt)) {
    return capturedExt;
  }
  const mimeExt = extensionFromMime(item?.contentType);
  if (mimeExt && !/^(?:m3u8|mpd)$/i.test(mimeExt)) {
    return mimeExt;
  }
  const type = (item?.type || "").toUpperCase();
  if (type === "VIDEO") return "mp4";
  if (type === "AUDIO") return "mp3";
  if (type === "SUBTITLE") return "vtt";
  if (type === "DOCUMENT") return "pdf";
  if (type === "ARCHIVE") return "zip";
  if (type === "IMAGE") return "png";
  return "";
}

function mediaSuggestedFilename(item, tab) {
  const ext = mediaExtension(item);
  const withExt = (title) => {
    if (!title) return "";
    const existingExt = extensionFor("", title);
    if (existingExt && !/^(?:m3u8|mpd)$/i.test(existingExt)) {
      if (existingExt === ext) return title;
      if (/^(?:php|aspx?|cgi|jsp|html?|bin)$/i.test(existingExt)) {
        return ext ? `${title.slice(0, -(existingExt.length + 1))}.${ext}` : title;
      }
      if (ext && /^(?:mp4|mp3|m4a|webm|opus|ogg|flac|wav|mkv|mov|avi)$/i.test(existingExt)) {
        return `${title.slice(0, -(existingExt.length + 1))}.${ext}`;
      }
      return title;
    }
    return ext ? `${title}.${ext}` : title;
  };

  const captured = leafFilename(item?.suggestedFilename);
  if (captured && !/\.(?:m3u8|mpd)$/i.test(captured)) {
    return withExt(sanitizeMediaTitle(captured));
  }
  const fromTitle = sanitizeMediaTitle(tab?.title);
  if (fromTitle) {
    return withExt(fromTitle);
  }
  if (captured) {
    const stem = captured.replace(/\.(?:m3u8|mpd)$/i, "").trim();
    if (stem && !/^(?:index|master|playlist|manifest|uwu|stream|video|audio)$/i.test(stem)) {
      return withExt(sanitizeMediaTitle(stem));
    }
  }
  try {
    const pathLeaf = new URL(item?.url || "").pathname.split("/").pop() || "";
    const cleanLeaf = decodeURIComponent(pathLeaf).trim();
    const leafExt = extensionFor("", cleanLeaf);
    const stem = leafExt ? cleanLeaf.slice(0, -(leafExt.length + 1)) : cleanLeaf;
    if (stem && !/^(?:index|master|playlist|manifest|stream|video|audio|videoplayback|playback)$/i.test(stem)) {
      return withExt(sanitizeMediaTitle(stem));
    }
  } catch (_) {}

  return ext ? `media.${ext}` : "";
}

chrome.runtime.onInstalled.addListener(async () => {
  // Clear all in-memory and persistent state on install/update so that no
  // historical or previously-cancelled download is ever reprocessed after the
  // extension starts again.
  await clearExtensionState();
  chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({
    id: "qtidm-link",
    title: "Download with qtIDM",
    contexts: ["link", "image", "video", "audio"]
  });
  chrome.contextMenus.create({ id: "qtidm-all-links", title: "Download all links and images with qtIDM", contexts: ["page"] });
  chrome.contextMenus.create({ id: "qtidm-selected-links", title: "Download selected links with qtIDM", contexts: ["selection"] });
  });
});

function showError(message) {
  console.error(`qtIDM: ${message}`);
  chrome.action.setBadgeText({ text: "!" }).catch(() => {});
  chrome.action.setTitle({ title: `qtIDM error: ${message}` }).catch(() => {});
}

function isManifestUrl(url) {
  return /\.m3u8(?:$|[?#])|\.mpd(?:$|[?#])/i.test(url || "");
}

function isSubtitleUrl(url) {
  return /\.(?:vtt|srt|ass|ssa|ttml)(?:$|[?#])/i.test(url || "");
}

function isManifestResponse(details) {
  return (details.responseHeaders || []).some((header) => {
    const value = String(header.value || "").toLowerCase();
    return header.name.toLowerCase() === "content-type"
      && (value.includes("mpegurl") || value.includes("dash+xml"));
  });
}

function isDirectMediaResponse(details) {
  if (/\.(?:ts|m4s|aac|key|vtt)(?:$|[?#])/i.test(details.url || "")) return false;
  return (details.responseHeaders || []).some((header) => {
    const value = String(header.value || "").toLowerCase();
    return header.name.toLowerCase() === "content-type"
      && (value.startsWith("video/") || value.startsWith("audio/"));
  });
}

function isSubtitleResponse(details) {
  return (details.responseHeaders || []).some((header) => {
    const value = String(header.value || "").toLowerCase();
    return header.name.toLowerCase() === "content-type"
      && (value.includes("text/vtt") || value.includes("application/ttml+xml")
        || value.includes("application/x-subrip") || value.includes("text/x-ssa"));
  });
}

function mediaType(url, contentType = "") {
  if (/\.mpd(?:$|[?#])/i.test(url) || contentType.includes("dash+xml")) return "DASH";
  if (/\.m3u8(?:$|[?#])/i.test(url) || contentType.includes("mpegurl")) return "HLS";
  if (contentType.startsWith("video/")) return "Video";
  if (contentType.startsWith("audio/")) return "Audio";
  if (isSubtitleUrl(url) || contentType.includes("text/vtt") || contentType.includes("ttml")
      || contentType.includes("subrip") || contentType.includes("x-ssa")) return "Subtitle";
  return "Media";
}

async function resolveTabId(details) {
  if (typeof details?.tabId === "number" && details.tabId >= 0) return details.tabId;
  const initiator = details?.initiator || details?.documentUrl || "";
  if (initiator && chrome.tabs?.query) {
    try {
      const initOrigin = new URL(initiator).origin.toLowerCase();
      const tabs = await chrome.tabs.query({}).catch(() => []);
      const activeMatch = tabs.find((t) => t.active && t.url && new URL(t.url).origin.toLowerCase() === initOrigin);
      if (activeMatch?.id >= 0) return activeMatch.id;
      const anyMatch = tabs.find((t) => t.url && new URL(t.url).origin.toLowerCase() === initOrigin);
      if (anyMatch?.id >= 0) return anyMatch.id;
    } catch (_) {}
  }
  if (chrome.tabs?.query) {
    try {
      const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      if (activeTabs?.[0]?.id >= 0) return activeTabs[0].id;
    } catch (_) {}
  }
  return -1;
}

async function storeMedia(details, value) {
  const tabId = await resolveTabId(details);
  const isBlob = typeof details.url === "string" && details.url.startsWith("blob:");
  if (tabId < 0 || !details.url || (!/^https?:\/\//i.test(details.url) && !isBlob) || isExcluded(details.url, value)) {
    return;
  }
  const key = mediaKey(tabId);
  const stored = (await captureStorage.get(key))[key];
  const items = Array.isArray(stored) ? stored : (stored && stored.url ? [stored] : []);
  const contentType = (details.responseHeaders || [])
    .find((header) => header.name.toLowerCase() === "content-type")?.value?.toLowerCase() || details.mimeType || "";
  const duplicate = items.findIndex((entry) => entry.url === details.url);
  const previous = duplicate >= 0 ? items[duplicate] : null;
  const observedHeaders = details.requestHeaders
    ? forwardedRequestHeaders(details)
    : (details.requestId ? requestHeadersById.get(details.requestId)?.headers : null)
      || recentRequestHeaders(details.url)
      || {};
  const observedReferer = Object.entries(observedHeaders).find(([name]) => name.toLowerCase() === "referer")?.[1];
  const frameId = typeof details.frameId === "number" && details.frameId >= 0
    ? details.frameId
    : (typeof previous?.frameId === "number" ? previous.frameId : 0);
  const isSubframe = Boolean(details.isSubframe || frameId > 0 || previous?.isSubframe);
  const frameUrl = firstHttpUrl(details.frameUrl, isSubframe ? details.documentUrl : "", previous?.frameUrl);
  const item = {
    url: details.url,
    isBlob: isBlob || !!details.isBlob,
    size: typeof details.size === "number" ? details.size : (previous?.size || 0),
    referrer: firstHttpUrl(observedReferer, details.documentUrl, details.initiator, frameUrl, previous?.referrer)
      || observedReferer || details.initiator || details.documentUrl || previous?.referrer || "",
    frameId,
    frameUrl,
    frameToken: details.frameToken || previous?.frameToken || "",
    frameTitle: details.frameTitle || previous?.frameTitle || "",
    isSubframe,
    detectedAt: Date.now(),
    type: details.mediaType || mediaType(details.url, contentType),
    contentType: contentType || previous?.contentType || "",
    headers: Object.keys(observedHeaders).length ? observedHeaders : previous?.headers || {},
    suggestedFilename: details.filename || responseFilename(details) || previous?.suggestedFilename || ""
  };
  if (duplicate >= 0) items.splice(duplicate, 1);
  items.unshift(item);
  items.splice(25);
  await captureStorage.set({ [key]: items });
  await chrome.action.setBadgeText({ tabId, text: String(items.length) });
  await chrome.action.setTitle({
    tabId,
    title: "Open captured downloads in qtIDM"
  });
  chrome.runtime.sendMessage?.({ type: "mediaCaptured", tabId })?.catch?.(() => {});
}

async function pruneUnloadedFrameBlobs(tabId, frameToken = "", frameId = -1) {
  if (typeof tabId !== "number" || tabId < 0) return;
  if (!frameToken && !(typeof frameId === "number" && frameId > 0)) return;
  const key = mediaKey(tabId);
  const stored = (await captureStorage.get(key))[key];
  const items = Array.isArray(stored) ? stored : (stored && stored.url ? [stored] : []);
  if (!items.length) return;
  const kept = items.filter((entry) => {
    const isBlobEntry = Boolean(entry?.isBlob || (typeof entry?.url === "string" && entry.url.startsWith("blob:")));
    if (!isBlobEntry) return true;
    if (frameToken && entry.frameToken === frameToken) return false;
    if (frameId > 0 && entry.frameId === frameId) return false;
    return true;
  });
  if (kept.length === items.length) return;
  await captureStorage.set({ [key]: kept });
  await chrome.action.setBadgeText({ tabId, text: kept.length ? String(kept.length) : "" });
  chrome.runtime.sendMessage?.({ type: "mediaCaptured", tabId })?.catch?.(() => {});
}

function rememberMedia(details, value) {
  const tabKey = (typeof details?.tabId === "number" && details.tabId >= 0) ? details.tabId : "global";
  const previous = mediaWriteQueues.get(tabKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(() => storeMedia(details, value));
  mediaWriteQueues.set(tabKey, operation);
  return operation.finally(() => {
    if (mediaWriteQueues.get(tabKey) === operation) mediaWriteQueues.delete(tabKey);
  });
}

function queueFrameUnload(tabId, frameToken, frameId) {
  const tabKey = (typeof tabId === "number" && tabId >= 0) ? tabId : "global";
  const previous = mediaWriteQueues.get(tabKey) || Promise.resolve();
  const operation = previous.catch(() => {}).then(() => pruneUnloadedFrameBlobs(tabId, frameToken, frameId));
  mediaWriteQueues.set(tabKey, operation);
  return operation.finally(() => {
    if (mediaWriteQueues.get(tabKey) === operation) mediaWriteQueues.delete(tabKey);
  });
}

function matchesRfc6265(cookie, targetUrlStr) {
  try {
    const targetUrl = new URL(targetUrlStr);
    const targetHost = targetUrl.hostname.toLowerCase();
    const targetPath = targetUrl.pathname || "/";
    const isSecure = targetUrl.protocol === "https:";

    if (cookie.secure && !isSecure) {
      return false;
    }

    if (cookie.expirationDate && cookie.expirationDate * 1000 < Date.now()) {
      return false;
    }

    let cookieDomain = (cookie.domain || "").toLowerCase();
    if (cookieDomain.startsWith(".")) {
      cookieDomain = cookieDomain.slice(1);
    }
    if (!cookieDomain) return false;

    if (cookie.hostOnly) {
      if (targetHost !== cookieDomain) {
        return false;
      }
    } else {
      if (targetHost !== cookieDomain && !targetHost.endsWith("." + cookieDomain)) {
        return false;
      }
    }

    const cookiePath = cookie.path || "/";
    if (cookiePath !== "/" && targetPath !== cookiePath) {
      if (!targetPath.startsWith(cookiePath.endsWith("/") ? cookiePath : cookiePath + "/")) {
        return false;
      }
    }

    return true;
  } catch (_) {
    return false;
  }
}

function formatCookieRecord(c) {
  return {
    name: c.name || "",
    value: c.value || "",
    domain: c.domain || "",
    hostOnly: !!c.hostOnly,
    path: c.path || "/",
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    session: !!c.session,
    expirationDate: typeof c.expirationDate === "number" ? Math.floor(c.expirationDate) : 0
  };
}

async function getScopedCookies(targetUrl, initialUrl = "") {
  try {
    const rawTargetCookies = await chrome.cookies.getAll({ url: targetUrl }).catch(() => []);
    const targetCookies = rawTargetCookies.filter((c) => matchesRfc6265(c, targetUrl));
    let initialCookies = [];
    if (initialUrl && initialUrl !== targetUrl) {
      const candidates = await chrome.cookies.getAll({ url: initialUrl }).catch(() => []);
      initialCookies = candidates.filter((c) => matchesRfc6265(c, targetUrl));
    }
    const cookieMap = new Map();
    const structuredList = [];
    for (const c of initialCookies) {
      if (c && c.name && !cookieMap.has(c.name)) {
        cookieMap.set(c.name, c.value || "");
        structuredList.push(formatCookieRecord(c));
      }
    }
    for (const c of targetCookies) {
      if (c && c.name) {
        cookieMap.set(c.name, c.value || "");
        const existingIdx = structuredList.findIndex((item) => item.name === c.name);
        if (existingIdx >= 0) {
          structuredList[existingIdx] = formatCookieRecord(c);
        } else {
          structuredList.push(formatCookieRecord(c));
        }
      }
    }
    const cookieHeader = Array.from(cookieMap.entries()).map(([name, val]) => `${name}=${val}`).join("; ");
    return { cookieHeader, structuredCookies: structuredList };
  } catch (_) {
    return { cookieHeader: "", structuredCookies: [] };
  }
}

async function makeDownloadEntry(url, tab, referrer = "", capturedHeaders = {}, mediaTypeHint = "", suggestedFilename = "", method = "", body = "", initialUrl = "", mimeType = "") {
  if (!/^(?:https?|ftp):/i.test(url)) {
    throw new Error("Only HTTP, HTTPS, and FTP downloads can be redirected to qtIDM.");
  }
  const { cookieHeader, structuredCookies } = await getScopedCookies(url, initialUrl);
  const request = recentRequestInfo(url);
  const headers = { ...request.headers, ...capturedHeaders };
  const pageReferrer = referrer || tab?.url || "";
  setHeaderDefault(headers, "Cookie", cookieHeader);
  setHeaderDefault(headers, "Referer", pageReferrer);
  if (mediaTypeHint === "HLS" || mediaTypeHint === "DASH") {
    setHeaderDefault(headers, "Origin", httpOrigin(pageReferrer));
  }
  setHeaderDefault(headers, "User-Agent", navigator.userAgent);
  if (mediaTypeHint) headers._qtidmMediaType = mediaTypeHint;
  if (mimeType) headers._qtidmMimeType = mimeType;
  if (tab?.title) headers._qtidmPageTitle = String(tab.title).trim();
  if (pageReferrer && /^https?:\/\//i.test(pageReferrer)) headers._qtidmRefreshTarget = pageReferrer;
  return {
    url,
    headers,
    cookies: structuredCookies,
    method: method === "POST" || request.method === "POST" ? "POST" : "",
    body: body ? textToBase64(body) : (request.bodyBase64 || textToBase64(request.body)),
    suggestedFilename: suggestedFilename ? sanitizeMediaTitle(suggestedFilename) : "",
    pageTitle: tab?.title ? String(tab.title).trim() : "",
    refreshTarget: pageReferrer && /^https?:\/\//i.test(pageReferrer) ? pageReferrer : ""
  };
}

async function sendToHost(url, tab, referrer = "", capturedHeaders = {}, mediaTypeHint = "", suggestedFilename = "", method = "", body = "", initialUrl = "", mimeType = "", requestId = "") {
  const entry = await makeDownloadEntry(url, tab, referrer, capturedHeaders, mediaTypeHint, suggestedFilename, method, body, initialUrl, mimeType);
  // The request identifier lets the native host recognise a request that it
  // already applied, for example when the worker died before the reply arrived
  // and the browser delivered the event again.
  if (requestId) entry.requestId = requestId;
  const response = await nativeRequest({ requestId: requestId || undefined, downloads: [entry] });
  if (response && response.ok && response.duplicate === true) return;
  if (response && response.ok && response.accepted === false) {
    // The host answered, so this is a refusal from qtIDM, not a lost reply.
    throw new Error(response.message || "qtIDM did not accept the download request. It may have been cancelled, or another request was open.");
  }
  if (!response || !response.ok || response.accepted !== true) {
    throw new Error(response && response.message ? response.message : "The qtIDM native host did not acknowledge the request.");
  }
}

async function prepareBrowserDownload(url) {
  const response = await nativeRequest({ url, prepare: true });
  if (!response || !response.ok) {
    throw new Error(response?.message || "The qtIDM native host is not ready to receive the download.");
  }
  return response.prepared === true;
}

async function pullServiceWorkerStream(tabId, url, suggestedFilename = "", frameId = 0, targetFrameToken = "") {
  if (typeof tabId !== "number" || tabId < 0 || !/^https?:\/\//i.test(url || "")
      || typeof chrome.tabs?.sendMessage !== "function") {
    return { ok: false, handled: false, fallback: true };
  }
  const frameOpts = (typeof frameId === "number" && frameId >= 0) ? { frameId } : undefined;
  const sendToFrame = (payload) => (frameOpts
    ? chrome.tabs.sendMessage(tabId, payload, frameOpts)
    : chrome.tabs.sendMessage(tabId, payload)).catch(() => null);

  const scope = await sendToFrame({ type: "swCheckScope", url, targetFrameToken });
  if (!scope || !scope.controlled) {
    return { ok: false, handled: false, fallback: true };
  }

  const streamId = `sw-${Date.now().toString(36)}-${++swStreamSequence}`;
  const prep = await sendToFrame({ type: "swPrepare", streamId, url, targetFrameToken });
  if (!prep || !prep.ok) {
    return { ok: false, handled: false, fallback: true };
  }

  const dispositionName = prep.disposition
    ? responseFilename({ responseHeaders: [{ name: "Content-Disposition", value: prep.disposition }] })
    : "";
  const filename = sanitizeMediaTitle(suggestedFilename || dispositionName
    || browserSuggestedFilename("", prep.url || url, prep.mime || "")) || "sw_download.bin";

  let beginRes;
  try {
    beginRes = await nativeRequest({
      type: "swStreamBegin",
      streamId,
      url: prep.url || url,
      filename,
      expectedSize: typeof prep.length === "number" ? prep.length : -1,
      mimeType: prep.mime || ""
    });
    if (!beginRes || !beginRes.ok) {
      throw new Error(beginRes?.message || "qtIDM native host rejected ServiceWorker stream.");
    }
  } catch (error) {
    await sendToFrame({ type: "swRelease", streamId, targetFrameToken });
    throw error;
  }

  let sequence = 0;
  let offset = 0;
  try {
    while (true) {
      const chunk = await sendToFrame({ type: "swPull", streamId, sequence, targetFrameToken });
      if (!chunk || !chunk.ok) {
        throw new Error(chunk?.error || "ServiceWorker ReadableStream read failed.");
      }
      if (chunk.end) {
        const finishRes = await nativeRequest({
          type: "swStreamFinish",
          streamId,
          totalBytes: offset
        });
        if (!finishRes || !finishRes.ok) {
          throw new Error(finishRes?.message || "qtIDM failed finalizing ServiceWorker stream.");
        }
        return {
          ok: true,
          handled: true,
          streamId,
          path: finishRes.path || beginRes.path || "",
          bytesWritten: offset
        };
      }
      const chunkRes = await nativeRequest({
        type: "swStreamChunk",
        streamId,
        sequence,
        offset,
        data: chunk.data || ""
      });
      if (!chunkRes || !chunkRes.ok) {
        throw new Error(chunkRes?.message || "qtIDM rejected ServiceWorker stream chunk.");
      }
      offset += typeof chunk.bytes === "number" ? chunk.bytes : 0;
      sequence += 1;
    }
  } catch (error) {
    await sendToFrame({ type: "swRelease", streamId, targetFrameToken });
    await nativeRequest({ type: "swStreamAbort", streamId }).catch(() => {});
    throw error;
  }
}

// A download intent taken from a page click. The content script stopped the
// click before the browser could act, so this is the only place the download
// exists. If qtIDM declines for any reason the download is replayed in the
// browser, which is the defined fallback.
async function handleDownloadIntent(message, sender, sendResponse) {
  const url = typeof message.url === "string" ? message.url.trim() : "";
  if (!/^https?:/i.test(url)) {
    sendResponse({ ok: false, message: "Only HTTP and HTTPS downloads can be sent to qtIDM." });
    return;
  }
  const tab = sender?.tab || null;
  const value = await settings();
  const allowed = value.interceptDownloads && !value.pauseInterception && !isExcluded(url, value);
  if (!allowed) {
    await restoreBrowserDownload({ id: -1, url }, {}).catch(() => {});
    sendResponse({ ok: true, fallback: "excluded" });
    return;
  }
  try {
    // Start qtIDM first: the click is already stopped, so the replay below is
    // the only way back to the browser.
    await prepareBrowserDownload(url);
    await sendToHost(url, tab, firstHttpUrl(sender?.url, tab?.url), {}, "", String(message.filename || ""), "", "", "", "");
    sendResponse({ ok: true });
  } catch (error) {
    await restoreBrowserDownload({ id: -1, url }, {}).catch(() => {});
    showError(error.message);
    sendResponse({ ok: false, fallback: "browser", message: error.message });
  }
}

// ---------------------------------------------------------------------------
// Navigation routing through declarativeNetRequest.
//
// A click is not the only way a download starts. `window.location = "…zip"`, a
// GET form submit, a `target="_blank"` navigation and a server redirect into a
// file all reach the browser download service without a click, so the content
// script never sees them. Manifest V3 keeps one hook that runs before any
// response exists: a declarativeNetRequest redirect of the navigation request
// itself to an extension page. That page hands the URL to qtIDM over native
// messaging. Because the browser never receives the attachment response, it
// never creates a DownloadItem and never writes a history row. Nothing in the
// chrome.downloads namespace takes part in this path.
//
// The decision is taken from the URL pattern alone: this hook cannot test
// Content-Disposition, MIME type or the size. It covers GET navigations only,
// because a POST body cannot be reproduced through a redirect.
// ---------------------------------------------------------------------------
const NAV_REDIRECT_RULE_ID = 5001;
// Chrome compiles every `regexFilter` with RE2 and skips a rule whose compiled
// expression needs more than 2KB of memory. One rule that lists every file type
// is therefore too big, so the types are split over several rules. Each rule
// covers a short list and stays far below the limit.
const NAV_REDIRECT_RULE_LIMIT = 60;
const NAV_EXTENSIONS_PER_RULE = 8;
const NAV_ALLOW_RULE_BASE = 6000;
const NAV_ALLOW_RULE_LIMIT = 500;
const NAV_ALLOW_KEY = "qtidm-nav-allow";
const NAV_ALLOW_TTL_MS = 120000;
// Types that a navigation turns into a browser download. Audio, video, images
// and web pages are left alone: a navigation to those means "view", not
// "save", so routing them would break the page.
const DEFAULT_NAV_EXTENSIONS = [
  "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "zst", "lz", "lzma", "cab",
  "iso", "img", "vhd", "vmdk", "wim", "dmg", "pkg", "deb", "rpm", "apk", "jar",
  "exe", "msi", "msix", "appimage", "snap", "flatpak", "torrent",
  "pdf", "epub", "mobi", "azw3", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "odt", "ods", "odp", "csv", "bin", "dat"
];

const navAllowRules = new Map();
let navAllowLoaded = false;

function navigationExtensions(value) {
  const included = splitRules(value.includedExtensions).map((item) => item.replace(/^\./, ""));
  const excluded = new Set(splitRules(value.excludedExtensions).map((item) => item.replace(/^\./, "")));
  return (included.length ? included : DEFAULT_NAV_EXTENSIONS)
    .filter((ext) => /^[a-z0-9]{1,16}$/i.test(ext) && !excluded.has(ext));
}

// One redirect rule per group of file types. The ids start at
// NAV_REDIRECT_RULE_ID and are contiguous, so a sync can remove the whole range.
function navigationRules(value) {
  const extensions = navigationExtensions(value);
  if (!extensions.length) return [];
  const hosts = splitRules(value.excludedHosts)
    .map((rule) => rule.replace(/^\*\./, "").replace(/^\.+|\.+$/g, ""))
    .filter((host) => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host));
  const substitution = `${chrome.runtime.getURL("handoff.html")}?src=\\0`;
  const rules = [];
  for (let start = 0; start < extensions.length && rules.length < NAV_REDIRECT_RULE_LIMIT; start += NAV_EXTENSIONS_PER_RULE) {
    const group = extensions.slice(start, start + NAV_EXTENSIONS_PER_RULE);
    const condition = {
      regexFilter: `^https?://[^?#]+\\.(?:${group.join("|")})(?:[?#]|$)`,
      isUrlFilterCaseSensitive: false,
      resourceTypes: ["main_frame", "sub_frame"],
      requestMethods: ["get"]
    };
    if (hosts.length) condition.excludedRequestDomains = hosts;
    rules.push({
      id: NAV_REDIRECT_RULE_ID + rules.length,
      priority: 1,
      action: {
        type: "redirect",
        redirect: { regexSubstitution: substitution }
      },
      condition
    });
  }
  return rules;
}

async function persistNavAllow() {
  try {
    await sessionStorage.set({ [NAV_ALLOW_KEY]: Object.fromEntries(navAllowRules) });
  } catch (_) {}
}

async function ensureNavAllowLoaded() {
  if (navAllowLoaded) return;
  navAllowLoaded = true;
  try {
    const stored = (await sessionStorage.get(NAV_ALLOW_KEY))[NAV_ALLOW_KEY] || {};
    const now = Date.now();
    for (const [id, entry] of Object.entries(stored)) {
      if (entry && Number(entry.expiresAt) > now) navAllowRules.set(Number(id), entry);
    }
  } catch (_) {}
}

// Rebuild the redirect rule from the current settings. Session rules survive a
// worker restart inside one browser run and are dropped when the browser exits,
// so this runs at worker start, on install and on every settings change.
async function syncNavigationRules() {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || typeof dnr.updateSessionRules !== "function") return false;
  await ensureNavAllowLoaded();
  const value = await settings();
  const wanted = (value.interceptDownloads && value.interceptNavigations !== false && !value.pauseInterception)
    ? navigationRules(value)
    : [];
  const now = Date.now();
  const expired = [];
  for (const [id, entry] of navAllowRules) {
    if (!entry || Number(entry.expiresAt) <= now) expired.push(id);
  }
  for (const id of expired) navAllowRules.delete(id);
  await persistNavAllow();
  // Remove the whole redirect range first: a saved settings change can need
  // fewer rules than the previous run, and the leftover ids must go.
  const removeRuleIds = [];
  for (let offset = 0; offset < NAV_REDIRECT_RULE_LIMIT; offset += 1) {
    removeRuleIds.push(NAV_REDIRECT_RULE_ID + offset);
  }
  try {
    await dnr.updateSessionRules({
      removeRuleIds: [...removeRuleIds, ...expired],
      addRules: wanted
    });
    return true;
  } catch (error) {
    console.error(`qtIDM: cannot update navigation rules: ${error.message}`);
    return false;
  }
}

// Let one URL reach the browser after qtIDM declined it. A higher-priority
// allow rule wins over the redirect rule for that exact URL, which stops a
// give-back navigation from being routed a second time.
async function allowNavigation(url) {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || typeof dnr.updateSessionRules !== "function") return false;
  if (typeof url !== "string" || !/^https?:/i.test(url) || url.length > 2000) return false;
  await ensureNavAllowLoaded();
  let id = NAV_ALLOW_RULE_BASE;
  while (navAllowRules.has(id) && id < NAV_ALLOW_RULE_BASE + NAV_ALLOW_RULE_LIMIT) id += 1;
  if (id >= NAV_ALLOW_RULE_BASE + NAV_ALLOW_RULE_LIMIT) {
    id = navAllowRules.keys().next().value;
    navAllowRules.delete(id);
  }
  try {
    await dnr.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 100,
        action: { type: "allow" },
        condition: { urlFilter: `|${url}|`, resourceTypes: ["main_frame", "sub_frame"] }
      }]
    });
  } catch (error) {
    console.error(`qtIDM: cannot allow ${url}: ${error.message}`);
    return false;
  }
  navAllowRules.set(id, { url, expiresAt: Date.now() + NAV_ALLOW_TTL_MS });
  await persistNavAllow();
  return true;
}

// A navigation the redirect rule stopped. The browser request never completed,
// so this message is the only place the download exists; a refusal gives the
// URL back to the browser through an allow rule.
async function handleNavigationIntent(message, sender, sendResponse) {
  const url = typeof message.url === "string" ? message.url.trim() : "";
  if (!/^https?:/i.test(url)) {
    sendResponse({ ok: false, handled: false, message: "Only HTTP and HTTPS navigations can be routed to qtIDM." });
    return;
  }
  const tabId = sender?.tab?.id;
  const value = await settings();
  const bypass = value.bypassWhenModifier && typeof tabId === "number" && modifierByTab.get(tabId);
  const allowed = value.interceptDownloads && value.interceptNavigations !== false
    && !value.pauseInterception && !bypass && !isExcluded(url, value);
  if (!allowed) {
    await allowNavigation(url);
    sendResponse({ ok: true, handled: false, reason: bypass ? "bypass" : "excluded" });
    return;
  }
  try {
    // Start qtIDM before answering, so a failed handoff keeps the URL in the
    // browser instead of losing it.
    await prepareBrowserDownload(url);
    const request = recentRequestInfo(url);
    const referrer = firstHttpUrl(request.headers?.Referer, request.headers?.referer);
    await sendToHost(url, null, referrer, {}, "", "", "", "", "", "");
    sendResponse({ ok: true, handled: true });
  } catch (error) {
    await allowNavigation(url);
    showError(error.message);
    sendResponse({ ok: false, handled: false, message: error.message });
  }
}

async function sendBatchToHost(urls, tab, referrer = "") {
  const uniqueUrls = [...new Set((urls || []).filter((url) => /^(?:https?|ftp):/i.test(url)))].slice(0, 100);
  if (!uniqueUrls.length) {
    throw new Error("No downloadable HTTP, HTTPS, or FTP links were found in the selection.");
  }
  const downloads = await Promise.all(uniqueUrls.map((url) => makeDownloadEntry(url, tab, referrer || tab?.url || "")));
  const response = await nativeRequest({
    downloads
  });
  if (!response || !response.ok || response.accepted !== true) {
    throw new Error(response?.message || "The qtIDM native host did not acknowledge the batch.");
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "qtidm-all-links" || info.menuItemId === "qtidm-selected-links") {
    const selected = info.menuItemId === "qtidm-selected-links";
    const target = typeof info.frameId === "number" && info.frameId >= 0
      ? { tabId: tab.id, frameIds: [info.frameId] }
      : { tabId: tab.id };
    chrome.scripting.executeScript({
      target,
      func: (selectionOnly) => {
        const readHref = (element) => (typeof element?.href === "string" ? element.href : element?.href?.baseVal) || "";
        const links = [];
        if (selectionOnly) {
          const selection = window.getSelection();
          for (let i = 0; selection && i < selection.rangeCount; ++i) {
            const range = selection.getRangeAt(i);
            if (range.collapsed) continue;
            const wrapper = document.createElement("div");
            wrapper.append(range.cloneContents());
            for (const element of wrapper.querySelectorAll("a[href]")) {
              links.push(readHref(element));
            }
            const ancestor = range.commonAncestorContainer?.nodeType === 1
              ? range.commonAncestorContainer
              : range.commonAncestorContainer?.parentElement;
            const enclosing = ancestor?.closest?.("a[href]");
            if (enclosing) links.push(readHref(enclosing));
          }
        } else {
          for (const element of document.querySelectorAll("a[href], img[src]")) {
            links.push(readHref(element) || element.src || "");
          }
        }
        return [...new Set(links.filter((url) => /^(?:https?|ftp):/i.test(url)))].slice(0, 100);
      },
      args: [selected]
    }).then((results) => sendBatchToHost(results.flatMap((result) => result.result || []), tab, info.frameUrl || tab?.url || "")
      .catch((error) => showError(error.message))).catch((error) => showError(error.message));
    return;
  }
  const url = info.linkUrl || info.srcUrl || info.pageUrl;
  if (url) {
    sendToHost(url, tab, info.frameUrl || tab?.url || "").catch((error) => showError(error.message));
  }
});

// Remove the browser's own record of a download qtIDM has taken over.
// removeFile() must run before erase(): once the item is erased the browser no
// longer knows it and the file call fails.
async function eraseBrowserEntry(id) {
  await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
}

// Give a download back to the browser when qtIDM refused it or the native host
// failed. The marker is persisted before the new item exists, because creating
// it fires onCreated and that event may reach a restarted worker.
async function restoreBrowserDownload(item, request) {
  const url = item.url || item.finalUrl || "";
  if (!/^https?:/i.test(url)) return undefined;
  await loadState();
  // Mark both the original and the final URL: the replayed item starts at the
  // original address and only gains finalUrl after its own redirects, so one
  // key alone would let the replay through the gate and loop.
  const keys = new Set([downloadKey(url), downloadKey(item.url || url), downloadKey(item.finalUrl || url)]);
  const expiresAt = Date.now() + OWN_URL_TTL_MS;
  for (const key of keys) ownUrls.set(key, expiresAt);
  if (typeof item.id === "number" && item.id > 0) ownIds.add(item.id);
  await persistOwn();
  const options = { url, saveAs: false };
  if (request?.method === "POST" && request.body) {
    options.method = "POST";
    options.body = request.body;
  }
  try {
    const restoredId = await chrome.downloads.download(options);
    if (typeof restoredId === "number") {
      ownIds.add(restoredId);
      await persistOwn();
    }
    return restoredId;
  } catch (error) {
    for (const key of keys) ownUrls.delete(key);
    await persistOwn();
    throw error;
  }
}

async function redirectBrowserDownload(item, url) {
  await loadState();
  const request = recentRequestInfo(url);
  const initialUrl = (item.url && item.url !== url) ? item.url : "";
  // Ask the native host to start qtIDM before the browser download is
  // destroyed. When qtIDM cannot start, the browser keeps its own download, so
  // a missing integration never loses a file.
  const prepared = await prepareBrowserDownload(url);
  // Cancel, never pause. A paused item is durable: Chrome restores it on the
  // next launch and reports it through onCreated again, which is how suppressed
  // downloads returned as fresh prompts. A cancelled item stays cancelled.
  let cancelled = false;
  try {
    await chrome.downloads.cancel(item.id);
    cancelled = true;
  } catch (_) {
    // A very small download can finish before the cancel request arrives.
  }
  // Erase the history record straight away. cancel() alone leaves a cancelled
  // entry behind, and a worker stop between the two calls would leave it for
  // good.
  if (prepared) await eraseBrowserEntry(item.id);

  try {
    // Try ServiceWorker stream first (for SW-controlled downloads such as
    // HLS/DASH media pulled through a page ServiceWorker).
    if (typeof item.tabId === "number" && item.tabId >= 0 && typeof chrome.tabs?.sendMessage === "function") {
      const swResult = await pullServiceWorkerStream(
        item.tabId,
        url,
        browserSuggestedFilename(item.filename, url, item.mime || ""),
        typeof item.frameId === "number" ? item.frameId : 0
      );
      if (swResult.handled) {
        // The bytes went straight into qtIDM over native messaging.
        return;
      }
    }

    const requestId = `${sessionInfo?.id || "session"}:${item.id}:${Math.round(Number(item.startTime) || 0)}`;
    await sendToHost(
      url, null, item.referrer || "", {}, "", browserSuggestedFilename(item.filename, url, item.mime || ""),
      request.method, request.body, initialUrl, item.mime || "", requestId
    );
  } catch (error) {
    // The download is already cancelled; without this the file would be lost.
    if (cancelled) await restoreBrowserDownload(item, request).catch(() => {});
    throw error;
  }
}

async function handleBrowserDownloadCreated(item) {
  const url = item?.finalUrl || item?.url || "";
  const id = item?.id;
  if (!url || typeof id !== "number" || reservations.has(id)) return;
  // Claim the id synchronously: two events for one download can be queued in
  // the same task, and an await would let both past the gate.
  reservations.add(id);
  try {
    // Manifest V3 gives an extension no way to stop the download manager from
    // registering a download, so the listener below would always be too late.
    // Downloads are now intercepted before they start (see handleDownloadIntent).
    // This post-start path exists only as an explicit fallback.
    const value = await settings();
    if (!value.captureAfterStart) return;
    // The gate is the only place that decides whether this event is a new
    // download of this browser session. History replay, restores of our own
    // downloads and repeated events stop here.
    const reason = await downloadGateReason(item);
    if (reason) return;
    await rememberHandled(item);
    if (!shouldIntercept(item, value)) return;
    const key = downloadKey(url);
    pendingUrls.set(key, Date.now() + PENDING_TTL_MS);
    await persistPending();
    try {
      await redirectBrowserDownload(item, url);
    } finally {
      pendingUrls.delete(key);
      await persistPending();
    }
  } finally {
    reservations.delete(id);
  }
}

chrome.downloads.onCreated.addListener((item) => {
  handleBrowserDownloadCreated(item)
    .catch((error) => showError(`Could not redirect the browser download: ${error.message}`));
});

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    rememberRequestDetails(details);
    settings().then((value) => {
      if (value.captureMedia && (isManifestUrl(details.url) || isSubtitleUrl(details.url))) return rememberMedia(details, value);
      return undefined;
    }).catch((error) => showError(error.message));
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"] },
  ["requestBody"]
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    rememberRequestHeaders(details);
    settings().then((value) => {
      if (value.captureMedia && (isManifestUrl(details.url) || isSubtitleUrl(details.url))) {
        return rememberMedia(details, value);
      }
      return undefined;
    }).catch((error) => showError(error.message));
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    rememberResponseFilename(details);
    settings().then((value) => {
      if (value.captureMedia && (isManifestResponse(details) || isDirectMediaResponse(details)
          || isSubtitleResponse(details))) return rememberMedia(details, value);
      return undefined;
    }).catch((error) => showError(error.message));
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"] },
  ["responseHeaders"]
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message.type === "modifierState") {
      if (sender.tab?.id >= 0) modifierByTab.set(sender.tab.id, !!message.active);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "discoveredMedia") {
      const tab = sender.tab || (await chrome.tabs?.query({ active: true, lastFocusedWindow: true }))?.[0];
      if (tab?.id >= 0 && typeof message.url === "string") {
        try {
          const parsed = new URL(message.url);
          const isBlob = parsed.protocol === "blob:";
          let validOrigin = false;
          if (isBlob) {
            try {
              const inner = new URL(parsed.pathname);
              validOrigin = (inner.protocol === "http:" || inner.protocol === "https:")
                && !inner.username && !inner.password && inner.hostname !== "169.254.169.254";
            } catch (_) {}
          } else {
            validOrigin = (parsed.protocol === "http:" || parsed.protocol === "https:")
              && !parsed.username && !parsed.password && parsed.hostname !== "169.254.169.254";
          }
          if (validOrigin) {
            const value = await settings();
            if (value.captureMedia) {
              const senderFrameId = typeof sender.frameId === "number" && sender.frameId >= 0
                ? sender.frameId
                : (typeof message.frameId === "number" && message.frameId >= 0 ? message.frameId : 0);
              const isSubframe = Boolean(message.isSubframe || senderFrameId > 0);
              const frameUrl = firstHttpUrl(message.frameUrl, isSubframe ? sender.url : "");
              const ref = firstHttpUrl(message.referrer, frameUrl, sender.url, tab?.url);
              await rememberMedia({
                tabId: tab.id,
                frameId: senderFrameId,
                frameUrl,
                frameToken: typeof message.frameToken === "string" ? message.frameToken : "",
                frameTitle: typeof message.frameTitle === "string" ? message.frameTitle : "",
                isSubframe,
                url: parsed.href,
                isBlob,
                size: typeof message.size === "number" ? message.size : 0,
                mimeType: message.mimeType || "",
                filename: message.filename || "",
                mediaType: message.mediaType || "",
                documentUrl: ref,
                initiator: isBlob ? (ref ? httpOrigin(ref) : "") : httpOrigin(ref),
                type: "media",
                method: "GET",
                responseHeaders: [
                  { name: "Content-Type", value: message.mimeType || (message.mediaType === "DASH" ? "application/dash+xml" : message.mediaType === "HLS" ? "application/vnd.apple.mpegurl" : "video/mp4") }
                ]
              }, value);
            }
          }
        } catch (_) {}
      }
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "frameUnloaded") {
      const tabId = sender.tab?.id;
      if (typeof tabId === "number" && tabId >= 0) {
        const senderFrameId = typeof sender.frameId === "number" ? sender.frameId : -1;
        await queueFrameUnload(tabId, typeof message.frameToken === "string" ? message.frameToken : "", senderFrameId);
      }
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "pullServiceWorkerStream") {
      try {
        const targetTabId = typeof message.tabId === "number" && message.tabId >= 0
          ? message.tabId
          : (sender.tab?.id ?? -1);
        const result = await pullServiceWorkerStream(
          targetTabId,
          message.url || "",
          message.filename || "",
          typeof message.frameId === "number" ? message.frameId : (sender.frameId ?? 0),
          typeof message.targetFrameToken === "string" ? message.targetFrameToken : ""
        );
        sendResponse(result);
      } catch (error) {
        showError(error.message);
        sendResponse({ ok: false, handled: false, message: error.message });
      }
      return;
    }
    if (message.type === "qtidmScheme") {
      const tab = sender.tab || await chrome.tabs.get(message.tabId);
      await sendToHost(message.url, tab, firstHttpUrl(sender.url, tab?.url));
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "extractSocialMedia") {
      try {
        const tab = sender.tab || (await chrome.tabs.get(message.tabId));
        const targetUrl = message.url || tab?.url || "";
        const response = await nativeRequest({ type: "extractSocialMedia", url: targetUrl });
        sendResponse({ ok: !!response?.ok, message: response?.message });
      } catch (error) {
        showError(error.message);
        sendResponse({ ok: false, message: error.message });
      }
      return;
    }
    if (message.type === "downloadIntent") {
      await handleDownloadIntent(message, sender, sendResponse);
      return;
    }
    if (message.type === "navigationIntent") {
      await handleNavigationIntent(message, sender, sendResponse);
      return;
    }
    if (message.type === "allowNavigation") {
      sendResponse({ ok: await allowNavigation(message.url) });
      return;
    }
    const key = mediaKey(message.tabId);
    if (message.type === "listMedia") {
      const pending = mediaWriteQueues.get(message.tabId);
      if (pending) await pending.catch(() => {});
      const stored = (await captureStorage.get(key))[key];
      sendResponse({ ok: true, items: Array.isArray(stored) ? stored : (stored?.url ? [stored] : []) });
      return;
    }
    if (message.type === "getSettings") {
      sendResponse({ ok: true, settings: await settings() });
      return;
    }
    if (message.type === "saveSettings") {
      const value = { ...defaultSettings, ...message.settings };
      await chrome.storage.local.set({ [settingsKey]: value });
      await syncNavigationRules().catch(() => {});
      sendResponse({ ok: true, settings: value });
      return;
    }
    if (message.type === "addManual") {
      try {
        const tab = await chrome.tabs.get(message.tabId);
        await sendToHost(message.url, tab, tab.url);
        sendResponse({ ok: true });
      } catch (error) {
        showError(error.message);
        sendResponse({ ok: false, message: error.message });
      }
      return;
    }
    if (message.type === "addManualBatch") {
      try {
        const tab = await chrome.tabs.get(message.tabId);
        await sendBatchToHost(message.urls, tab);
        sendResponse({ ok: true });
      } catch (error) {
        showError(error.message);
        sendResponse({ ok: false, message: error.message });
      }
      return;
    }
    if (message.type === "clearMedia") {
      await captureStorage.remove(key);
      await chrome.action.setBadgeText({ tabId: message.tabId, text: "" });
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "downloadMedia") {
      const stored = (await captureStorage.get(key))[key];
      const items = Array.isArray(stored) ? stored : [];
      const item = (typeof message.url === "string")
        ? items.find((e) => e.url === message.url) || items[message.index]
        : items[message.index];
      if (!item) {
        sendResponse({ ok: false, message: "The selected media capture no longer exists." });
        return;
      }
      try {
        const tab = await chrome.tabs.get(message.tabId);
        if (typeof item.url === "string" && item.url.startsWith("blob:")) {
          const downloadFilename = mediaSuggestedFilename(item, tab) || item.suggestedFilename || "blob_download";
          let downloaded = false;
          try {
            await chrome.downloads.download({
              url: item.url,
              filename: downloadFilename,
              saveAs: false
            });
            downloaded = true;
          } catch (err) {
            let candidateUrl = item.url;
            if (tab?.id >= 0 && typeof chrome.tabs?.sendMessage === "function") {
              const frameOpts = (typeof item.frameId === "number" && item.frameId >= 0)
                ? { frameId: item.frameId }
                : undefined;
              const sendToFrame = (payload) => (frameOpts
                ? chrome.tabs.sendMessage(tab.id, payload, frameOpts)
                : chrome.tabs.sendMessage(tab.id, payload)).catch(() => null);
              const refreshRes = await sendToFrame({
                type: "refreshBlobUrl",
                url: item.url,
                targetFrameToken: item.frameToken || ""
              });
              if (refreshRes && refreshRes.url) {
                candidateUrl = refreshRes.url;
                try {
                  await chrome.downloads.download({
                    url: candidateUrl,
                    filename: downloadFilename,
                    saveAs: false
                  });
                  downloaded = true;
                } catch (_) {}
              }
              if (!downloaded) {
                const pageRes = await sendToFrame({
                  type: "downloadBlobInPage",
                  url: candidateUrl,
                  filename: downloadFilename,
                  targetFrameToken: item.frameToken || ""
                });
                if (pageRes && pageRes.ok) {
                  downloaded = true;
                }
              }
            }
            if (!downloaded) throw err;
          }
          sendResponse({ ok: true, message: "Blob download saved to Downloads." });
          return;
        }
        const effectiveReferrer = firstHttpUrl(item.referrer, item.frameUrl, tab?.url) || item.referrer || "";
        await sendToHost(item.url, tab, effectiveReferrer, item.headers, item.type, mediaSuggestedFilename(item, tab), "", "", "", item.contentType || "");
        sendResponse({ ok: true });
      } catch (error) {
        showError(error.message);
        sendResponse({ ok: false, message: error.message });
      }
    }
  })().catch((error) => sendResponse({ ok: false, message: error.message }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  modifierByTab.delete(tabId);
  captureStorage.remove(mediaKey(tabId)).catch(() => {});
});

// A worker starts with no rules of its own after a browser restart, because
// session rules belong to the browser run. Rebuilding them here keeps the
// navigation route active without waiting for a settings change.
syncNavigationRules().catch(() => {});
