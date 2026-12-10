// qtidm: URLs are an explicit opt-in path for pages and bookmarklets. Alt
// temporarily bypasses automatic interception, matching desktop IDM behavior.
const extApi = globalThis.browser || globalThis.chrome;

let modifierActive = false;
function updateModifier(active) {
  if (active === modifierActive) return;
  modifierActive = active;
  extApi?.runtime?.sendMessage?.({ type: "modifierState", active })?.catch?.(() => {});
}
addEventListener("keydown", (event) => updateModifier(event.altKey), true);
addEventListener("keyup", (event) => updateModifier(event.altKey), true);
addEventListener("blur", () => updateModifier(false), true);

function findClosestInEvent(event, selector) {
  if (typeof event?.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (node && node.nodeType === 1) {
        if (typeof node.matches === "function" && node.matches(selector)) return node;
        if (typeof node.closest === "function") {
          const match = node.closest(selector);
          if (match) return match;
        }
      }
    }
  }
  return event?.target?.closest?.(selector) || null;
}

// Download-intent interception. A link click is the earliest point a
// WebExtension can act on a download: the click is stopped here, so the browser
// never creates a download item for it and no request is made. The background
// script sends the request to qtIDM and replays it in the browser when qtIDM
// declines. The click handler must decide synchronously, so the settings are
// cached and refreshed when they change.
const DOWNLOAD_EXTENSIONS = new Set([
  "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst", "iso", "img", "dmg",
  "exe", "msi", "apk", "deb", "rpm", "pkg", "bin", "appimage", "torrent",
  "epub", "mobi", "azw3", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv"
]);
// Audio and video types are left out on purpose: browsers play them inline, so a
// click on one is a request to view it, not to save it. The popup's media
// capture handles those instead.
let intentSettings = { interceptDownloads: true, pauseInterception: false, bypassWhenModifier: true };

async function loadIntentSettings() {
  try {
    const response = await extApi?.runtime?.sendMessage?.({ type: "getSettings" });
    if (response?.settings) intentSettings = { ...intentSettings, ...response.settings };
  } catch (_) {}
}

loadIntentSettings();
try {
  extApi?.storage?.onChanged?.addListener((changes, area) => {
    if (changes && changes["qtidm-settings"] && (area === "local" || area === "session")) {
      loadIntentSettings();
    }
  });
} catch (_) {}

function looksLikeDownloadTarget(url, link) {
  if (!/^https?:/i.test(String(url || ""))) return false;
  // An explicit download attribute is the page saying "save this".
  if (link?.hasAttribute?.("download") || link?.download) return true;
  try {
    const extension = (new URL(url).pathname.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
    return Boolean(extension) && DOWNLOAD_EXTENSIONS.has(extension);
  } catch (_) {
    return false;
  }
}

addEventListener("click", (event) => {
  const blobAnchor = findClosestInEvent(event, "a[href^='blob:'][download]");
  if (blobAnchor) {
    const cleanUrl = String(blobAnchor.href || "").split("#")[0];
    const dlName = String(blobAnchor.getAttribute?.("download") || blobAnchor.download || "").trim();
    if (cleanUrl && dlName) {
      const existing = blobRegistry.get(cleanUrl) || { size: 0, mimeType: "", isFile: false, isMediaSource: false };
      if (!existing.isMediaSource) {
        const updated = { ...existing, fileName: dlName };
        blobRegistry.set(cleanUrl, updated);
        dispatchDiscoveredBlob(cleanUrl, updated);
      }
    }
  }
  if (intentSettings.interceptDownloads && !intentSettings.pauseInterception
      && !(intentSettings.bypassWhenModifier !== false && modifierActive)) {
    const link = findClosestInEvent(event, "a[href]");
    const target = link ? String(link.href || "") : "";
    if (link && looksLikeDownloadTarget(target, link)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const suggested = String(link.getAttribute?.("download") || link.download || "").trim();
      try {
        extApi?.runtime?.sendMessage?.({ type: "downloadIntent", url: target, filename: suggested })?.catch?.(() => {});
      } catch (_) {}
      return;
    }
  }

  const anchor = findClosestInEvent(event, "a[href^='qtidm:']");
  if (!anchor) return;
  let value = anchor.href.slice("qtidm:".length);
  try {
    if (value.startsWith("//download")) value = new URL(anchor.href).searchParams.get("url") || "";
    value = decodeURIComponent(value);
  } catch (_) {}
  if (!/^(?:https?|ftp):/i.test(value)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  extApi?.runtime?.sendMessage?.({ type: "qtidmScheme", url: value })?.catch?.(() => {});
}, true);

// Phase D: In-Page Streaming Media, Blob, Shadow DOM & Cross-Origin Frame Bridge
const blobRegistry = new Map();
const pendingBlobRefreshes = new Map();
const pendingBlobDownloads = new Map();
const pendingSwRequests = new Map();
let blobDownloadSeq = 0;
let swRequestSeq = 0;
let pageHookActive = false;

const FRAME_BRIDGE_SOURCE = "qtidm-frame-bridge";
const FRAME_BRIDGE_VERSION = 1;
const MAX_TRACKED_FRAMES = 40;
const MAX_MEDIA_PER_FRAME = 25;
const ALLOWED_FRAME_MEDIA_TYPES = new Set([
  "HLS", "DASH", "Video", "Audio", "Subtitle", "Document", "Archive", "Image", "Blob", "Media"
]);

function detectIsTopFrame() {
  try {
    if (!window.top) return true;
    return window === window.top;
  } catch (_) {
    return false;
  }
}

const isTopFrame = detectIsTopFrame();
const frameToken = isTopFrame
  ? "qtidm-top"
  : `qtidm-frame-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const frameRegistry = new Map(); // Top window: Map<frameToken, { frameUrl, frameTitle, origin, lastSeen, media: Map }>
const frameLocalMedia = new Map(); // Child frame: Map<url, { media, relayedDirectly }>

function isValidHttpUrl(raw) {
  if (typeof raw !== "string" || !raw) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && !parsed.username && !parsed.password && parsed.hostname !== "169.254.169.254";
  } catch (_) {
    return false;
  }
}

function isValidMediaOrBlobUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 4096) return false;
  try {
    if (raw.startsWith("blob:")) {
      const inner = raw.slice(5).split("#")[0];
      return isValidHttpUrl(inner);
    }
    return isValidHttpUrl(raw);
  } catch (_) {
    return false;
  }
}

function resolveFrameHttpUrl() {
  try {
    if (isValidHttpUrl(location.href)) return location.href;
  } catch (_) {}
  try {
    if (isValidHttpUrl(document.referrer)) return document.referrer;
  } catch (_) {}
  return "";
}

function currentFrameTitle() {
  try {
    const title = String(document.title || "").trim();
    return title.length > 200 ? title.slice(0, 200) : title;
  } catch (_) {
    return "";
  }
}

function postEnvelopeToTop(envelope) {
  try {
    const target = window.top && window.top !== window
      ? window.top
      : (window.parent && window.parent !== window ? window.parent : null);
    if (target && typeof target.postMessage === "function") {
      target.postMessage(envelope, "*");
      return true;
    }
  } catch (_) {
    try {
      if (window.parent && window.parent !== window && typeof window.parent.postMessage === "function") {
        window.parent.postMessage(envelope, "*");
        return true;
      }
    } catch (_) {}
  }
  return false;
}

function emitDiscoveredMedia(payload) {
  const frameHttpUrl = resolveFrameHttpUrl();
  const frameTitleText = currentFrameTitle();
  const safeReferrer = isValidHttpUrl(payload.referrer) ? payload.referrer : frameHttpUrl;
  const message = {
    type: "discoveredMedia",
    url: payload.url,
    mediaType: payload.mediaType,
    referrer: safeReferrer
  };
  if (payload.isBlob) {
    message.isBlob = true;
    message.size = typeof payload.size === "number" ? payload.size : 0;
    message.mimeType = payload.mimeType || "";
    message.filename = payload.filename || "";
  }
  if (!isTopFrame) {
    message.isSubframe = true;
    message.frameToken = frameToken;
    message.frameUrl = frameHttpUrl;
    message.frameTitle = frameTitleText;
  }

  let relayedDirectly = false;
  if (typeof extApi?.runtime?.sendMessage === "function") {
    relayedDirectly = true;
    try {
      extApi.runtime.sendMessage(message)?.catch?.(() => {});
    } catch (_) {
      relayedDirectly = false;
    }
  }

  if (!isTopFrame) {
    const mediaRecord = {
      url: payload.url,
      mediaType: payload.mediaType,
      size: typeof payload.size === "number" ? payload.size : 0,
      mimeType: payload.mimeType || "",
      filename: payload.filename || "",
      isBlob: Boolean(payload.isBlob),
      referrer: safeReferrer
    };
    if (frameLocalMedia.has(payload.url)) frameLocalMedia.delete(payload.url);
    frameLocalMedia.set(payload.url, { media: mediaRecord, relayedDirectly });
    while (frameLocalMedia.size > MAX_MEDIA_PER_FRAME) {
      const oldest = frameLocalMedia.keys().next().value;
      if (!oldest) break;
      frameLocalMedia.delete(oldest);
    }
    postEnvelopeToTop({
      source: FRAME_BRIDGE_SOURCE,
      version: FRAME_BRIDGE_VERSION,
      type: "frameMedia",
      frameToken,
      frameUrl: frameHttpUrl,
      frameTitle: frameTitleText,
      relayedDirectly,
      media: mediaRecord
    });
  }
}

globalThis.__qtidm_frame_bridge = {
  isTopFrame,
  frameToken,
  getFrames() {
    const list = [];
    for (const [token, info] of frameRegistry.entries()) {
      list.push({
        frameToken: token,
        frameUrl: info.frameUrl,
        frameTitle: info.frameTitle,
        origin: info.origin,
        lastSeen: info.lastSeen,
        media: Array.from(info.media.values())
      });
    }
    return list;
  },
  getAllMedia() {
    const all = [];
    for (const info of frameRegistry.values()) {
      for (const item of info.media.values()) {
        all.push({ ...item, frameUrl: info.frameUrl, frameTitle: info.frameTitle, isSubframe: true });
      }
    }
    return all;
  },
  stats() {
    let mediaCount = 0;
    for (const info of frameRegistry.values()) mediaCount += info.media.size;
    return {
      isTopFrame,
      frameCount: frameRegistry.size,
      mediaCount,
      localCount: frameLocalMedia.size
    };
  }
};

const IGNORED_BLOB_MIMES = new Set([
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/css",
  "text/html",
  "application/xhtml+xml",
  "application/wasm",
  "image/svg+xml"
]);

const ARCHIVE_BLOB_MIMES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/x-tar",
  "application/gzip",
  "application/x-gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed"
]);

const DOCUMENT_BLOB_MIMES = new Set([
  "application/pdf",
  "application/msword",
  "application/epub+zip",
  "text/csv"
]);

function classifyBlobMediaType(metadata) {
  const rawMime = String(metadata?.mimeType || "").toLowerCase();
  const baseMime = rawMime.split(";")[0].trim();
  const size = typeof metadata?.size === "number" ? metadata.size : 0;
  const hasName = Boolean(metadata?.fileName && String(metadata.fileName).trim());

  if (IGNORED_BLOB_MIMES.has(baseMime) || baseMime.startsWith("font/") || baseMime.startsWith("application/font-")) {
    return "";
  }
  if (baseMime.startsWith("video/")) return "Video";
  if (baseMime.startsWith("audio/")) return "Audio";
  if (baseMime === "application/vnd.apple.mpegurl" || baseMime === "application/x-mpegurl" || baseMime === "audio/mpegurl") return "HLS";
  if (baseMime === "application/dash+xml") return "DASH";
  if (DOCUMENT_BLOB_MIMES.has(baseMime)
      || baseMime.startsWith("application/vnd.openxmlformats-")
      || baseMime.startsWith("application/vnd.ms-")) {
    return "Document";
  }
  if (ARCHIVE_BLOB_MIMES.has(baseMime)) return "Archive";
  if (baseMime.startsWith("image/")) {
    return (hasName || size >= 256 * 1024) ? "Image" : "";
  }
  if (baseMime === "text/plain" || baseMime === "application/json") {
    return (hasName || size >= 64 * 1024) ? "Document" : "";
  }
  if (!baseMime || baseMime === "application/octet-stream") {
    return (hasName || size >= 64 * 1024) ? "Blob" : "";
  }
  return (hasName || size >= 64 * 1024) ? "Blob" : "";
}

function dispatchDiscoveredBlob(rawUrl, metadata) {
  try {
    if (!rawUrl || typeof rawUrl !== "string" || !rawUrl.startsWith("blob:")) return;
    if (metadata?.isMediaSource) return;
    const cleanUrl = rawUrl.split("#")[0];
    const innerUrl = cleanUrl.slice(5);
    const parsed = new URL(innerUrl, location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    if (parsed.username || parsed.password) return;
    if (parsed.hostname === "169.254.169.254") return;

    const type = classifyBlobMediaType(metadata);
    if (!type) return;

    const mime = String(metadata?.mimeType || "").trim().toLowerCase();
    emitDiscoveredMedia({
      url: cleanUrl,
      mediaType: type,
      size: typeof metadata?.size === "number" ? metadata.size : 0,
      mimeType: mime,
      filename: metadata?.fileName || "",
      isBlob: true,
      referrer: resolveFrameHttpUrl()
    });
  } catch (_) {}
}

function dispatchDiscoveredMedia(rawUrl, hintType = "") {
  try {
    if (!rawUrl || typeof rawUrl !== "string" || rawUrl.startsWith("data:")) return;
    if (rawUrl.startsWith("blob:")) {
      const cleanUrl = rawUrl.split("#")[0];
      const meta = blobRegistry.get(cleanUrl);
      if (meta?.isMediaSource) return;
      if (meta) {
        dispatchDiscoveredBlob(cleanUrl, meta);
      } else {
        const innerUrl = cleanUrl.slice(5);
        const parsed = new URL(innerUrl, location.href);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        if (parsed.username || parsed.password) return;
        if (parsed.hostname === "169.254.169.254") return;
        dispatchDiscoveredBlob(cleanUrl, {
          size: 0,
          mimeType: hintType === "Audio" ? "audio/mpeg" : "video/mp4",
          fileName: "",
          isMediaSource: false
        });
      }
      return;
    }
    const parsed = new URL(rawUrl, location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    if (parsed.username || parsed.password) return;
    if (parsed.hostname === "169.254.169.254") return;
    let type = "";
    if (/\.mpd(?:$|[?#])/i.test(parsed.href)) type = "DASH";
    else if (/\.m3u8(?:$|[?#])/i.test(parsed.href)) type = "HLS";
    else if (hintType) type = hintType;
    else if (/\.(?:mp3|m4a|aac|ogg|opus|flac|wav)(?:$|[?#])/i.test(parsed.href)) type = "Audio";
    else if (/\.(?:vtt|srt|ass|ssa|ttml)(?:$|[?#])/i.test(parsed.href)) type = "Subtitle";
    else if (/\.(?:mp4|webm|mkv|m4v|mov|avi|flv)(?:$|[?#])/i.test(parsed.href)) type = "Video";
    else return;
    emitDiscoveredMedia({
      url: parsed.href,
      mediaType: type,
      referrer: resolveFrameHttpUrl()
    });
  } catch (_) {}
}

function inspectMediaElement(element) {
  if (!element) return;
  const tagName = (element.tagName || "").toUpperCase();
  if (tagName === "SOURCE") {
    const parentTag = (element.parentElement?.tagName || "").toUpperCase();
    const hint = parentTag === "AUDIO" ? "Audio" : "Video";
    const src = element.src || element.getAttribute?.("src") || "";
    if (src) dispatchDiscoveredMedia(src, hint);
    return;
  }
  if (tagName !== "VIDEO" && tagName !== "AUDIO") return;
  const tagHint = tagName === "AUDIO" ? "Audio" : "Video";
  const src = element.currentSrc || element.src || element.getAttribute?.("src") || "";
  if (src) dispatchDiscoveredMedia(src, tagHint);
  if (element.querySelectorAll) {
    for (const source of element.querySelectorAll("source")) {
      const sourceSrc = source.src || source.getAttribute?.("src") || "";
      if (sourceSrc) dispatchDiscoveredMedia(sourceSrc, tagHint);
    }
  }
}

// Register message & runtime listeners BEFORE injecting the page hook script so
// synchronous startup messages (pageHookReady, initial shadow scan) are never missed.
window.addEventListener("message", (event) => {
  // Cross-origin child <-> top frame bridge
  if (event.data?.source === FRAME_BRIDGE_SOURCE && event.data?.version === FRAME_BRIDGE_VERSION) {
    if (event.source === window) return;
    if (isTopFrame) {
      const token = typeof event.data.frameToken === "string" ? event.data.frameToken.trim() : "";
      if (!token || token.length > 128) return;

      if (event.data.type === "frameUnload") {
        frameRegistry.delete(token);
        return;
      }

      if (event.data.type === "frameMedia" && event.data.media && typeof event.data.media === "object") {
        const media = event.data.media;
        if (!isValidMediaOrBlobUrl(media.url)) return;
        const cleanUrl = media.url.startsWith("blob:") ? media.url.split("#")[0] : media.url;
        const mediaType = ALLOWED_FRAME_MEDIA_TYPES.has(media.mediaType) ? media.mediaType : "Media";
        const eventOrigin = (typeof event.origin === "string" && event.origin !== "null" && isValidHttpUrl(event.origin))
          ? event.origin
          : "";
        const safeFrameUrl = isValidHttpUrl(event.data.frameUrl) ? event.data.frameUrl : eventOrigin;
        const safeFrameTitle = typeof event.data.frameTitle === "string" ? event.data.frameTitle.trim().slice(0, 200) : "";
        const safeReferrer = isValidHttpUrl(media.referrer) ? media.referrer : (safeFrameUrl || resolveFrameHttpUrl());

        let frameEntry = frameRegistry.get(token);
        if (!frameEntry) {
          while (frameRegistry.size >= MAX_TRACKED_FRAMES) {
            const oldestFrame = frameRegistry.keys().next().value;
            if (!oldestFrame) break;
            frameRegistry.delete(oldestFrame);
          }
          frameEntry = {
            frameUrl: safeFrameUrl,
            frameTitle: safeFrameTitle,
            origin: eventOrigin,
            lastSeen: Date.now(),
            media: new Map()
          };
          frameRegistry.set(token, frameEntry);
        } else {
          if (safeFrameUrl) frameEntry.frameUrl = safeFrameUrl;
          if (safeFrameTitle) frameEntry.frameTitle = safeFrameTitle;
          if (eventOrigin) frameEntry.origin = eventOrigin;
          frameEntry.lastSeen = Date.now();
        }

        const normalizedItem = {
          url: cleanUrl,
          mediaType,
          size: typeof media.size === "number" && media.size > 0 && isFinite(media.size) ? media.size : 0,
          mimeType: typeof media.mimeType === "string" ? media.mimeType.trim().slice(0, 128).toLowerCase() : "",
          filename: typeof media.filename === "string" ? media.filename.trim().slice(0, 255) : "",
          isBlob: Boolean(media.isBlob || cleanUrl.startsWith("blob:")),
          referrer: safeReferrer,
          detectedAt: Date.now()
        };
        if (frameEntry.media.has(cleanUrl)) frameEntry.media.delete(cleanUrl);
        frameEntry.media.set(cleanUrl, normalizedItem);
        while (frameEntry.media.size > MAX_MEDIA_PER_FRAME) {
          const oldestUrl = frameEntry.media.keys().next().value;
          if (!oldestUrl) break;
          frameEntry.media.delete(oldestUrl);
        }

        // Only forward to extension runtime if child frame could not relay directly
        // (e.g. sandboxed/opaque iframe without extApi.runtime), avoiding duplicates.
        if (!event.data.relayedDirectly && typeof extApi?.runtime?.sendMessage === "function") {
          const relayMsg = {
            type: "discoveredMedia",
            url: normalizedItem.url,
            mediaType: normalizedItem.mediaType,
            referrer: normalizedItem.referrer,
            isSubframe: true,
            frameToken: token,
            frameUrl: frameEntry.frameUrl,
            frameTitle: frameEntry.frameTitle
          };
          if (normalizedItem.isBlob) {
            relayMsg.isBlob = true;
            relayMsg.size = normalizedItem.size;
            relayMsg.mimeType = normalizedItem.mimeType;
            relayMsg.filename = normalizedItem.filename;
          }
          try { extApi.runtime.sendMessage(relayMsg)?.catch?.(() => {}); } catch (_) {}
        }
      }
      return;
    }

    // Child frame: replay cached discoveries when top window signals readiness
    if (!isTopFrame && event.data.type === "topFrameReady") {
      const frameHttpUrl = resolveFrameHttpUrl();
      const frameTitleText = currentFrameTitle();
      for (const entry of frameLocalMedia.values()) {
        postEnvelopeToTop({
          source: FRAME_BRIDGE_SOURCE,
          version: FRAME_BRIDGE_VERSION,
          type: "frameMedia",
          frameToken,
          frameUrl: frameHttpUrl,
          frameTitle: frameTitleText,
          relayedDirectly: entry.relayedDirectly,
          media: entry.media
        });
      }
      return;
    }
    return;
  }

  if (event.source !== window || event.data?.source !== "qtidm-page-hook") return;
  if (event.data?.type === "pageHookReady") {
    pageHookActive = true;
    return;
  }
  if (event.data?.type === "discoveredMedia" && event.data?.url) {
    dispatchDiscoveredMedia(event.data.url, event.data.mediaType);
  }
  if (event.data?.type === "discoveredBlob" && event.data?.url) {
    blobRegistry.set(event.data.url, event.data);
    if (!event.data.isMediaSource) {
      dispatchDiscoveredBlob(event.data.url, event.data);
    }
  }
  if (event.data?.type === "refreshedBlob" && event.data?.origUrl) {
    const waiter = pendingBlobRefreshes.get(event.data.origUrl);
    if (waiter) {
      pendingBlobRefreshes.delete(event.data.origUrl);
      waiter(event.data.freshUrl || null);
    }
  }
  if (event.data?.type === "blobDownloadedInPage" && event.data?.requestId) {
    const waiter = pendingBlobDownloads.get(event.data.requestId);
    if (waiter) {
      pendingBlobDownloads.delete(event.data.requestId);
      waiter(Boolean(event.data.ok));
    }
  }
  if (event.data?.type === "swPullerResult" && event.data?.requestId) {
    const waiter = pendingSwRequests.get(event.data.requestId);
    if (waiter) {
      pendingSwRequests.delete(event.data.requestId);
      waiter(event.data.result || { ok: false, fallback: true });
    }
  }
});

if (isTopFrame) {
  try {
    const count = Math.min(Number(window.frames?.length) || 0, MAX_TRACKED_FRAMES);
    for (let i = 0; i < count; i++) {
      try {
        window.frames[i]?.postMessage?.({
          source: FRAME_BRIDGE_SOURCE,
          version: FRAME_BRIDGE_VERSION,
          type: "topFrameReady"
        }, "*");
      } catch (_) {}
    }
  } catch (_) {}
} else {
  addEventListener("pagehide", () => {
    postEnvelopeToTop({
      source: FRAME_BRIDGE_SOURCE,
      version: FRAME_BRIDGE_VERSION,
      type: "frameUnload",
      frameToken
    });
    try {
      extApi?.runtime?.sendMessage?.({
        type: "frameUnloaded",
        frameToken
      })?.catch?.(() => {});
    } catch (_) {}
  });
}

extApi.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (message.targetFrameToken && message.targetFrameToken !== frameToken) {
    return;
  }
  if (message.type === "refreshBlobUrl" && message.url) {
    const origUrl = message.url;
    const timer = setTimeout(() => {
      pendingBlobRefreshes.delete(origUrl);
      sendResponse({ ok: false, url: null });
    }, 3000);
    pendingBlobRefreshes.set(origUrl, (freshUrl) => {
      clearTimeout(timer);
      sendResponse({ ok: Boolean(freshUrl), url: freshUrl || null });
    });
    window.postMessage({
      source: "qtidm-content-bridge",
      type: "refreshBlob",
      url: origUrl
    }, "*");
    return true;
  }
  if (message.type === "downloadBlobInPage" && message.url) {
    const requestId = `dl-${++blobDownloadSeq}`;
    const timer = setTimeout(() => {
      pendingBlobDownloads.delete(requestId);
      sendResponse({ ok: false });
    }, 3000);
    pendingBlobDownloads.set(requestId, (ok) => {
      clearTimeout(timer);
      sendResponse({ ok });
    });
    window.postMessage({
      source: "qtidm-content-bridge",
      type: "downloadBlobInPage",
      requestId,
      url: message.url,
      filename: message.filename || ""
    }, "*");
    return true;
  }
  if (message.type === "swCheckScope" || message.type === "swPrepare"
      || message.type === "swPull" || message.type === "swRelease") {
    if (!hookActive()) {
      sendResponse({ ok: false, fallback: true, controlled: false, scope: "" });
      return;
    }
    const requestId = `sw-${++swRequestSeq}`;
    const timeoutMs = (message.type === "swPrepare" || message.type === "swPull") ? 15000 : 3000;
    const timer = setTimeout(() => {
      pendingSwRequests.delete(requestId);
      sendResponse({ ok: false, fallback: true, error: "ServiceWorker stream request timed out." });
    }, timeoutMs);
    pendingSwRequests.set(requestId, (result) => {
      clearTimeout(timer);
      sendResponse(result);
    });
    window.postMessage({
      source: "qtidm-content-bridge",
      type: "swCommand",
      requestId,
      operation: message.type,
      streamId: message.streamId || "",
      url: message.url || "",
      sequence: typeof message.sequence === "number" ? message.sequence : 0
    }, "*");
    return true;
  }
});

// Isolated-world open Shadow DOM fallback (used when strict CSP blocks inline <script>)
const MAX_ISOLATED_SHADOW_DEPTH = 12;
const observedOpenShadows = new WeakSet();
const MEDIA_EVENT_NAMES = ["play", "playing", "loadedmetadata", "canplay"];
let isolatedShadowObserver = null;

function onIsolatedMediaEvent(event) {
  inspectMediaElement(event.target);
}

for (const eventName of MEDIA_EVENT_NAMES) {
  document.addEventListener(eventName, onIsolatedMediaEvent, true);
}

function enrollIsolatedOpenShadowRoot(shadowRoot, depth = 0) {
  if (!shadowRoot || depth > MAX_ISOLATED_SHADOW_DEPTH || observedOpenShadows.has(shadowRoot)) return;
  observedOpenShadows.add(shadowRoot);
  try {
    if (typeof shadowRoot.addEventListener === "function") {
      for (const eventName of MEDIA_EVENT_NAMES) {
        shadowRoot.addEventListener(eventName, onIsolatedMediaEvent, true);
      }
    }
  } catch (_) {}
  try {
    if (!isolatedShadowObserver && typeof MutationObserver === "function") {
      isolatedShadowObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === "attributes" && mutation.attributeName === "src") {
            inspectMediaElement(mutation.target);
            continue;
          }
          for (const node of mutation.addedNodes || []) {
            if (node && node.nodeType === 1) {
              scanIsolatedTree(node, 0, true);
            }
          }
        }
      });
    }
    isolatedShadowObserver?.observe(shadowRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"]
    });
  } catch (_) {}
  scanIsolatedTree(shadowRoot, depth, true);
}

function scanIsolatedTree(root, depth = 0, includeOpenShadows = false) {
  if (!root || depth > MAX_ISOLATED_SHADOW_DEPTH) return;
  if (root.nodeType === 1) {
    inspectMediaElement(root);
    if (includeOpenShadows && root.shadowRoot) {
      enrollIsolatedOpenShadowRoot(root.shadowRoot, depth + 1);
    }
  }
  if (typeof root.querySelectorAll === "function") {
    for (const media of root.querySelectorAll("video, audio, source")) {
      inspectMediaElement(media);
    }
    if (includeOpenShadows) {
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          enrollIsolatedOpenShadowRoot(el.shadowRoot, depth + 1);
        }
      }
    }
  } else if (root.children) {
    for (const child of root.children) {
      scanIsolatedTree(child, depth, includeOpenShadows);
    }
  }
}

function hasOpenShadowRoot(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.shadowRoot) return true;
  if (typeof node.querySelectorAll === "function") {
    for (const el of node.querySelectorAll("*")) {
      if (el.shadowRoot) return true;
    }
  }
  return false;
}

try {
  const observer = new MutationObserver((mutations) => {
    let foundShadowInLightDom = false;
    let foundMediaInLightDom = false;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes || []) {
        if (node && node.nodeType === 1) {
          scanIsolatedTree(node, 0, !hookActive());
          if (hookActive()) {
            if (!foundShadowInLightDom && hasOpenShadowRoot(node)) {
              foundShadowInLightDom = true;
            }
            if (!foundMediaInLightDom) {
              const tag = String(node.tagName || "").toUpperCase();
              if (tag === "VIDEO" || tag === "AUDIO"
                  || (typeof node.querySelector === "function" && node.querySelector("video, audio"))) {
                foundMediaInLightDom = true;
              }
            }
          }
        }
      }
      if (mutation.type === "attributes" && mutation.attributeName === "src") {
        inspectMediaElement(mutation.target);
        if (hookActive() && !foundMediaInLightDom && mutation.target?.nodeType === 1) {
          const tag = String(mutation.target.tagName || "").toUpperCase();
          if (tag === "VIDEO" || tag === "AUDIO") foundMediaInLightDom = true;
        }
      }
    }
    if (foundShadowInLightDom) {
      try {
        window.postMessage({ source: "qtidm-content-bridge", type: "scanShadows" }, "*");
      } catch (_) {}
    }
    if (foundMediaInLightDom) {
      try {
        window.postMessage({ source: "qtidm-content-bridge", type: "sniffLightDomMedia" }, "*");
      } catch (_) {}
    }
  });
  const root = document.documentElement || document;
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
} catch (_) {}

// The page hook is page_hook.js, a MAIN-world content script, so a page CSP
// that blocks inline scripts cannot stop it. The hook marks documentElement
// and posts "pageHookReady"; either signal turns the flag on here.
try {
  if (document.documentElement?.getAttribute?.("data-qtidm-hook") === "1") pageHookActive = true;
} catch (_) {}

// The hook runs in another world, so its ready message can arrive before this
// script started listening. The document attribute never arrives late.
function hookActive() {
  if (pageHookActive) return true;
  try {
    if (document.documentElement?.getAttribute?.("data-qtidm-hook") === "1") {
      pageHookActive = true;
      return true;
    }
  } catch (_) {}
  return false;
}

// Fallback for a browser that ignores world: "MAIN", such as Firefox on
// Manifest V2. page_hook.js then refuses to mark the document, so put the hook
// in the page once, inline, from the same file. A strict page CSP can still
// block this, so the isolated-world scan below stays as the last fallback.
let inlineHookState = "idle";
async function injectHookInlineOnce() {
  if (inlineHookState !== "idle" || hookActive()) return;
  inlineHookState = "pending";
  let source = "";
  try {
    const response = await extApi?.runtime?.sendMessage?.({ type: "getPageHookSource" });
    if (typeof response?.source === "string") source = response.source;
  } catch (_) {}
  if (!source) {
    inlineHookState = "idle";
    return;
  }
  // The MAIN-world copy may have marked the document while the source loaded.
  if (hookActive()) {
    inlineHookState = "done";
    return;
  }
  try {
    const script = document.createElement("script");
    // A "</script" in the text must not close the element early. Inside a JS
    // string or regex, "<\/script" means the same as "</script".
    const safeSource = String(source).replace(/<\/script/gi, "<\\/script");
    script.textContent = `${safeSource}\n//# sourceURL=qtidm-page-hook.js`;
    (document.head || document.documentElement || document).appendChild(script);
    script.remove();
    inlineHookState = "done";
  } catch (_) {
    inlineHookState = "failed";
  }
}

// Wait one task, so a MAIN-world copy that runs second still wins.
try {
  setTimeout(() => { injectHookInlineOnce(); }, 50);
} catch (_) {}

// Initial Light DOM scan. The open Shadow DOM fallback runs only when the page
// hook is not there. The MAIN-world script starts at document_start too and the
// order between the two is not fixed, so wait one task before the fallback scan.
try {
  const initialScan = () => {
    if (hookActive()) return;
    scanIsolatedTree(document.documentElement || document, 0, true);
  };
  setTimeout(initialScan, 0);
  if (document.readyState === "loading" && typeof document.addEventListener === "function") {
    document.addEventListener("DOMContentLoaded", initialScan, { once: true });
  }
} catch (_) {}
