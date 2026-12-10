"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

// The page hook is a separate MAIN-world content script now, so a mock browser
// loads it from the same directory as the content bridge under test.
function pageHookSource(relativePath) {
  return fs.readFileSync(path.join(ROOT, path.dirname(relativePath), "page_hook.js"), "utf8");
}

function event() {
  const listeners = [];
  const filters = [];
  return {
    listeners,
    filters,
    addListener(listener, filter) {
      listeners.push(listener);
      filters.push(filter);
    }
  };
}

function browserApi(rootName) {
  const calls = [];
  const nativeMessages = [];
  let nativeError = null;
  let nativeDownloadError = null;
  const api = {
    runtime: {
      id: "qtidm-test-extension",
      getURL(resource) { return `chrome-extension://qtidm-test-extension/${resource}`; },
      onInstalled: event(),
      onMessage: event(),
      async sendMessage() { return { ok: true }; },
      async sendNativeMessage(_host, message) {
        calls.push("native");
        nativeMessages.push(message);
        if (nativeError) throw nativeError;
        if (nativeDownloadError && message.prepare !== true) throw nativeDownloadError;
        return { ok: true, prepared: message.prepare === true, accepted: message.prepare !== true };
      }
    },
    storage: {
      onChanged: event(),
      local: {
        async get() { return {}; },
        async set() {},
        async remove() {}
      }
    },
    contextMenus: {
      create(options) { api.contextMenus.created.push(options.id); },
      created: [],
      removeAll(callback) { api.contextMenus.created.length = 0; if (callback) callback(); },
      onClicked: event()
    },
    downloads: {
      onCreated: event(),
      async pause() { calls.push("pause"); },
      async resume() { calls.push("resume"); },
      async cancel() { calls.push("cancel"); },
      async removeFile() { calls.push("removeFile"); },
      async erase() { calls.push("erase"); },
      async download(options) {
        calls.push("download");
        for (const listener of api.downloads.onCreated.listeners) {
          listener({ id: 99, url: options.url });
        }
        return 99;
      }
    },
    cookies: {
      mockJar: [],
      async getAll(options = {}) {
        const url = options.url;
        if (!url || !api.cookies.mockJar.length) return api.cookies.mockJar || [];
        try {
          const target = new URL(url);
          const host = target.hostname.toLowerCase();
          return api.cookies.mockJar.filter((c) => {
            let domain = (c.domain || "").toLowerCase();
            if (domain.startsWith(".")) domain = domain.slice(1);
            if (c.hostOnly) return host === domain;
            return host === domain || host.endsWith("." + domain);
          });
        } catch (_) {
          return [];
        }
      }
    },
    tabs: {
      onRemoved: event(),
      async get() { return { url: "https://example.test/page" }; },
      async query() { return [{ id: 101, active: true, url: "https://video.example.test/watch" }]; },
      ...(rootName === "browser" ? {
        async executeScript(_tabId, _options) {
          return [["https://example.test/a.pdf", "https://example.test/b.pdf"]];
        }
      } : {})
    },
    ...(rootName === "chrome" ? {
      scripting: {
        async executeScript() {
          return [{ result: ["https://example.test/a.pdf", "https://example.test/b.pdf"] }];
        }
      },
      // Session rules only: a redirect rule that sends a file navigation to the
      // handoff page, and short-lived allow rules that give one URL back.
      declarativeNetRequest: {
        sessionRules: [],
        updateCalls: [],
        async updateSessionRules(options) {
          api.declarativeNetRequest.updateCalls.push(options);
          const removed = new Set(options.removeRuleIds || []);
          const kept = api.declarativeNetRequest.sessionRules.filter((rule) => !removed.has(rule.id));
          const added = (options.addRules || []).filter((rule) => !kept.some((other) => other.id === rule.id));
          api.declarativeNetRequest.sessionRules = kept.concat(added);
        },
        async getSessionRules() {
          return api.declarativeNetRequest.sessionRules;
        }
      }
    } : {}),
    webRequest: {
      onBeforeRequest: event(),
      onBeforeSendHeaders: event(),
      onHeadersReceived: event()
    }
  };
  api[rootName === "chrome" ? "action" : "browserAction"] = {
    async setBadgeText() {},
    async setTitle() {}
  };
  return {
    api,
    calls,
    nativeMessages,
    failNative(error) {
      nativeError = error;
    },
    failNativeAfterPrepare(error) {
      nativeDownloadError = error;
    }
  };
}

async function testVariant(relativePath, rootName) {
  const mock = browserApi(rootName);
  const context = {
    [rootName]: mock.api,
    URL,
    navigator: { userAgent: "qtIDM interception test" },
    btoa(value) { return Buffer.from(value, "binary").toString("base64"); },
    unescape,
    console: { error() {} }
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, relativePath), "utf8"),
    context,
    { filename: relativePath }
  );

  for (const eventName of ["onBeforeSendHeaders", "onHeadersReceived"]) {
    // Firefox registers a second, blocking response listener for downloads in
    // addition to the media listener, so check every registration.
    const types = mock.api.webRequest[eventName].filters.flatMap((filter) => filter?.types || []);
    assert.ok(
      types.includes("main_frame") && types.includes("sub_frame"),
      `${rootName} must observe headers for downloads initiated by frame navigation`
    );
  }

  assert.equal(
    context.responseFilename({
      responseHeaders: [
        { name: "Content-Disposition", value: "attachment; filename*=UTF-8''Persona%205%20Episode%2001.mp4" }
      ]
    }),
    "Persona 5 Episode 01.mp4"
  );
  assert.equal(
    context.mediaSuggestedFilename({}, { title: "Persona 5 Episode 01 :: Kwik" }),
    "Persona 5 Episode 01"
  );
  assert.equal(
    context.mediaSuggestedFilename({}, { title: "Steel Ball Run: JoJo's Bizarre Adventure Ep. 7 :: animepahe" }),
    "Steel Ball Run - JoJo's Bizarre Adventure Ep. 7"
  );
  assert.equal(
    context.mediaSuggestedFilename({}, { title: "Fate/stay night [Unlimited Blade Works] - Ep. 01" }),
    "Fate - stay night [Unlimited Blade Works] - Ep. 01"
  );
  assert.equal(
    context.mediaSuggestedFilename({}, { title: "Dr. STONE Season 3 Ep. 12" }),
    "Dr. STONE Season 3 Ep. 12"
  );
  assert.equal(
    context.mediaSuggestedFilename({ suggestedFilename: "uwu.m3u8" }, { title: "Steel Ball Run: JoJo's Bizarre Adventure Ep. 7 :: animepahe" }),
    "Steel Ball Run - JoJo's Bizarre Adventure Ep. 7"
  );
  assert.equal(
    context.mediaSuggestedFilename({}, { title: "Episode 01." }),
    "Episode 01"
  );
  assert.equal(
    context.mediaSuggestedFilename({ url: "https://example.test/stream/episode1.mp4" }, { title: "Persona 5 Episode 01" }),
    "Persona 5 Episode 01.mp4",
    "mediaSuggestedFilename must retain video extension from URL"
  );
  assert.equal(
    context.mediaSuggestedFilename({ type: "Audio" }, { title: "Podcast Episode 10" }),
    "Podcast Episode 10.mp3",
    "mediaSuggestedFilename must provide audio extension based on detected media type"
  );
  assert.equal(
    context.browserSuggestedFilename("document_without_ext", "https://example.test/files/manual.pdf"),
    "document_without_ext.pdf",
    "browserSuggestedFilename must preserve extension from URL if captured filename lacks one"
  );

  mock.api.webRequest.onBeforeSendHeaders.listeners[0]({
    requestId: "observed-request",
    tabId: 1,
    url: "https://example.test/archive.bin",
    requestHeaders: [
      { name: "Origin", value: "https://example.test" },
      { name: "Referer", value: "https://example.test/page" },
      { name: "Sec-Fetch-Site", value: "same-origin" }
    ]
  });
  await context.sendToHost(
    "https://example.test/archive.bin",
    { url: "https://fallback.invalid/" },
    "",
    {},
    "HLS",
    "Browser supplied name.mp4"
  );
  const sent = mock.nativeMessages.at(-1).downloads[0];
  assert.equal(sent.headers._qtidmMediaType, "HLS");
  assert.equal(sent.suggestedFilename, "Browser supplied name.mp4");
  assert.equal(sent.headers.Origin, "https://example.test");
  assert.equal(sent.headers.Referer, "https://example.test/page");
  assert.equal(sent.headers["Sec-Fetch-Site"], "same-origin");
  mock.calls.length = 0;

  await context.sendToHost(
    "https://cdn.example.test/fresh-stream.m3u8",
    { url: "https://player.example.test/watch/1" },
    "",
    {},
    "HLS"
  );
  const fallbackContext = mock.nativeMessages.at(-1).downloads[0];
  assert.equal(fallbackContext.headers.Referer, "https://player.example.test/watch/1");
  assert.equal(fallbackContext.headers.Origin, "https://player.example.test");
  mock.calls.length = 0;

  // Firefox registers a blocking download listener in addition to the media
  // listener, so feed every registration.
  for (const listener of mock.api.webRequest.onHeadersReceived.listeners) {
    listener({
      url: "https://example.test/archive.bin",
      responseHeaders: [
        { name: "Content-Disposition", value: 'attachment; filename="Server supplied name.mp4"' }
      ]
    });
  }

  const item = {
    id: 7,
    referrer: "https://example.test/page",
    filename: "/home/test/AnimePahe_Persona_5_the_Animation_01_BD_1080p_nks.mp4"
  };
  await context.redirectBrowserDownload(item, "https://example.test/archive.bin");
  assert.equal(
    mock.nativeMessages.at(-1).downloads[0].suggestedFilename,
    "AnimePahe_Persona_5_the_Animation_01_BD_1080p_nks.mp4"
  );
  assert.deepEqual(
    mock.calls,
    rootName === "chrome"
      ? ["native", "cancel", "removeFile", "erase", "native"]
      : ["native", "cancel", "erase", "native"],
    `${rootName} must cancel and erase the browser download before opening qtIDM's download dialog`
  );

  for (const copy of [1, 2, 37]) {
    await context.redirectBrowserDownload(
      { id: 7 + copy, referrer: "https://example.test/page", filename: `/home/test/Server supplied name(${copy}).mp4` },
      "https://example.test/archive.bin"
    );
    assert.equal(
      mock.nativeMessages.at(-1).downloads[0].suggestedFilename,
      "Server supplied name.mp4",
      `${rootName} must discard the browser's (${copy}) collision suffix`
    );
  }

  await context.redirectBrowserDownload(
    { id: 45, referrer: "https://example.test/page", filename: "" },
    "https://example.test/archive.bin"
  );
  assert.equal(mock.nativeMessages.at(-1).downloads[0].suggestedFilename, "Server supplied name.mp4");

  mock.calls.length = 0;
  mock.failNative(new Error("native host unavailable"));
  await assert.rejects(
    context.redirectBrowserDownload(item, "https://example.test/archive.bin"),
    /native host unavailable/
  );
  assert.deepEqual(
    mock.calls,
    ["native"],
    `${rootName} must leave the browser download alone when the native host is unavailable`
  );

  mock.failNative(null);
  mock.calls.length = 0;
  mock.failNativeAfterPrepare(new Error("application rejected download"));
  await assert.rejects(
    context.redirectBrowserDownload(
      { ...item, url: "https://example.test/archive.bin" },
      "https://example.test/archive.bin"
    ),
    /application rejected download/
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(
    mock.calls,
    [...(rootName === "chrome" ? ["native", "cancel", "removeFile", "erase"] : ["native", "cancel", "erase"]), "native", "download"],
    `${rootName} must restore a rejected browser download without intercepting the restoration`
  );

  // Phase B: Verify RFC 6265 scoped cookie forwarding across redirect & expiry filtering
  mock.calls.length = 0;
  mock.failNativeAfterPrepare(null);
  mock.api.cookies.mockJar = [
    { name: "shared_session", value: "s123", domain: ".example.test", hostOnly: false },
    { name: "auth_private", value: "secret456", domain: "auth.example.test", hostOnly: true },
    { name: "cdn_specific", value: "c789", domain: "cdn.example.test", hostOnly: true },
    { name: "expired_token", value: "dead", domain: ".example.test", hostOnly: false, expirationDate: Math.floor(Date.now() / 1000) - 3600 }
  ];
  await context.redirectBrowserDownload(
    { id: 88, url: "https://auth.example.test/download", finalUrl: "https://cdn.example.test/file.bin", referrer: "https://example.test/" },
    "https://cdn.example.test/file.bin"
  );
  const redirectedSent = mock.nativeMessages.at(-1).downloads[0];
  const cookieHeader = redirectedSent.headers.Cookie || "";
  assert.ok(cookieHeader.includes("shared_session=s123"), "Shared domain cookie must be forwarded across redirect");
  assert.ok(cookieHeader.includes("cdn_specific=c789"), "Destination host cookie must be forwarded");
  assert.ok(!cookieHeader.includes("auth_private"), "Host-only pre-redirect cookie must NOT leak to different host");
  assert.ok(!cookieHeader.includes("expired_token"), "Expired cookie must be rejected");

  assert.ok(Array.isArray(redirectedSent.cookies), "downloads must contain structured cookies array");
  assert.ok(redirectedSent.cookies.some((c) => c.name === "shared_session" && c.value === "s123" && c.domain === ".example.test" && c.hostOnly === false), "Structured shared cookie must be preserved");
  assert.ok(redirectedSent.cookies.some((c) => c.name === "cdn_specific" && c.value === "c789" && c.hostOnly === true), "Structured host-only cookie must be preserved");
  assert.ok(!redirectedSent.cookies.some((c) => c.name === "auth_private"), "Host-only pre-redirect cookie must NOT leak to different host in structured cookies");
  assert.ok(!redirectedSent.cookies.some((c) => c.name === "expired_token"), "Expired cookie must NOT be present in structured cookies");

  // Phase D: In-Page Media Bridge (discoveredMedia message handling & scheme validation)
  assert.ok(
    context.isDirectMediaResponse({
      type: "xmlhttprequest",
      url: "https://example.test/stream.mp4",
      responseHeaders: [{ name: "Content-Type", value: "video/mp4" }]
    }),
    "Direct media response must recognize video/mp4 fetched via XHR/fetch"
  );
  assert.ok(
    !context.isDirectMediaResponse({
      type: "xmlhttprequest",
      url: "https://example.test/segment_1.ts",
      responseHeaders: [{ name: "Content-Type", value: "video/mp2t" }]
    }),
    "Direct media response must not treat transport stream segments as standalone media"
  );

  const resolvedTabId = await context.resolveTabId({
    tabId: -1,
    initiator: "https://video.example.test"
  });
  assert.equal(resolvedTabId, 101, "Decoupled media request must resolve active tab by initiator origin");

  for (const listener of mock.api.runtime.onMessage.listeners) {
    let responseResult = null;
    await listener(
      { type: "discoveredMedia", url: "https://video.example.test/live/stream.m3u8", mediaType: "HLS", referrer: "https://video.example.test/watch" },
      { tab: { id: 101 } },
      (res) => { responseResult = res; }
    );
    // Invalid schemes must be dropped cleanly without error
    await listener(
      { type: "discoveredMedia", url: "javascript:alert(1)", mediaType: "HLS" },
      { tab: { id: 101 } },
      (res) => { responseResult = res; }
    );
    await listener(
      { type: "listMedia", tabId: 101 },
      {},
      (res) => { responseResult = res; }
    );
    mock.calls.length = 0;
    mock.nativeMessages.length = 0;
    await new Promise((resolve) => {
      listener(
        { type: "extractSocialMedia", tabId: 101, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
        {},
        (res) => { responseResult = res; resolve(); }
      );
    });
    assert.equal(responseResult?.ok, true);
    assert.equal(mock.nativeMessages.at(-1)?.type, "extractSocialMedia");
    assert.equal(mock.nativeMessages.at(-1)?.url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  }

  // Phase E: Verify dynamic MIME-to-extension resolution across containers without hardcoding
  assert.equal(context.extensionFromMime("audio/opus"), "opus");
  assert.equal(context.extensionFromMime("audio/webm; codecs=\"opus\""), "webm");
  assert.equal(context.extensionFromMime("video/webm; codecs=\"vp9\""), "webm");
  assert.equal(context.extensionFromMime("audio/flac"), "flac");
  assert.equal(context.extensionFromMime("audio/x-m4a"), "m4a");
  assert.equal(context.extensionFromMime("audio/mp4"), "m4a");
  assert.equal(context.extensionFromMime("audio/aac"), "aac");
  assert.equal(context.extensionFromMime("video/quicktime"), "mov");
  assert.equal(context.extensionFromMime("video/x-matroska"), "mkv");

  const opusItem = {
    url: "https://example.test/stream?id=audio-only",
    type: "Audio",
    contentType: "audio/opus"
  };
  assert.equal(context.mediaExtension(opusItem), "opus", "Opus audio stream without file extension in URL must resolve to .opus");
  assert.equal(
    context.mediaSuggestedFilename(opusItem, { title: "Podcast Deep Dive" }),
    "Podcast Deep Dive.opus",
    "Suggested filename for Opus audio must be .opus, never hardcoded to .mp3"
  );

  const webmItem = {
    url: "https://example.test/videoplayback?expire=999",
    type: "Video",
    contentType: "video/webm; codecs=\"vp9\""
  };
  assert.equal(context.mediaExtension(webmItem), "webm", "WebM video stream without file extension in URL must resolve to .webm");
  assert.equal(
    context.mediaSuggestedFilename(webmItem, { title: "4K Nature Documentary" }),
    "4K Nature Documentary.webm",
    "Suggested filename for WebM video must be .webm, never hardcoded to .mp4"
  );

  const flacItem = {
    url: "https://example.test/music/song.flac",
    type: "Audio",
    contentType: "audio/flac"
  };
  assert.equal(context.mediaExtension(flacItem), "flac", "FLAC stream must retain .flac extension");
  assert.equal(
    context.mediaSuggestedFilename(flacItem, { title: "Lossless Track" }),
    "Lossless Track.flac",
    "Suggested filename for FLAC audio must retain .flac"
  );

  // Mismatched title extension (e.g. author typed .mp4 in title, but stream is actually webm or opus)
  assert.equal(
    context.mediaSuggestedFilename(webmItem, { title: "Nature.mp4" }),
    "Nature.webm",
    "Mismatched container extension in title must be replaced with true stream container to prevent file corruption"
  );

  const downloadEntry = await context.makeDownloadEntry(
    "https://example.test/audio-stream",
    { url: "https://example.test/page" },
    "",
    {},
    "Audio",
    "Podcast.opus",
    "GET",
    "",
    "",
    "audio/opus"
  );
  assert.equal(downloadEntry.headers._qtidmMimeType, "audio/opus", "makeDownloadEntry must pass _qtidmMimeType");
  assert.equal(downloadEntry.headers._qtidmMediaType, "Audio", "makeDownloadEntry must pass _qtidmMediaType");

  // --- Blob & Object URL Interception Tests ---
  // 1. isExcluded with blob: URL
  assert.equal(
    context.isExcluded("blob:https://excluded.test/550e8400-e29b-41d4-a716-446655440000", { excludedHosts: "excluded.test" }),
    true,
    "isExcluded must correctly inspect hostname from blob: URLs"
  );
  assert.equal(
    context.isExcluded("blob:https://allowed.test/550e8400-e29b-41d4-a716-446655440000", { excludedHosts: "excluded.test" }),
    false,
    "isExcluded must not exclude non-matching blob: URLs"
  );

  // 2. mediaExtension for Document and Archive blobs
  assert.equal(context.mediaExtension({ type: "Document" }), "pdf", "mediaExtension must resolve Document to pdf");
  assert.equal(context.mediaExtension({ type: "Archive" }), "zip", "mediaExtension must resolve Archive to zip");
  assert.equal(context.mediaExtension({ type: "Video", suggestedFilename: "clip.webm" }), "webm", "mediaExtension must honor suggestedFilename extension");

  // 3. storeMedia with blob: URL
  const testStorage = {};
  mock.api.storage.local.get = async (k) => (k ? { [k]: testStorage[k] } : testStorage);
  mock.api.storage.local.set = async (obj) => Object.assign(testStorage, obj);
  if (mock.api.storage.session) {
    mock.api.storage.session.get = mock.api.storage.local.get;
    mock.api.storage.session.set = mock.api.storage.local.set;
  }

  const blobUrl = "blob:https://video.example.test/7c9e6679-7425-40de-944b-e07fc1f90ae7";
  await context.storeMedia({
    tabId: 101,
    url: blobUrl,
    isBlob: true,
    size: 52428800,
    mimeType: "video/mp4",
    filename: "DecryptedStream.mp4",
    mediaType: "Video"
  }, { captureMedia: true, excludedHosts: "", excludedExtensions: "" });

  const tabMediaKey = `qtidm-media-101`;
  const storedItems = testStorage[tabMediaKey];
  assert.ok(Array.isArray(storedItems) && storedItems.length > 0, "storeMedia must store blob: URLs in captureStorage");
  const storedBlob = storedItems[0];
  assert.equal(storedBlob.url, blobUrl);
  assert.equal(storedBlob.isBlob, true);
  assert.equal(storedBlob.size, 52428800);
  assert.equal(storedBlob.suggestedFilename, "DecryptedStream.mp4");
  assert.equal(storedBlob.type, "Video");

  // 4. downloadMedia with blob: URL (must use browser.downloads.download, not sendToHost)
  mock.calls.length = 0;
  let downloadedOptions = null;
  mock.api.downloads.download = async (opt) => {
    mock.calls.push("download");
    downloadedOptions = opt;
    return 102;
  };
  mock.api.tabs.get = async () => ({ id: 101, title: "Video Player Page", url: "https://video.example.test/watch" });

  let downloadResponse = null;
  for (const listener of mock.api.runtime.onMessage.listeners) {
    const replyPromise = new Promise((resolve) => {
      let resolved = false;
      const done = (val) => { if (!resolved) { resolved = true; downloadResponse = val; resolve(val); } };
      const res = listener({
        type: "downloadMedia",
        tabId: 101,
        index: 0,
        url: blobUrl
      }, {}, done);
      if (res instanceof Promise) res.then(done);
    });
    await replyPromise;
  }

  assert.deepEqual(mock.calls, ["download"], "downloadMedia for blob: URL must invoke browser.downloads.download directly");
  assert.equal(downloadedOptions.url, blobUrl);
  assert.equal(downloadedOptions.filename, "DecryptedStream.mp4");
  assert.ok(downloadResponse && downloadResponse.ok, "downloadMedia must return ok: true for blob download");

  // 5. downloadMedia with revoked blob URL and automatic refresh
  const revokedBlobUrl = "blob:https://video.example.test/revoked-uuid";
  await context.storeMedia({
    tabId: 101,
    url: revokedBlobUrl,
    isBlob: true,
    size: 1048576,
    filename: "Report.pdf",
    mediaType: "Document"
  }, { captureMedia: true });

  const freshBlobUrl = "blob:https://video.example.test/refreshed-uuid";
  mock.calls.length = 0;
  let downloadAttempts = 0;
  mock.api.downloads.download = async (opt) => {
    mock.calls.push("download");
    downloadAttempts++;
    if (opt.url === revokedBlobUrl) {
      throw new Error("ERR_FILE_NOT_FOUND");
    }
    return 103;
  };
  mock.api.tabs.sendMessage = async (_tabId, msg) => {
    if (msg.type === "refreshBlobUrl" && msg.url === revokedBlobUrl) {
      return { ok: true, url: freshBlobUrl };
    }
    return { ok: false };
  };

  downloadResponse = null;
  for (const listener of mock.api.runtime.onMessage.listeners) {
    const replyPromise = new Promise((resolve) => {
      let resolved = false;
      const done = (val) => { if (!resolved) { resolved = true; downloadResponse = val; resolve(val); } };
      const res = listener({
        type: "downloadMedia",
        tabId: 101,
        url: revokedBlobUrl
      }, {}, done);
      if (res instanceof Promise) res.then(done);
    });
    await replyPromise;
  }

  assert.equal(downloadAttempts, 2, "downloadMedia must retry with refreshed blob URL upon revocation");
  assert.ok(downloadResponse && downloadResponse.ok, "downloadMedia with refreshed blob must succeed");

  // 6. downloadMedia Tier 3 fallback: cross-origin downloads.download blocked -> downloadBlobInPage
  const partitionedBlobUrl = "blob:https://video.example.test/partitioned-uuid";
  await context.storeMedia({
    tabId: 101,
    url: partitionedBlobUrl,
    isBlob: true,
    size: 2097152,
    filename: "EncryptedBackup.zip",
    mediaType: "Archive"
  }, { captureMedia: true });

  mock.calls.length = 0;
  let inPageRequest = null;
  mock.api.downloads.download = async () => {
    mock.calls.push("download");
    throw new Error("Cross-origin blob URL blocked");
  };
  mock.api.tabs.sendMessage = async (_tabId, msg) => {
    if (msg.type === "refreshBlobUrl") {
      return { ok: true, url: "blob:https://video.example.test/partitioned-refreshed" };
    }
    if (msg.type === "downloadBlobInPage") {
      inPageRequest = msg;
      return { ok: true };
    }
    return { ok: false };
  };

  downloadResponse = null;
  for (const listener of mock.api.runtime.onMessage.listeners) {
    const replyPromise = new Promise((resolve) => {
      let resolved = false;
      const done = (val) => { if (!resolved) { resolved = true; downloadResponse = val; resolve(val); } };
      const res = listener({
        type: "downloadMedia",
        tabId: 101,
        url: partitionedBlobUrl
      }, {}, done);
      if (res instanceof Promise) res.then(done);
    });
    await replyPromise;
  }
  assert.ok(downloadResponse && downloadResponse.ok, "downloadMedia must fall back to downloadBlobInPage when downloads.download is blocked by origin partitioning");
  assert.equal(inPageRequest?.url, "blob:https://video.example.test/partitioned-refreshed");
  assert.equal(inPageRequest?.filename, "EncryptedBackup.zip");

  // 7. Cross-Origin Iframe lifecycle: frameId/frameUrl persistence, iframe Referer/Origin, targeted frameId blob refresh & frameUnloaded pruning
  const iframeHlsUrl = "https://edge.embed.test/hls/master.m3u8";
  const iframeBlobUrl = "blob:https://embed.cdn.test/iframe-blob-42";
  for (const listener of mock.api.runtime.onMessage.listeners) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const res = listener({
        type: "discoveredMedia",
        url: iframeHlsUrl,
        mediaType: "HLS",
        referrer: "about:blank",
        isSubframe: true,
        frameToken: "qtidm-frame-42",
        frameUrl: "https://embed.cdn.test/player/99",
        frameTitle: "Embedded Player"
      }, { tab: { id: 101, url: "https://video.example.test/watch" }, frameId: 42, url: "https://embed.cdn.test/player/99" }, fin);
      if (res instanceof Promise) res.then(fin);
    });
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const res = listener({
        type: "discoveredMedia",
        url: iframeBlobUrl,
        mediaType: "Video",
        isBlob: true,
        size: 4096000,
        mimeType: "video/mp4",
        filename: "IframeClip.mp4",
        isSubframe: true,
        frameToken: "qtidm-frame-42",
        frameUrl: "https://embed.cdn.test/player/99"
      }, { tab: { id: 101, url: "https://video.example.test/watch" }, frameId: 42, url: "https://embed.cdn.test/player/99" }, fin);
      if (res instanceof Promise) res.then(fin);
    });
  }

  const iframeItems = testStorage[tabMediaKey];
  const storedIframeHls = iframeItems.find((e) => e.url === iframeHlsUrl);
  const storedIframeBlob = iframeItems.find((e) => e.url === iframeBlobUrl);
  assert.equal(storedIframeHls?.frameId, 42, "Iframe HLS capture must persist sender.frameId");
  assert.equal(storedIframeHls?.isSubframe, true, "Iframe capture must be flagged isSubframe");
  assert.equal(storedIframeHls?.referrer, "https://embed.cdn.test/player/99", "about:blank referrer must fall back to HTTP(S) frameUrl");
  assert.equal(storedIframeBlob?.frameId, 42);
  assert.equal(storedIframeBlob?.frameToken, "qtidm-frame-42");

  // Downloading iframe HLS must forward the iframe's Referer and Origin (not top tab)
  mock.nativeMessages.length = 0;
  for (const listener of mock.api.runtime.onMessage.listeners) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const res = listener({ type: "downloadMedia", tabId: 101, url: iframeHlsUrl }, {}, fin);
      if (res instanceof Promise) res.then(fin);
    });
  }
  const iframeDownloadPayload = mock.nativeMessages.at(-1)?.downloads?.[0];
  assert.equal(iframeDownloadPayload?.headers?.Referer, "https://embed.cdn.test/player/99");
  assert.equal(iframeDownloadPayload?.headers?.Origin, "https://embed.cdn.test");

  // Downloading revoked iframe Blob must target { frameId: 42 } and pass targetFrameToken
  let capturedSendMessageArgs = null;
  mock.api.downloads.download = async (opt) => {
    if (opt.url === iframeBlobUrl) throw new Error("ERR_FILE_NOT_FOUND");
    return 104;
  };
  mock.api.tabs.sendMessage = async (tabId, msg, opts) => {
    capturedSendMessageArgs = { tabId, msg, opts };
    return { ok: true, url: "blob:https://embed.cdn.test/iframe-blob-42-fresh" };
  };
  for (const listener of mock.api.runtime.onMessage.listeners) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const res = listener({ type: "downloadMedia", tabId: 101, url: iframeBlobUrl }, {}, fin);
      if (res instanceof Promise) res.then(fin);
    });
  }
  assert.equal(capturedSendMessageArgs?.opts?.frameId, 42, "Blob refresh for iframe capture must target owning frameId");
  assert.equal(capturedSendMessageArgs?.msg?.targetFrameToken, "qtidm-frame-42");

  // frameUnloaded must prune dead blob: capture from frame 42 while preserving live HTTP(S) HLS capture
  for (const listener of mock.api.runtime.onMessage.listeners) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const res = listener({
        type: "frameUnloaded",
        frameToken: "qtidm-frame-42"
      }, { tab: { id: 101 }, frameId: 42 }, fin);
      if (res instanceof Promise) res.then(fin);
    });
  }
  assert.ok(!testStorage[tabMediaKey].some((e) => e.url === iframeBlobUrl), "frameUnloaded must prune dead blob: captures from unloaded iframe");
  assert.ok(testStorage[tabMediaKey].some((e) => e.url === iframeHlsUrl), "frameUnloaded must preserve valid HTTP(S) streams from unloaded iframe");

  // 8. ServiceWorker Stream Puller end-to-end orchestration in background worker
  const swUrl = "https://mega.example.test/sw-stream/file-1";
  const swSourceBytes = Buffer.alloc(70000);
  for (let i = 0; i < swSourceBytes.length; i++) swSourceBytes[i] = (i * 19 + 7) & 0xFF;
  const swChunkBuffers = [
    swSourceBytes.subarray(0, 32768),
    swSourceBytes.subarray(32768, 65536),
    swSourceBytes.subarray(65536)
  ];
  let swReleased = false;
  mock.nativeMessages.length = 0;
  mock.calls.length = 0;
  mock.api.tabs.sendMessage = async (_tabId, msg) => {
    if (msg.type === "swCheckScope") {
      return { ok: true, controlled: msg.url === swUrl, scope: "https://mega.example.test/" };
    }
    if (msg.type === "swPrepare") {
      return {
        ok: true,
        streamId: msg.streamId,
        url: swUrl,
        mime: "application/zip",
        disposition: 'attachment; filename="MegaDecrypted.zip"',
        length: swSourceBytes.length
      };
    }
    if (msg.type === "swPull") {
      if (msg.sequence < swChunkBuffers.length) {
        const buf = swChunkBuffers[msg.sequence];
        return { ok: true, streamId: msg.streamId, sequence: msg.sequence, end: false, data: buf.toString("base64"), bytes: buf.length };
      }
      return { ok: true, streamId: msg.streamId, sequence: msg.sequence, end: true, data: "", bytes: 0 };
    }
    if (msg.type === "swRelease") {
      swReleased = true;
      return { ok: true };
    }
    return { ok: false };
  };

  await context.redirectBrowserDownload(
    { id: 501, tabId: 101, url: swUrl, filename: "", mime: "application/zip" },
    swUrl
  );
  // Untyped messages are the prepare request that opens the native host before
  // the browser download is cancelled.
  const swMessages = mock.nativeMessages.filter((m) => typeof m.type === "string");
  const swNativeTypes = swMessages.map((m) => m.type);
  assert.deepEqual(
    swNativeTypes,
    ["swStreamBegin", "swStreamChunk", "swStreamChunk", "swStreamChunk", "swStreamFinish"],
    `${rootName} must stream ServiceWorker-controlled downloads in 32 KiB chunks over Native Messaging`
  );
  assert.equal(swMessages[0].filename, "MegaDecrypted.zip");
  assert.equal(swMessages[0].expectedSize, 70000);
  assert.equal(swMessages[4].totalBytes, 70000);
  const reassembled = Buffer.concat(
    swMessages
      .filter((m) => m.type === "swStreamChunk")
      .map((m) => Buffer.from(m.data, "base64"))
  );
  assert.ok(reassembled.equals(swSourceBytes), "Reassembled ServiceWorker stream chunks must match original bytes exactly");

  // Mid-stream failure must send BOTH swRelease to tab AND swStreamAbort to native host
  swReleased = false;
  mock.nativeMessages.length = 0;
  const origSendNative = mock.api.runtime.sendNativeMessage;
  mock.api.runtime.sendNativeMessage = async (host, msg) => {
    if (msg.type === "swStreamChunk" && msg.sequence === 1) {
      mock.nativeMessages.push(msg);
      return { ok: false, message: "disk full" };
    }
    return origSendNative(host, msg);
  };
  await assert.rejects(
    context.pullServiceWorkerStream(101, swUrl, "FailTest.zip"),
    /disk full/
  );
  assert.equal(swReleased, true, "Mid-stream failure must release tab ReadableStream reader");
  assert.equal(
    mock.nativeMessages.filter((m) => typeof m.type === "string").at(-1)?.type,
    "swStreamAbort",
    "Mid-stream failure must abort native host stream session"
  );
  mock.api.runtime.sendNativeMessage = origSendNative;

  // Selected links batch dispatch & empty selection error handling
  mock.nativeMessages.length = 0;
  for (const listener of mock.api.contextMenus.onClicked.listeners) {
    listener(
      { menuItemId: "qtidm-selected-links", frameId: 0, frameUrl: "https://example.test/frame" },
      { id: 7, url: "https://example.test/page" }
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const batchMsg = mock.nativeMessages.at(-1);
  assert.ok(Array.isArray(batchMsg?.downloads) && batchMsg.downloads.length === 2, "qtidm-selected-links must dispatch selected URLs as a batch");
  assert.equal(batchMsg.downloads[0].url, "https://example.test/a.pdf");
  assert.equal(batchMsg.downloads[1].url, "https://example.test/b.pdf");
  assert.equal(batchMsg.downloads[0].headers.Referer, "https://example.test/frame");
  await assert.rejects(
    context.sendBatchToHost([], { url: "https://example.test/page" }),
    /No downloadable HTTP, HTTPS, or FTP links were found in the selection/
  );
}

async function testContentBridge(relativePath) {
  const sentMessages = [];
  const runtimeListeners = [];
  const windowListeners = new Map();
  const docListeners = new Map();
  const clickedAnchors = [];
  let blobIdCounter = 0;
  const liveObjectUrls = new Set();

  class FakeFile {
    constructor(parts, name, opts = {}) {
      this.name = name;
      this.type = opts.type || "";
      this.size = opts.size ?? parts.reduce((sum, p) => sum + String(p).length, 0);
    }
  }
  class FakeMediaSource {}
  class FakeAnchor {
    constructor() {
      this.href = "";
      this.download = "";
      this.style = {};
      this.removed = false;
    }
    click() {
      clickedAnchors.push({ href: this.href, download: this.download, internal: !!this.__qtidmInternalDownload });
    }
    remove() { this.removed = true; }
  }

  const docEl = {
    appendChild(node) { return node; }
  };

  function makeURLCtor() {
    class MockURL extends URL {}
    MockURL.createObjectURL = function(target) {
      const id = ++blobIdCounter;
      const url = `blob:https://app.example.test/uuid-${id}`;
      liveObjectUrls.add(url);
      return url;
    };
    MockURL.revokeObjectURL = function(url) {
      liveObjectUrls.delete(url);
    };
    return MockURL;
  }

  const MockURL = makeURLCtor();
  let vmGlobal = null;
  const context = {
    URL: MockURL,
    File: FakeFile,
    MediaSource: FakeMediaSource,
    HTMLAnchorElement: FakeAnchor,
    XMLHttpRequest: { prototype: { open() {} } },
    MutationObserver: class { observe() {} },
    location: { href: "https://app.example.test/workspace" },
    setTimeout(fn, ms) {
      if (ms >= 1000) return { fn, ms }; // keep long timers inactive in synchronous tests
      return global.setTimeout(fn, ms);
    },
    clearTimeout(id) { if (typeof id !== "object") global.clearTimeout(id); },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage(data) {
      for (const fn of windowListeners.get("message") || []) {
        fn({ source: vmGlobal, data });
      }
    },
    document: {
      documentElement: docEl,
      head: docEl,
      body: docEl,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      createElement(tag) {
        const upper = String(tag).toUpperCase();
        if (upper === "A") return new FakeAnchor();
        return { tagName: upper, textContent: "", remove() {} };
      }
    },
    chrome: {
      runtime: {
        async sendMessage(msg) { if (msg?.type === "getSettings") return { ok: true }; sentMessages.push(msg); return { ok: true }; },
        onMessage: { addListener(fn) { runtimeListeners.push(fn); } }
      },
      storage: { onChanged: { addListener() {} } }
    },
    fetch: async () => ({})
  };
  context.window = context;
  context.globalThis = context;

  vm.createContext(context);
  vmGlobal = vm.runInContext("this", context);
  const bridgeSource = fs.readFileSync(path.join(ROOT, relativePath), "utf8");
  assert.ok(
    !/__qtidmHookInstalled/.test(bridgeSource),
    `${relativePath} must load the page hook from page_hook.js, not from an inline copy`
  );
  assert.ok(
    /getPageHookSource/.test(bridgeSource),
    `${relativePath} must ask the background for the one-time inline fallback`
  );
  vm.runInContext(bridgeSource, context, { filename: relativePath });
  vm.runInContext(pageHookSource(relativePath), context, { filename: `${relativePath}#page-hook` });

  // 1. Native toString() masking
  assert.equal(context.URL.createObjectURL.toString(), "function createObjectURL() { [native code] }");
  assert.equal(context.URL.revokeObjectURL.toString(), "function revokeObjectURL() { [native code] }");
  assert.equal(context.HTMLAnchorElement.prototype.click.toString(), "function click() { [native code] }");

  // 2. Noise blobs must be ignored (Web Worker JS, CSS, SVG, tiny PNG icon)
  sentMessages.length = 0;
  context.URL.createObjectURL({ size: 8192, type: "application/javascript" });
  context.URL.createObjectURL({ size: 4096, type: "text/css" });
  context.URL.createObjectURL({ size: 2048, type: "image/svg+xml" });
  context.URL.createObjectURL({ size: 512, type: "image/png" });
  assert.equal(sentMessages.length, 0, `${relativePath} must ignore noisy JS/CSS/SVG/tiny-icon blobs`);

  // 3. Real downloadable File with MIME parameters must be captured
  const pdfFile = new FakeFile(["%PDF-1.7"], "Invoice_2026.pdf", { type: "application/pdf; charset=utf-8", size: 4096 });
  const pdfUrl = context.URL.createObjectURL(pdfFile);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, pdfUrl);
  assert.equal(sentMessages[0].mediaType, "Document");
  assert.equal(sentMessages[0].filename, "Invoice_2026.pdf");
  assert.equal(sentMessages[0].size, 4096);

  // 4. MediaSource object URLs must NEVER be dispatched even when attached to <video>
  sentMessages.length = 0;
  const mseUrl = context.URL.createObjectURL(new FakeMediaSource());
  assert.equal(sentMessages.length, 0, "MediaSource createObjectURL must not emit downloadable media");
  assert.equal(context.__qtidm_blobs.get(mseUrl).blob, null, "MediaSource object must not be strongly retained in RAM");
  context.inspectMediaElement({ tagName: "VIDEO", currentSrc: mseUrl, src: mseUrl });
  assert.equal(sentMessages.length, 0, "inspectMediaElement must not dispatch MediaSource blob URLs as downloadable video");

  // 5. Premature revocation + refreshBlobUrl must regenerate a live URL without duplicate discovery
  context.URL.revokeObjectURL(pdfUrl);
  assert.equal(liveObjectUrls.has(pdfUrl), false);
  const bytesBeforeRefresh = context.__qtidm_blobs.stats().totalCachedBytes;
  sentMessages.length = 0;
  let refreshReply = null;
  runtimeListeners[0]({ type: "refreshBlobUrl", url: pdfUrl }, {}, (res) => { refreshReply = res; });
  assert.equal(refreshReply?.ok, true, "refreshBlobUrl must succeed for prematurely revoked cached blob");
  assert.ok(refreshReply.url && refreshReply.url !== pdfUrl && liveObjectUrls.has(refreshReply.url));
  assert.equal(sentMessages.length, 0, "refreshBlobUrl must not emit a duplicate discoveredMedia item");
  assert.equal(context.__qtidm_blobs.stats().totalCachedBytes, bytesBeforeRefresh, "refreshBlobUrl must not double-count cached bytes");

  // 6. Unknown URL refresh must fail immediately (not wait for timeout)
  let missingReply = null;
  runtimeListeners[0]({ type: "refreshBlobUrl", url: "blob:https://app.example.test/nonexistent" }, {}, (res) => { missingReply = res; });
  assert.equal(missingReply?.ok, false);
  assert.equal(missingReply?.url, null);

  // 7. Oversized (>100 MiB) blob must still be reported with true size without wiping existing cache
  sentMessages.length = 0;
  const hugeUrl = context.URL.createObjectURL({ size: 150 * 1024 * 1024, type: "video/mp4" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].size, 150 * 1024 * 1024);
  assert.equal(sentMessages[0].mediaType, "Video");
  assert.equal(context.__qtidm_blobs.get(hugeUrl).blob, null, "Oversized blob must not be retained in RAM");
  assert.ok(context.__qtidm_blobs.get(pdfUrl)?.blob, "Oversized blob must not evict existing cached blobs");

  // 8. Anchor click filename enrichment for unnamed Blob
  sentMessages.length = 0;
  const unnamedZipUrl = context.URL.createObjectURL({ size: 128 * 1024, type: "application/zip" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].filename, "");
  const pageAnchor = context.document.createElement("a");
  pageAnchor.href = unnamedZipUrl;
  pageAnchor.download = "ExportedData.zip";
  pageAnchor.click();
  assert.equal(sentMessages.length, 2, "Programmatic anchor click must update blob filename");
  assert.equal(sentMessages[1].filename, "ExportedData.zip");

  // 9. A download link is stopped before the browser starts a download, and a
  // normal page link is left alone.
  const clickListeners = windowListeners.get("click") || [];
  assert.ok(clickListeners.length > 0, `${relativePath} must listen for clicks`);
  const makeLink = (href) => ({
    href,
    download: "",
    hasAttribute(name) { return name === "href"; },
    matches(selector) { return selector === "a[href]"; },
    closest(selector) { return selector === "a[href]" ? this : null; }
  });
  const clickLink = (href) => {
    const link = makeLink(href);
    const state = { prevented: 0, stopped: 0 };
    const event = {
      target: link,
      composedPath: () => [link],
      preventDefault() { state.prevented += 1; },
      stopImmediatePropagation() { state.stopped += 1; }
    };
    for (const listener of clickListeners) listener(event);
    return state;
  };

  sentMessages.length = 0;
  const stoppedDownload = clickLink("https://files.example.test/release/app.zip");
  assert.equal(stoppedDownload.prevented, 1, `${relativePath} must stop a download link before the browser acts`);
  assert.equal(stoppedDownload.stopped, 1);
  const intent = sentMessages.find((message) => message.type === "downloadIntent");
  assert.ok(intent, `${relativePath} must report the download intent to the background`);
  assert.equal(intent.url, "https://files.example.test/release/app.zip");
  assert.equal(intent.filename, "");

  sentMessages.length = 0;
  const normalPage = clickLink("https://files.example.test/docs/index.html");
  assert.equal(normalPage.prevented, 0, "an ordinary page link must keep its default action");
  assert.equal(sentMessages.length, 0);

  // 9. downloadBlobInPage must refresh revoked blob and click a hidden anchor
  clickedAnchors.length = 0;
  let inPageReply = null;
  runtimeListeners[0]({ type: "downloadBlobInPage", url: pdfUrl, filename: "Invoice_2026.pdf" }, {}, (res) => { inPageReply = res; });
  assert.equal(inPageReply?.ok, true);
  assert.equal(clickedAnchors.length, 1);
  assert.equal(clickedAnchors[0].download, "Invoice_2026.pdf");
  assert.ok(liveObjectUrls.has(clickedAnchors[0].href), "downloadBlobInPage must use a live refreshed URL for revoked blobs");
}

async function testShadowDomTraversal(relativePath) {
  function createMockDomEnv({ installPageHook = true, preExistingOpenShadowUrl = "" } = {}) {
    const sentMessages = [];
    const windowListeners = new Map();
    const docListeners = new Map();
    const observers = [];
    let blobSeq = 0;

    function notifyObservers(target, mutation) {
      for (const obs of observers) {
        if (obs.targets.has(target)) {
          obs.callback([mutation]);
        }
      }
    }

    function matchSimpleSelector(node, selector) {
      if (!node || node.nodeType !== 1) return false;
      const parts = selector.split(",").map((s) => s.trim().toLowerCase());
      const tag = String(node.tagName || "").toLowerCase();
      for (const part of parts) {
        if (part === "*") return true;
        if (part === tag) return true;
        if (part === "a[href^='qtidm:']" && tag === "a" && String(node.href || "").startsWith("qtidm:")) return true;
        if (part === "a[href^='blob:'][download]" && tag === "a" && String(node.href || "").startsWith("blob:") && Boolean(node.download || node.getAttribute("download"))) return true;
      }
      return false;
    }

    class MockNode {
      constructor(tagName = "", nodeType = 1) {
        this.tagName = tagName.toUpperCase();
        this.nodeType = nodeType;
        this.children = [];
        this.parentElement = null;
        this.rootRef = null;
        this.shadowRoot = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.isConnected = false;
      }
      setAttribute(name, val) {
        const lower = String(name).toLowerCase();
        this.attributes.set(lower, String(val));
        if (lower === "src") this.src = String(val);
        if (lower === "href") this.href = String(val);
        if (lower === "download") this.download = String(val);
        const root = this.getRootNode();
        notifyObservers(root, { type: "attributes", attributeName: lower, target: this });
      }
      getAttribute(name) {
        return this.attributes.get(String(name).toLowerCase()) ?? null;
      }
      removeAttribute(name) {
        this.attributes.delete(String(name).toLowerCase());
      }
      getRootNode() {
        let cur = this;
        while (cur.parentElement) cur = cur.parentElement;
        return cur.rootRef || cur;
      }
      appendChild(child) {
        if (child.tagName === "SCRIPT") return child;
        child.parentElement = this.nodeType === 1 ? this : null;
        child.rootRef = this.nodeType === 11 ? this : this.getRootNode();
        child.isConnected = this.isConnected || this.nodeType === 11;
        this.children.push(child);
        const root = this.nodeType === 11 ? this : this.getRootNode();
        notifyObservers(root, { type: "childList", addedNodes: [child], target: this });
        return child;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      dispatchCaptureEvent(type, targetEl, extra = {}) {
        const eventObj = {
          type,
          target: targetEl,
          preventDefault() { this.defaultPrevented = true; },
          stopImmediatePropagation() { this.stopped = true; },
          ...extra
        };
        for (const fn of this.listeners.get(type) || []) {
          fn(eventObj);
        }
        return eventObj;
      }
      matches(selector) {
        return matchSimpleSelector(this, selector);
      }
      closest(selector) {
        let cur = this;
        while (cur) {
          if (cur.nodeType === 1 && matchSimpleSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(selector) {
        const results = [];
        const walk = (n) => {
          for (const child of n.children) {
            if (matchSimpleSelector(child, selector)) results.push(child);
            walk(child);
          }
        };
        walk(this);
        return results;
      }
      remove() {}
    }

    class MockShadowRoot extends MockNode {
      constructor(host, mode) {
        super("#shadow-root", 11);
        this.host = host;
        this.mode = mode;
      }
    }

    class MockElement extends MockNode {
      attachShadow(init) {
        if (!init || (init.mode !== "open" && init.mode !== "closed")) {
          throw new TypeError("Invalid shadow mode");
        }
        const sr = new MockShadowRoot(this, init.mode);
        if (init.mode === "open") this.shadowRoot = sr;
        return sr;
      }
    }

    class MockMutationObserver {
      constructor(callback) {
        this.callback = callback;
        this.targets = new Set();
        observers.push(this);
      }
      observe(target) {
        this.targets.add(target);
      }
      disconnect() {
        this.targets.clear();
      }
    }

    class MockMediaSource {}
    class MockAnchor extends MockElement {
      constructor() { super("A", 1); this.href = ""; this.download = ""; this.style = {}; }
      click() {}
    }

    class MockURL extends URL {}
    MockURL.createObjectURL = function() {
      return `blob:https://shadow.example.test/blob-${++blobSeq}`;
    };
    MockURL.revokeObjectURL = function() {};

    const docElement = new MockElement("HTML", 1);
    docElement.isConnected = true;

    if (preExistingOpenShadowUrl) {
      const host = new MockElement("PRE-EXISTING-PLAYER", 1);
      const sr = new MockShadowRoot(host, "open");
      host.shadowRoot = sr;
      const vid = new MockElement("VIDEO", 1);
      vid.src = preExistingOpenShadowUrl;
      sr.children.push(vid);
      vid.rootRef = sr;
      docElement.children.push(host);
      host.parentElement = docElement;
      host.isConnected = true;
    }

    let vmGlobal = null;
    const context = {
      URL: MockURL,
      Element: MockElement,
      MediaSource: MockMediaSource,
      HTMLAnchorElement: MockAnchor,
      XMLHttpRequest: { prototype: { open() {} } },
      MutationObserver: MockMutationObserver,
      location: { href: "https://shadow.example.test/watch" },
      setTimeout(fn, ms) {
        if (ms >= 1000) return { fn, ms };
        return global.setTimeout(fn, ms);
      },
      clearTimeout(id) { if (typeof id !== "object") global.clearTimeout(id); },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      postMessage(data) {
        for (const fn of windowListeners.get("message") || []) {
          fn({ source: vmGlobal, data });
        }
      },
      document: {
        readyState: "complete",
        documentElement: docElement,
        head: docElement,
        body: docElement,
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
        createElement(tag) {
          const upper = String(tag).toUpperCase();
          if (upper === "A") return new MockAnchor();
          return new MockElement(upper, 1);
        }
      },
      chrome: {
        runtime: {
          async sendMessage(msg) { if (msg?.type === "getSettings") return { ok: true }; sentMessages.push(msg); return { ok: true }; },
          onMessage: { addListener() {} }
        }
      },
      fetch: async () => ({})
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vmGlobal = vm.runInContext("this", context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, relativePath), "utf8"), context, { filename: relativePath });
    if (installPageHook) {
      vm.runInContext(pageHookSource(relativePath), context, { filename: `${relativePath}#page-hook` });
    }
    return { context, sentMessages, windowListeners, docElement, MockElement, MockShadowRoot, MockAnchor, MockMediaSource };
  }

  // --- A. Full Main-World Page Hook Shadow DOM Tests ---
  const env = createMockDomEnv({
    installPageHook: true,
    preExistingOpenShadowUrl: "https://cdn.example.test/preexisting-dsd.mp4"
  });
  const { context, sentMessages, windowListeners, docElement, MockElement, MockShadowRoot, MockMediaSource } = env;

  // 1. Pre-existing open Shadow DOM discovered EXACTLY ONCE (zero duplicate observers) & DOM attribute cleaned up
  assert.equal(docElement.getAttribute("data-qtidm-hook"), "1", "The hook must mark the document so a late content script learns that it ran");
  assert.equal(sentMessages.length, 1, `${relativePath} must report pre-existing open Shadow DOM media exactly once without duplication`);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/preexisting-dsd.mp4");
  assert.equal(sentMessages[0].mediaType, "Video");

  // 2. Native toString() masking on Element.prototype.attachShadow
  assert.equal(context.Element.prototype.attachShadow.toString(), "function attachShadow() { [native code] }");

  // 3. Open Shadow DOM on detached custom element (attached in constructor before connecting)
  sentMessages.length = 0;
  const openHost = new MockElement("YTD-PLAYER", 1);
  assert.equal(openHost.isConnected, false);
  const openShadow = openHost.attachShadow({ mode: "open" });
  assert.equal(context.__qtidm_shadow.isObserved(openShadow), true, "Detached open shadow root must be enrolled immediately");
  const countAfterOpen = context.__qtidm_shadow.stats().enrolledCount;
  assert.equal(context.__qtidm_shadow.enroll(openShadow), false, "Re-enrolling same shadow root must be idempotent");
  assert.equal(context.__qtidm_shadow.stats().enrolledCount, countAfterOpen);

  // Dynamically add <video> inside open Shadow DOM
  const shadowVideo = new MockElement("VIDEO", 1);
  shadowVideo.src = "https://cdn.example.test/shadow-video.mp4";
  openShadow.appendChild(shadowVideo);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/shadow-video.mp4");
  assert.equal(sentMessages[0].mediaType, "Video");

  // Mutating src attribute to .m3u8 must classify as HLS (not downgraded to Video)
  sentMessages.length = 0;
  shadowVideo.setAttribute("src", "https://cdn.example.test/live/master.m3u8");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/live/master.m3u8");
  assert.equal(sentMessages[0].mediaType, "HLS");

  // Mutating src attribute on <img> inside Shadow DOM must be ignored
  sentMessages.length = 0;
  const shadowImg = new MockElement("IMG", 1);
  openShadow.appendChild(shadowImg);
  shadowImg.setAttribute("src", "https://cdn.example.test/poster.jpg");
  assert.equal(sentMessages.length, 0, "<img> src mutations inside Shadow DOM must never emit media discoveries");

  // <source> appended inside <audio> in Shadow DOM
  sentMessages.length = 0;
  const shadowAudio = new MockElement("AUDIO", 1);
  openShadow.appendChild(shadowAudio);
  const audioSource = new MockElement("SOURCE", 1);
  audioSource.src = "https://cdn.example.test/podcast.flac";
  shadowAudio.appendChild(audioSource);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/podcast.flac");
  assert.equal(sentMessages[0].mediaType, "Audio");

  // 4. Closed Shadow DOM: preserves host.shadowRoot === null AND captures playback events
  sentMessages.length = 0;
  const closedHost = new MockElement("DRM-PLAYER", 1);
  const closedShadow = closedHost.attachShadow({ mode: "closed" });
  assert.equal(closedHost.shadowRoot, null, "Closed shadow root encapsulation must not be violated");
  assert.equal(context.__qtidm_shadow.isObserved(closedShadow), true, "Closed shadow root must be enrolled");
  const closedVideo = new MockElement("VIDEO", 1);
  closedVideo.currentSrc = "https://cdn.example.test/closed-stream.webm";
  closedShadow.dispatchCaptureEvent("play", closedVideo);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/closed-stream.webm");
  assert.equal(sentMessages[0].mediaType, "Video");

  // Closed Shadow DOM click on <a href="blob:..." download="..."> enriches filename
  sentMessages.length = 0;
  const closedBlobUrl = context.URL.createObjectURL({ size: 256 * 1024, type: "application/pdf" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].filename, "");
  const closedAnchor = new MockElement("A", 1);
  closedAnchor.href = closedBlobUrl;
  closedAnchor.setAttribute("download", "ClosedShadowReport.pdf");
  closedShadow.dispatchCaptureEvent("click", closedAnchor);
  assert.equal(sentMessages.length, 2, "Click inside closed Shadow DOM must enrich blob download filename");
  assert.equal(sentMessages[1].filename, "ClosedShadowReport.pdf");

  // 5. Nested Shadow DOMs (3 levels deep: open -> closed -> open)
  sentMessages.length = 0;
  const level1 = new MockElement("APP-SHELL", 1);
  const sr1 = level1.attachShadow({ mode: "open" });
  const level2 = new MockElement("MEDIA-CONTAINER", 1);
  sr1.appendChild(level2);
  const sr2 = level2.attachShadow({ mode: "closed" });
  const level3 = new MockElement("VIDEO-VIEWPORT", 1);
  sr2.appendChild(level3);
  const sr3 = level3.attachShadow({ mode: "open" });
  const nestedVideo = new MockElement("VIDEO", 1);
  nestedVideo.src = "https://cdn.example.test/nested-3-levels.mp4";
  sr3.appendChild(nestedVideo);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/nested-3-levels.mp4");
  assert.equal(sentMessages[0].mediaType, "Video");

  // 6. MediaSource blob inside Shadow DOM is dropped; real video Blob inside Shadow DOM is captured
  sentMessages.length = 0;
  const mseBlobUrl = context.URL.createObjectURL(new MockMediaSource());
  const mseShadowVideo = new MockElement("VIDEO", 1);
  mseShadowVideo.src = mseBlobUrl;
  openShadow.appendChild(mseShadowVideo);
  assert.equal(sentMessages.length, 0, "MediaSource blob inside Shadow DOM must not be emitted as downloadable media");

  const realBlobUrl = context.URL.createObjectURL({ size: 2 * 1024 * 1024, type: "video/mp4" });
  sentMessages.length = 0;
  const realBlobVideo = new MockElement("VIDEO", 1);
  realBlobVideo.src = realBlobUrl;
  openShadow.appendChild(realBlobVideo);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, realBlobUrl);
  assert.equal(sentMessages[0].size, 2 * 1024 * 1024);

  // 7. composedPath() click handling for qtidm: link inside open Shadow DOM
  sentMessages.length = 0;
  const qtidmAnchor = new MockElement("A", 1);
  qtidmAnchor.href = "qtidm:https://cdn.example.test/bundle.tar.gz";
  const innerSpan = new MockElement("SPAN", 1);
  qtidmAnchor.appendChild(innerSpan);
  const clickEvt = {
    target: openHost, // retargeted to shadow host on window
    composedPath: () => [innerSpan, qtidmAnchor, openShadow, openHost],
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() {}
  };
  for (const fn of windowListeners.get("click") || []) fn(clickEvt);
  assert.equal(clickEvt.defaultPrevented, true, "qtidm: link inside open Shadow DOM must prevent default navigation");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].type, "qtidmScheme");
  assert.equal(sentMessages[0].url, "https://cdn.example.test/bundle.tar.gz");

  // 8. Dynamically inserted Declarative Shadow DOM in Light DOM (no attachShadow call)
  sentMessages.length = 0;
  const dsdHost = new MockElement("DECLARATIVE-PLAYER", 1);
  const dsdRoot = new MockShadowRoot(dsdHost, "open");
  dsdHost.shadowRoot = dsdRoot;
  const dsdVideo = new MockElement("VIDEO", 1);
  dsdVideo.src = "https://cdn.example.test/dynamic-dsd.mp4";
  dsdRoot.children.push(dsdVideo);
  dsdVideo.rootRef = dsdRoot;
  docElement.appendChild(dsdHost);
  assert.equal(sentMessages.length, 1, "Dynamically appended Declarative Shadow DOM host must be discovered via scanShadows");
  assert.equal(sentMessages[0].url, "https://cdn.example.test/dynamic-dsd.mp4");

  // 9. Depth cap guard (15-level chain must terminate cleanly without error or runaway recursion)
  let currentHost = new MockElement("DEEP-0", 1);
  let deepRoot = new MockShadowRoot(currentHost, "open");
  currentHost.shadowRoot = deepRoot;
  for (let d = 1; d <= 15; d++) {
    const child = new MockElement(`DEEP-${d}`, 1);
    const childRoot = new MockShadowRoot(child, "open");
    child.shadowRoot = childRoot;
    deepRoot.children.push(child);
    deepRoot = childRoot;
  }
  assert.doesNotThrow(() => context.__qtidm_shadow.scan(currentHost), "Deeply nested shadow tree must respect MAX_SHADOW_DEPTH cleanly");

  // --- B. Fallback Mode: the hook did not run (old install, blocked file) ---
  const cspEnv = createMockDomEnv({
    installPageHook: false,
    preExistingOpenShadowUrl: "https://cdn.example.test/csp-open-shadow.mp4"
  });
  // The fallback scan waits one task so the main-world hook can go first.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(
    cspEnv.sentMessages.some((m) => m.type === "discoveredMedia" && m.url === "https://cdn.example.test/csp-open-shadow.mp4"),
    `${relativePath} must fall back to isolated-world open Shadow DOM traversal when the page hook did not run`
  );
  // Dynamically added host with nested open shadow root under strict CSP
  cspEnv.sentMessages.length = 0;
  const cspHost = new cspEnv.MockElement("CSP-PLAYER", 1);
  const cspRoot = new cspEnv.MockShadowRoot(cspHost, "open");
  cspHost.shadowRoot = cspRoot;
  const cspAudio = new cspEnv.MockElement("AUDIO", 1);
  cspAudio.src = "https://cdn.example.test/csp-nested-audio.mp3";
  cspRoot.children.push(cspAudio);
  cspAudio.rootRef = cspRoot;
  cspEnv.docElement.appendChild(cspHost);
  assert.equal(cspEnv.sentMessages.length, 1);
  assert.equal(cspEnv.sentMessages[0].url, "https://cdn.example.test/csp-nested-audio.mp3");
  assert.equal(cspEnv.sentMessages[0].mediaType, "Audio");
}

async function testFrameworkComponentSniffing(relativePath) {
  const sentMessages = [];
  const windowListeners = new Map();
  const docListeners = new Map();
  const observers = [];
  let injectedScriptSource = "";
  let blobSeq = 0;

  function notifyObservers(target, mutation) {
    for (const obs of observers) {
      if (obs.targets.has(target)) obs.callback([mutation]);
    }
  }

  class MockNode {
    constructor(tagName = "", nodeType = 1) {
      this.tagName = tagName.toUpperCase();
      this.nodeType = nodeType;
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.rootRef = null;
      this.shadowRoot = null;
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
    }
    setAttribute(name, val) {
      const lower = String(name).toLowerCase();
      this.attributes.set(lower, String(val));
      if (lower === "src") this.src = String(val);
      notifyObservers(this.getRootNode(), { type: "attributes", attributeName: lower, target: this });
    }
    getAttribute(name) { return this.attributes.get(String(name).toLowerCase()) ?? null; }
    removeAttribute(name) { this.attributes.delete(String(name).toLowerCase()); }
    getRootNode() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur.rootRef || cur;
    }
    appendChild(child) {
      if (child.tagName === "SCRIPT") {
        injectedScriptSource = child.textContent;
        vm.runInContext(injectedScriptSource, context, { filename: `${relativePath}#page-hook` });
        return child;
      }
      child.parentElement = this.nodeType === 1 ? this : null;
      child.parentNode = this;
      child.rootRef = this.nodeType === 11 ? this : this.getRootNode();
      this.children.push(child);
      notifyObservers(this.nodeType === 11 ? this : this.getRootNode(), { type: "childList", addedNodes: [child], target: this });
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const parts = selector.split(",").map((s) => s.trim().toLowerCase());
      const results = [];
      const walk = (n) => {
        for (const c of n.children) {
          const tag = String(c.tagName || "").toLowerCase();
          if (parts.includes("*") || parts.includes(tag)) results.push(c);
          walk(c);
        }
      };
      walk(this);
      return results;
    }
    remove() {}
  }

  class MockShadowRoot extends MockNode {
    constructor(host, mode) { super("#shadow-root", 11); this.host = host; this.mode = mode; }
  }
  class MockElement extends MockNode {
    attachShadow(init) {
      const sr = new MockShadowRoot(this, init.mode);
      if (init.mode === "open") this.shadowRoot = sr;
      return sr;
    }
  }
  class MockMutationObserver {
    constructor(cb) { this.callback = cb; this.targets = new Set(); observers.push(this); }
    observe(t) { this.targets.add(t); }
  }
  class MockMediaSource {}
  class MockURL extends URL {}
  MockURL.createObjectURL = () => `blob:https://spa.example.test/mse-${++blobSeq}`;
  MockURL.revokeObjectURL = () => {};

  const docElement = new MockElement("HTML", 1);
  let vmGlobal = null;
  const context = {
    URL: MockURL,
    Element: MockElement,
    MediaSource: MockMediaSource,
    HTMLAnchorElement: { prototype: { click() {} } },
    XMLHttpRequest: { prototype: { open() {} } },
    MutationObserver: MockMutationObserver,
    location: { href: "https://spa.example.test/watch/episode-1" },
    setTimeout(fn, ms) { return ms >= 1000 ? { fn, ms } : global.setTimeout(fn, ms); },
    clearTimeout(id) { if (typeof id !== "object") global.clearTimeout(id); },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage(data) {
      for (const fn of windowListeners.get("message") || []) fn({ source: vmGlobal, data });
    },
    document: {
      readyState: "complete",
      documentElement: docElement,
      head: docElement,
      body: docElement,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      createElement(tag) { return new MockElement(String(tag).toUpperCase(), 1); }
    },
    chrome: {
      runtime: {
        async sendMessage(msg) { if (msg?.type === "getSettings") return { ok: true }; sentMessages.push(msg); return { ok: true }; },
        onMessage: { addListener() {} }
      }
    },
    fetch: async () => ({})
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vmGlobal = vm.runInContext("this", context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, relativePath), "utf8"), context, { filename: relativePath });
  vm.runInContext(pageHookSource(relativePath), context, { filename: `${relativePath}#page-hook` });

  const sniffer = context.__qtidm_component_sniffer;
  assert.ok(sniffer && typeof sniffer.sniffElement === "function", `${relativePath} must install window.__qtidm_component_sniffer`);

  // 1. React 18 Fiber tree (.return upward walk + Hooks linked list + noise filtering + per-element dedup)
  sentMessages.length = 0;
  const mseUrl = context.URL.createObjectURL(new MockMediaSource());
  const reactWrapper = new MockElement("DIV", 1);
  const reactVideo = new MockElement("VIDEO", 1);
  reactVideo.src = mseUrl;
  const parentFiber = {
    memoizedProps: {
      hlsUrl: "https://cdn.example.test/react/master.m3u8",
      posterUrl: "https://cdn.example.test/poster.jpg",
      thumbnailUrl: "https://cdn.example.test/thumb.webp",
      analyticsUrl: "https://metrics.example.test/ping"
    },
    memoizedState: {
      memoizedState: "unrelated-ui-state",
      next: {
        memoizedState: 42,
        next: {
          memoizedState: "https://cdn.example.test/react/fallback.mpd",
          next: null
        }
      }
    },
    return: null
  };
  const leafFiber = { memoizedProps: { autoPlay: true }, return: parentFiber };
  reactVideo["__reactFiber$abc123"] = leafFiber;
  reactWrapper.appendChild(reactVideo);
  docElement.appendChild(reactWrapper);

  assert.equal(sentMessages.length, 2, "React Fiber sniffer must unmask both HLS and DASH while ignoring MSE blob, poster, thumbnail, analytics");
  assert.equal(sentMessages[0].url, "https://cdn.example.test/react/master.m3u8");
  assert.equal(sentMessages[0].mediaType, "HLS");
  assert.equal(sentMessages[1].url, "https://cdn.example.test/react/fallback.mpd");
  assert.equal(sentMessages[1].mediaType, "DASH");

  // Firing play with unchanged state must NOT duplicate; updating state for Episode 2 MUST emit immediately
  sentMessages.length = 0;
  for (const fn of docListeners.get("play") || []) fn({ target: reactVideo });
  assert.equal(sentMessages.length, 0, "Repeated play event with unchanged component state must not re-emit duplicates");
  parentFiber.memoizedProps.hlsUrl = "https://cdn.example.test/react/ep2.m3u8";
  for (const fn of docListeners.get("play") || []) fn({ target: reactVideo });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].url, "https://cdn.example.test/react/ep2.m3u8");

  // 2. Vue 2 ($data sources with extensionless URLs typed via sibling MIME) & Vue 3 (prototype-getter RefImpl)
  const vue2El = new MockElement("VIDEO", 1);
  vue2El.__vue__ = {
    $data: {
      sources: [
        { src: "https://cdn.example.test/vue2/stream?id=10", type: "application/x-mpegurl" },
        { src: "https://cdn.example.test/vue2/stream?id=11", type: "video/mp4" }
      ]
    }
  };
  const vue2Results = sniffer.sniffElement(vue2El);
  assert.equal(vue2Results.length, 2);
  assert.equal(vue2Results[0].url, "https://cdn.example.test/vue2/stream?id=10");
  assert.equal(vue2Results[0].mediaType, "HLS");
  assert.equal(vue2Results[1].url, "https://cdn.example.test/vue2/stream?id=11");
  assert.equal(vue2Results[1].mediaType, "Video");

  class FakeVueRef {
    constructor(v) { this._value = v; }
    get value() { return this._value; }
  }
  const vue3El = new MockElement("VIDEO", 1);
  vue3El.__vueParentComponent = {
    setupState: {
      hlsUrl: new FakeVueRef("https://cdn.example.test/vue3/api/hls?sig=xyz")
    }
  };
  const vue3Results = sniffer.sniffElement(vue3El);
  assert.equal(vue3Results.length, 1);
  assert.equal(vue3Results[0].url, "https://cdn.example.test/vue3/api/hls?sig=xyz");
  assert.equal(vue3Results[0].mediaType, "HLS");

  // 3. Preact (__k with relative URL), Svelte (__svelte.$$.ctx array), Angular Ivy (__ngContext__ LView)
  const preactEl = new MockElement("VIDEO", 1);
  preactEl.__k = { __c: { state: { streamUrl: "/streams/ep05/index.m3u8" } } };
  const preactResults = sniffer.sniffElement(preactEl);
  assert.equal(preactResults.length, 1);
  assert.equal(preactResults[0].url, "https://spa.example.test/streams/ep05/index.m3u8");
  assert.equal(preactResults[0].mediaType, "HLS");

  const svelteEl = new MockElement("VIDEO", 1);
  svelteEl.__svelte = {
    $$: {
      ctx: ["Episode Title", 123, "https://cdn.example.test/svelte/clip.webm", "https://cdn.example.test/avatar.png"]
    }
  };
  const svelteResults = sniffer.sniffElement(svelteEl);
  assert.equal(svelteResults.length, 1);
  assert.equal(svelteResults[0].url, "https://cdn.example.test/svelte/clip.webm");
  assert.equal(svelteResults[0].mediaType, "Video");

  const angularEl = new MockElement("VIDEO", 1);
  angularEl.__ngContext__ = [
    null,
    { playbackUrl: "https://cdn.example.test/angular/episode.mp4", thumbnailUrl: "https://cdn.example.test/thumb.webp" }
  ];
  const angularResults = sniffer.sniffElement(angularEl);
  assert.equal(angularResults.length, 1);
  assert.equal(angularResults[0].url, "https://cdn.example.test/angular/episode.mp4");
  assert.equal(angularResults[0].mediaType, "Video");

  // 4. Shadow DOM boundary crossing to outer host (__reactProps$, dataset, hls.js SDK ref)
  sentMessages.length = 0;
  const shadowHost = new MockElement("CUSTOM-PLAYER", 1);
  shadowHost["__reactProps$shadow"] = { dashUrl: "https://cdn.example.test/shadow-host/manifest.mpd" };
  shadowHost.dataset.hlsUrl = "https://cdn.example.test/shadow-host/master.m3u8";
  const sr = shadowHost.attachShadow({ mode: "open" });
  const innerVideo = new MockElement("VIDEO", 1);
  innerVideo.hls = { url: "https://cdn.example.test/hlsjs/live.m3u8" };
  sr.appendChild(innerVideo);
  assert.ok(sentMessages.some((m) => m.url === "https://cdn.example.test/shadow-host/master.m3u8" && m.mediaType === "HLS"));
  assert.ok(sentMessages.some((m) => m.url === "https://cdn.example.test/hlsjs/live.m3u8" && m.mediaType === "HLS"));
  assert.ok(sentMessages.some((m) => m.url === "https://cdn.example.test/shadow-host/manifest.mpd" && m.mediaType === "DASH"));

  // 5. Adversarial safety: cyclic graph, throwing getter, SSRF, credentials, root homepage, non-HTTP schemes
  const hostileObj = {
    badJs: "javascript:alert(1)",
    badData: "data:video/mp4;base64,AAAA",
    videoUrl: "https://example.com/",
    streamUrl: "http://169.254.169.254/latest/meta-data/video.mp4",
    playbackUrl: "https://user:pass@cdn.example.test/secret.mp4",
    mp4Url: "https://cdn.example.test/safe-video.mp4"
  };
  hostileObj.self = hostileObj;
  hostileObj.return = hostileObj;
  hostileObj.memoizedState = hostileObj;
  Object.defineProperty(hostileObj, "hlsUrl", {
    enumerable: true,
    get() { throw new Error("Getter threw intentionally"); }
  });
  const safeResults = sniffer.sniffObject(hostileObj);
  assert.equal(safeResults.length, 1, "Sniffer must survive cycles and throwing getters while blocking SSRF/credentials/homepage");
  assert.equal(safeResults[0].url, "https://cdn.example.test/safe-video.mp4");

  // 6. Regression check: fetch & XMLHttpRequest manifest regexes match real .m3u8 / .mpd URLs
  sentMessages.length = 0;
  await context.fetch("https://cdn.example.test/fetch/live.m3u8?token=1");
  context.XMLHttpRequest.prototype.open("GET", "https://cdn.example.test/xhr/manifest.mpd");
  assert.equal(sentMessages.length, 2, "fetch and XHR page hooks must detect .m3u8 and .mpd URLs");
  assert.equal(sentMessages[0].mediaType, "HLS");
  assert.equal(sentMessages[1].mediaType, "DASH");
}

async function testCrossOriginIframeBridge(relativePath) {
  // 1. Verify both Chrome and Firefox manifests enable all_frames + match_about_blank
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "browser/chrome/manifest.json"), "utf8"));
  const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "browser/firefox/manifest.json"), "utf8"));
  assert.equal(chromeManifest.content_scripts[0].all_frames, true);
  assert.equal(chromeManifest.content_scripts[0].match_about_blank, true);
  assert.equal(chromeManifest.content_scripts[0].match_origin_as_fallback, true);
  assert.equal(firefoxManifest.content_scripts[0].all_frames, true);
  assert.equal(firefoxManifest.content_scripts[0].match_about_blank, true);
  for (const [name, manifest] of [["chrome", chromeManifest], ["firefox", firefoxManifest]]) {
    const hook = manifest.content_scripts.find((entry) => (entry.js || []).includes("page_hook.js"));
    assert.ok(hook, `${name} must register page_hook.js as a content script`);
    assert.equal(hook.world, "MAIN", `${name} must run the page hook in the page world, where a CSP cannot block it`);
    assert.equal(hook.run_at, "document_start");
    assert.equal(hook.all_frames, true);
  }

  function createFrameRealm({ href, referrer = "", title = "", topWindowRef = null, hasRuntime = true, childFrames = [] }) {
    const sentMessages = [];
    const runtimeListeners = [];
    const windowListeners = new Map();
    let vmGlobal = null;

    const docEl = {
      attributes: new Map(),
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      removeAttribute(k) { this.attributes.delete(k); },
      appendChild(node) {
        if (node.tagName === "SCRIPT" && node.textContent) {
          vm.runInContext(node.textContent, context, { filename: `${relativePath}#page-hook` });
        }
        return node;
      },
      querySelectorAll() { return []; }
    };

    const context = {
      URL,
      XMLHttpRequest: { prototype: { open() {} } },
      MutationObserver: class { observe() {} },
      location: { href },
      frames: childFrames,
      setTimeout(fn, ms) { return ms >= 1000 ? { fn, ms } : global.setTimeout(fn, ms); },
      clearTimeout(id) { if (typeof id !== "object") global.clearTimeout(id); },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      postMessage(data) {
        for (const fn of windowListeners.get("message") || []) {
          fn({ source: vmGlobal, origin: href.startsWith("http") ? new URL(href).origin : "null", data });
        }
      },
      deliverCrossFrameMessage(data, senderProxy, senderOrigin) {
        for (const fn of windowListeners.get("message") || []) {
          fn({ source: senderProxy, origin: senderOrigin, data });
        }
      },
      fireWindowEvent(type) {
        for (const fn of windowListeners.get(type) || []) fn({ type });
      },
      document: {
        readyState: "complete",
        referrer,
        title,
        documentElement: docEl,
        head: docEl,
        body: docEl,
        addEventListener() {},
        createElement(tag) { return { tagName: String(tag).toUpperCase(), textContent: "", remove() {} }; }
      },
      chrome: hasRuntime
        ? {
            runtime: {
              async sendMessage(msg) { if (msg?.type === "getSettings") return { ok: true }; sentMessages.push(msg); return { ok: true }; },
              onMessage: { addListener(fn) { runtimeListeners.push(fn); } }
            }
          }
        : {},
      fetch: async () => ({})
    };
    context.window = context;
    context.globalThis = context;
    context.top = topWindowRef || context;
    context.parent = topWindowRef || context;

    vm.createContext(context);
    vmGlobal = vm.runInContext("this", context);
    return {
      context,
      sentMessages,
      runtimeListeners,
      getProxy: () => vmGlobal,
      boot() {
        vm.runInContext(fs.readFileSync(path.join(ROOT, relativePath), "utf8"), context, { filename: relativePath });
        vm.runInContext(pageHookSource(relativePath), context, { filename: `${relativePath}#page-hook` });
      }
    };
  }

  // Create child frames first to ALSO test out-of-order topFrameReady replay!
  let topRealm = null;
  const topProxyForChildren = {
    postMessage(data) {
      if (topRealm) {
        const senderOrigin = data?.frameUrl && data.frameUrl.startsWith("http")
          ? new URL(data.frameUrl).origin
          : "null";
        topRealm.context.deliverCrossFrameMessage(data, { tag: "child-frame" }, senderOrigin);
      }
    }
  };

  const childA = createFrameRealm({
    href: "https://embed.player.test/e/123",
    title: "Embed Player A",
    topWindowRef: topProxyForChildren,
    hasRuntime: true
  });
  const childB = createFrameRealm({
    href: "about:srcdoc",
    referrer: "https://nested.embed.test/wrapper",
    title: "Sandboxed Frame B",
    topWindowRef: topProxyForChildren,
    hasRuntime: false // Sandboxed/restricted iframe without extApi.runtime
  });

  childA.boot();
  childB.boot();
  assert.equal(childA.context.__qtidm_frame_bridge.isTopFrame, false);
  assert.equal(childB.context.__qtidm_frame_bridge.isTopFrame, false);

  // Child A discovers an HLS stream BEFORE top window boots
  childA.context.dispatchDiscoveredMedia("https://edge.player.test/hls/master.m3u8", "HLS");
  assert.equal(childA.sentMessages.length, 1, "Child A with runtime must send discoveredMedia directly");
  assert.equal(childA.sentMessages[0].isSubframe, true);
  assert.equal(childA.sentMessages[0].frameUrl, "https://embed.player.test/e/123");
  assert.equal(childA.sentMessages[0].frameToken, childA.context.__qtidm_frame_bridge.frameToken);

  // Now Top Window boots and broadcasts topFrameReady to child frames
  topRealm = createFrameRealm({
    href: "https://main.site.test/watch",
    title: "Main Watch Page",
    hasRuntime: true,
    childFrames: [
      { postMessage(data) { childA.context.deliverCrossFrameMessage(data, topRealm.getProxy(), "https://main.site.test"); } },
      { postMessage(data) { childB.context.deliverCrossFrameMessage(data, topRealm.getProxy(), "https://main.site.test"); } }
    ]
  });
  topRealm.boot();
  assert.equal(topRealm.context.__qtidm_frame_bridge.isTopFrame, true);

  // Top window must have received Child A's replayed stream in frameRegistry WITHOUT sending duplicate runtime message
  assert.equal(topRealm.context.__qtidm_frame_bridge.stats().frameCount, 1);
  assert.equal(topRealm.context.__qtidm_frame_bridge.getAllMedia()[0].url, "https://edge.player.test/hls/master.m3u8");
  assert.equal(topRealm.sentMessages.length, 0, "Top window must not duplicate runtime IPC for child frames that relayed directly");

  // Child B (sandboxed, no runtime, about:srcdoc) discovers a video -> Top window MUST relay it to runtime with document.referrer!
  childB.context.dispatchDiscoveredMedia("https://edge.nested.test/ep1.mp4", "Video");
  assert.equal(childB.sentMessages.length, 0);
  assert.equal(topRealm.context.__qtidm_frame_bridge.stats().frameCount, 2);
  assert.equal(topRealm.sentMessages.length, 1, "Top window must relay discoveries from sandboxed child frames without runtime");
  assert.equal(topRealm.sentMessages[0].url, "https://edge.nested.test/ep1.mp4");
  assert.equal(topRealm.sentMessages[0].isSubframe, true);
  assert.equal(topRealm.sentMessages[0].referrer, "https://nested.embed.test/wrapper", "about:srcdoc iframe must fall back to document.referrer");

  // Adversarial spoofed postMessage envelopes must all be rejected
  topRealm.sentMessages.length = 0;
  const maliciousPayloads = [
    { source: "qtidm-frame-bridge", version: 99, type: "frameMedia", frameToken: "evil", relayedDirectly: false, media: { url: "https://cdn.test/v.mp4", mediaType: "Video" } },
    { source: "qtidm-frame-bridge", version: 1, type: "frameMedia", frameToken: "evil", relayedDirectly: false, media: { url: "javascript:alert(1)", mediaType: "Video" } },
    { source: "qtidm-frame-bridge", version: 1, type: "frameMedia", frameToken: "evil", relayedDirectly: false, media: { url: "http://169.254.169.254/latest/video.mp4", mediaType: "Video" } },
    { source: "qtidm-frame-bridge", version: 1, type: "frameMedia", frameToken: "evil", relayedDirectly: false, media: { url: "https://user:pass@cdn.test/video.mp4", mediaType: "Video" } }
  ];
  for (const payload of maliciousPayloads) {
    topRealm.context.deliverCrossFrameMessage(payload, { tag: "evil-iframe" }, "https://evil.test");
  }
  assert.equal(topRealm.sentMessages.length, 0, "Top frame bridge must reject invalid version, non-HTTP schemes, SSRF, and credentialed URLs");

  // Frame-scoped refreshBlobUrl must ignore requests meant for a different targetFrameToken
  let wrongFrameResponded = false;
  childA.runtimeListeners[0](
    { type: "refreshBlobUrl", url: "blob:https://other.test/1", targetFrameToken: "qtidm-frame-other" },
    {},
    () => { wrongFrameResponded = true; }
  );
  assert.equal(wrongFrameResponded, false, "Non-matching child frame must not hijack refreshBlobUrl meant for another frameToken");

  // Child A pagehide must notify top window (removing from frameRegistry) AND send frameUnloaded to runtime
  childA.sentMessages.length = 0;
  childA.context.fireWindowEvent("pagehide");
  assert.equal(topRealm.context.__qtidm_frame_bridge.stats().frameCount, 1, "Top window must prune unloaded child frame from frameRegistry");
  assert.equal(childA.sentMessages.length, 1);
  assert.equal(childA.sentMessages[0].type, "frameUnloaded");
  assert.equal(childA.sentMessages[0].frameToken, childA.context.__qtidm_frame_bridge.frameToken);
}

async function testServiceWorkerStreamPuller(relativePath) {
  const windowListeners = new Map();
  const runtimeListeners = [];
  let vmGlobal = null;
  const fakeController = { state: "activated" };

  // 70,000-byte deterministic buffer delivered as two unequal 50,000 + 20,000 ReadableStream chunks
  // to verify 32 KiB slicing across chunk boundaries (32768 + 32768 + 4464 = 70000).
  const sourceBytes = new Uint8Array(70000);
  for (let i = 0; i < sourceBytes.length; i++) sourceBytes[i] = (i * 41 + 13) & 0xFF;

  const docEl = {
    attributes: new Map(),
    getAttribute(k) { return this.attributes.get(k) ?? null; },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    removeAttribute(k) { this.attributes.delete(k); },
    appendChild(node) {
      if (node.tagName === "SCRIPT" && node.textContent) {
        vm.runInContext(node.textContent, context, { filename: `${relativePath}#page-hook` });
      }
      return node;
    },
    querySelectorAll() { return []; }
  };

  let lastFetchInit = null;
  const context = {
    URL,
    AbortController,
    Uint8Array,
    btoa(binary) { return Buffer.from(binary, "binary").toString("base64"); },
    XMLHttpRequest: { prototype: { open() {} } },
    MutationObserver: class { observe() {} },
    location: { href: "https://mega.example.test/folder/1", origin: "https://mega.example.test" },
    navigator: {
      serviceWorker: {
        controller: fakeController,
        async getRegistration(url) {
          if (String(url).startsWith("https://mega.example.test/")) {
            return { active: fakeController, scope: "https://mega.example.test/" };
          }
          return null;
        }
      }
    },
    setTimeout(fn, ms) { return ms >= 1000 ? { fn, ms } : global.setTimeout(fn, ms); },
    clearTimeout(id) { if (typeof id !== "object") global.clearTimeout(id); },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage(data) {
      for (const fn of windowListeners.get("message") || []) {
        fn({ source: vmGlobal, origin: "https://mega.example.test", data });
      }
    },
    document: {
      readyState: "complete",
      documentElement: docEl,
      head: docEl,
      body: docEl,
      addEventListener() {},
      createElement(tag) { return { tagName: String(tag).toUpperCase(), textContent: "", remove() {} }; }
    },
    chrome: {
      runtime: {
        async sendMessage() { return { ok: true }; },
        onMessage: { addListener(fn) { runtimeListeners.push(fn); } }
      }
    },
    async fetch(url, init) {
      lastFetchInit = init;
      const chunks = [sourceBytes.subarray(0, 50000), sourceBytes.subarray(50000)];
      let idx = 0;
      return {
        status: 200,
        redirected: false,
        url,
        headers: {
          get(name) {
            const lower = String(name).toLowerCase();
            if (lower === "content-length") return String(sourceBytes.length);
            if (lower === "content-type") return "application/zip";
            if (lower === "content-disposition") return 'attachment; filename="Vault.zip"';
            return null;
          }
        },
        body: {
          getReader() {
            return {
              async read() {
                if (idx < chunks.length) return { done: false, value: chunks[idx++] };
                return { done: true, value: undefined };
              },
              async cancel() {}
            };
          }
        }
      };
    }
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vmGlobal = vm.runInContext("this", context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, relativePath), "utf8"), context, { filename: relativePath });
  vm.runInContext(pageHookSource(relativePath), context, { filename: `${relativePath}#page-hook` });

  const sendRuntime = (msg) => new Promise((resolve) => {
    runtimeListeners[0](msg, {}, resolve);
  });

  // 1. Scope check: same-origin controlled vs cross-origin rejected
  const sameScope = await sendRuntime({ type: "swCheckScope", url: "https://mega.example.test/sw/file-1" });
  assert.equal(sameScope.ok, true);
  assert.equal(sameScope.controlled, true);
  assert.equal(sameScope.scope, "https://mega.example.test/");

  const crossScope = await sendRuntime({ type: "swCheckScope", url: "https://other.example.test/file-1" });
  assert.equal(crossScope.controlled, false);

  // 2. Cross-origin swPrepare must be rejected with fallback: true
  const badPrep = await sendRuntime({ type: "swPrepare", streamId: "sw-cross", url: "https://other.example.test/file-1" });
  assert.equal(badPrep.ok, false);
  assert.equal(badPrep.fallback, true);

  // 3. Full prepare + 32 KiB pull loop reassembles exact 70,000-byte payload
  const prep = await sendRuntime({ type: "swPrepare", streamId: "sw-main", url: "https://mega.example.test/sw/file-1" });
  assert.equal(prep.ok, true);
  assert.equal(prep.length, 70000);
  assert.equal(prep.mime, "application/zip");
  assert.equal(lastFetchInit.credentials, "include");
  assert.equal(lastFetchInit.mode, "same-origin");
  assert.equal(lastFetchInit.redirect, "error");

  const collected = [];
  const sliceSizes = [];
  let seq = 0;
  while (true) {
    const res = await sendRuntime({ type: "swPull", streamId: "sw-main", sequence: seq });
    assert.equal(res.ok, true);
    if (res.end) break;
    sliceSizes.push(res.bytes);
    collected.push(Buffer.from(res.data, "base64"));
    seq++;
  }
  assert.deepEqual(sliceSizes, [32768, 17232, 20000], "ReadableStream chunks must be capped at 32 KiB slices without stalling across reads");
  assert.ok(sliceSizes.every((s) => s > 0 && s <= 32768));
  assert.ok(Buffer.concat(collected).equals(Buffer.from(sourceBytes)), "Pulled stream bytes must match source payload byte-for-byte");
  assert.equal(context.__qtidm_sw_puller.activeCount(), 0, "Completed stream session must be released");

  // 4. Out-of-order pull must fail and release session
  const prep2 = await sendRuntime({ type: "swPrepare", streamId: "sw-ooo", url: "https://mega.example.test/sw/file-2" });
  assert.equal(prep2.ok, true);
  const badPull = await sendRuntime({ type: "swPull", streamId: "sw-ooo", sequence: 5 });
  assert.equal(badPull.ok, false);
  assert.equal(context.__qtidm_sw_puller.activeCount(), 0);

  // 5. Concurrency limit (4) + pagehide cleanup
  for (let i = 0; i < 4; i++) {
    const p = await sendRuntime({ type: "swPrepare", streamId: `sw-cap-${i}`, url: `https://mega.example.test/sw/c-${i}` });
    assert.equal(p.ok, true);
  }
  const overflow = await sendRuntime({ type: "swPrepare", streamId: "sw-cap-5", url: "https://mega.example.test/sw/c-5" });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.fallback, true);
  assert.equal(context.__qtidm_sw_puller.activeCount(), 4);

  for (const fn of windowListeners.get("pagehide") || []) fn({ type: "pagehide" });
  assert.equal(context.__qtidm_sw_puller.activeCount(), 0, "pagehide must abort and release all active ServiceWorker streams");
}

// ---------------------------------------------------------------------------
// Download interception gate regression tests.
//
// These tests drive the real background script with a fake browser that
// delivers events the way the real ones do: downloads.onCreated fires *after*
// the DownloadItem exists. Storage is shared between worker instances so a
// terminated and restarted background context can be simulated, and cleared to
// simulate a browser restart.
// ---------------------------------------------------------------------------

function settle(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeEvent() {
  const listeners = [];
  const filters = [];
  return {
    listeners,
    filters,
    addListener(listener, filter) {
      listeners.push(listener);
      filters.push(filter);
    }
  };
}

function fakeStorageArea(store) {
  return {
    async get(keys) {
      if (keys == null) return { ...store };
      const names = Array.isArray(keys) ? keys : [keys];
      const values = {};
      for (const name of names) {
        if (Object.prototype.hasOwnProperty.call(store, name)) values[name] = store[name];
      }
      return values;
    },
    async set(values) { Object.assign(store, values); },
    async remove(name) { delete store[name]; }
  };
}

function createDownloadMock(rootName, stores) {
  const calls = [];
  const nativeMessages = [];
  const control = { nativeMode: "ok", searchResult: null };
  const downloads = { onCreated: fakeEvent(), onChanged: fakeEvent() };
  let nextId = 900;
  const api = {
    runtime: {
      id: `qtidm-${rootName}-test`,
      lastError: null,
      onInstalled: fakeEvent(),
      onMessage: fakeEvent(),
      async sendMessage() { return { ok: true }; },
      async sendNativeMessage(_host, message) {
        nativeMessages.push(message);
        calls.push(message.prepare ? "prepare" : "native");
        if (control.nativeMode === "unavailable") throw new Error("native host unavailable");
        if (control.nativeMode === "refuse" && message.prepare !== true) {
          return { ok: true, accepted: false, message: "qtIDM refused the download." };
        }
        return { ok: true, prepared: message.prepare === true, accepted: message.prepare !== true };
      }
    },
    storage: {
      session: fakeStorageArea(stores.session),
      local: fakeStorageArea(stores.local),
      onChanged: fakeEvent()
    },
    downloads: Object.assign(downloads, {
      async cancel(id) { calls.push(`cancel:${id}`); },
      async removeFile(id) { calls.push(`removeFile:${id}`); },
      async erase(query) { calls.push(`erase:${query.id}`); return [query.id]; },
      async pause(id) { calls.push(`pause:${id}`); },
      async resume(id) { calls.push(`resume:${id}`); },
      async search() { return control.searchResult ? control.searchResult.slice() : []; },
      async download(options) {
        calls.push("download");
        const id = ++nextId;
        // Chromium does not always set byExtensionId on downloads an extension
        // creates, so the fake leaves it unset: only the gate can stop a loop.
        setTimeout(() => {
          for (const listener of downloads.onCreated.listeners) {
            listener({ id, url: options.url, state: "in_progress", startTime: Date.now() });
          }
        }, 0);
        return id;
      }
    }),
    cookies: { async getAll() { return []; } },
    tabs: {
      onRemoved: fakeEvent(),
      async get() { return { id: 1, url: "https://example.test/page" }; },
      async query() { return [{ id: 1, active: true, url: "https://example.test/page" }]; },
      async sendMessage() { return null; }
    },
    webRequest: {
      onBeforeRequest: fakeEvent(),
      onBeforeSendHeaders: fakeEvent(),
      onHeadersReceived: fakeEvent()
    },
    contextMenus: { removeAll(callback) { if (callback) callback(); }, create() {}, onClicked: fakeEvent() }
  };
  if (rootName === "chrome") {
    api.action = { async setBadgeText() {}, async setTitle() {} };
    api.scripting = { async executeScript() { return []; } };
  } else {
    api.browserAction = { async setBadgeText() {}, async setTitle() {} };
  }
  return { api, calls, nativeMessages, control, downloads };
}

function startWorker(relativePath, rootName, stores, captureAfterStart = true) {
  // The post-start path is an opt-in fallback now, so the tests that exercise it
  // enable it unless the scenario says otherwise.
  const stored = stores.local["qtidm-settings"] || {};
  if (!("captureAfterStart" in stored)) {
    stores.local["qtidm-settings"] = { ...stored, captureAfterStart };
  }
  const mock = createDownloadMock(rootName, stores);
  const context = {
    [rootName]: mock.api,
    URL,
    navigator: { userAgent: "qtIDM download gate test" },
    btoa(value) { return Buffer.from(value, "binary").toString("base64"); },
    unescape,
    console: { error() {} }
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, relativePath), "utf8"),
    context,
    { filename: relativePath }
  );
  return {
    ...mock,
    context,
    fire(item) {
      for (const listener of mock.downloads.onCreated.listeners) listener(item);
    }
  };
}

function downloadMessages(mock) {
  return mock.nativeMessages.filter((message) => !message.prepare);
}

async function testDownloadGate(relativePath, rootName) {
  const label = rootName === "chrome" ? "Chrome" : "Firefox";
  // The two browsers need different cleanup calls for the same goal.
  // Chrome requires removeFile() before erase() to drop a completed file.
  // Firefox rejects removeFile() for an incomplete download and its cancel()
  // already removes the partial data, so it cancels and erases only.
  const interceptCalls = (id) => (rootName === "chrome"
    ? ["prepare", `cancel:${id}`, `removeFile:${id}`, `erase:${id}`, "native"]
    : ["prepare", `cancel:${id}`, `erase:${id}`, "native"]);
  const newDownload = (id, url, extra = {}) => ({
    id,
    url,
    state: "in_progress",
    startTime: Date.now(),
    filename: "file.bin",
    ...extra
  });

  // A new download is forwarded once, with a protocol version and an
  // idempotency key, and the browser entry is cancelled and erased.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.fire(newDownload(1, "https://example.test/a.zip"));
    await settle();
    assert.deepEqual(
      worker.calls,
      interceptCalls(1),
      `${label} must cancel and erase the browser download before qtIDM asks about it`
    );
    assert.ok(
      !worker.calls.some((call) => call.startsWith("pause")),
      `${label} must not pause downloads, because a paused item is restored on the next launch`
    );
    if (rootName === "browser") {
      assert.ok(
        !worker.calls.some((call) => call.startsWith("removeFile")),
        "Firefox must not call removeFile(): the API rejects every incomplete download"
      );
    }
    const forwarded = downloadMessages(worker)[0];
    assert.equal(forwarded.protocol, 2, `${label} must declare the native-messaging protocol version`);
    assert.equal(forwarded.downloads[0].requestId, forwarded.requestId);
    assert.match(forwarded.requestId, /^[A-Za-z0-9._:-]+$/);
    assert.equal(forwarded.downloads[0].url, "https://example.test/a.zip");
  }

  // Chrome replays its recorded download list through onCreated at launch
  // (chromium issue 451089037). Those items must never reach qtIDM.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    const now = Date.now();
    for (const item of [
      { id: 20, url: "https://example.test/done.iso", state: "complete", startTime: now - 900000 },
      { id: 21, url: "https://example.test/cancelled.iso", state: "interrupted", startTime: now - 800000 },
      { id: 22, url: "https://example.test/inflight.iso", state: "in_progress", startTime: now - 700000 }
    ]) {
      worker.fire(item);
    }
    await settle();
    assert.deepEqual(
      worker.calls,
      [],
      `${label} must not revive downloads recorded before this browser session`
    );
  }

  // Browser restart: session storage is gone and the old entries are replayed.
  {
    const stores = { session: {}, local: {} };
    const first = startWorker(relativePath, rootName, stores);
    first.fire(newDownload(30, "https://example.test/repeat.zip"));
    await settle();
    assert.equal(downloadMessages(first).length, 1);

    stores.session = {}; // the browser clears storage.session when it exits
    const second = startWorker(relativePath, rootName, stores);
    const now = Date.now();
    second.fire({ id: 30, url: "https://example.test/repeat.zip", state: "interrupted", startTime: now - 3600000 });
    second.fire({ id: 31, url: "https://example.test/repeat.zip", state: "complete", startTime: now - 3500000 });
    await settle();
    assert.deepEqual(
      second.calls,
      [],
      `${label} must not prompt again for a download from a previous browser run`
    );

    second.fire(newDownload(32, "https://example.test/fresh.zip"));
    await settle();
    assert.equal(
      downloadMessages(second).length,
      1,
      `${label} must still intercept a genuinely new download after a restart`
    );
  }

  // Background restart inside one browser session: the same event arrives again.
  {
    const stores = { session: {}, local: {} };
    const first = startWorker(relativePath, rootName, stores);
    const item = newDownload(40, "https://example.test/once.zip");
    first.fire(item);
    await settle();
    assert.equal(downloadMessages(first).length, 1);

    const restarted = startWorker(relativePath, rootName, stores);
    restarted.fire({ ...item, startTime: Date.now() });
    await settle();
    assert.deepEqual(
      restarted.calls,
      [],
      `${label} must not submit one download twice when the worker restarts`
    );
  }

  // Two events for one download queued in the same task: one logical request.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    const item = newDownload(50, "https://example.test/twice.zip");
    worker.fire(item);
    worker.fire(item);
    await settle();
    assert.equal(
      downloadMessages(worker).length,
      1,
      `${label} must collapse duplicate events into one request`
    );
  }

  // A refused download goes back to the browser and is not intercepted again.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.control.nativeMode = "refuse";
    worker.fire(newDownload(60, "https://example.test/refused.zip"));
    await settle(80);
    assert.deepEqual(
      worker.calls,
      [...interceptCalls(60), "download"],
      `${label} must replay a refused download without intercepting the replay`
    );
    assert.equal(downloadMessages(worker).length, 1, `${label} must not resubmit a refused download`);
  }

  // A refused download whose request was redirected must not be intercepted
  // again: the replay starts at the original URL, not at finalUrl.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.control.nativeMode = "refuse";
    worker.fire({
      id: 65,
      url: "https://example.test/start",
      finalUrl: "https://mirror.example.test/final.zip",
      state: "in_progress",
      startTime: Date.now(),
      filename: "final.zip"
    });
    await settle(80);
    assert.deepEqual(
      worker.calls,
      [...interceptCalls(65), "download"],
      `${label} must replay a redirected download without intercepting the replay`
    );
    assert.equal(
      downloadMessages(worker).length,
      1,
      `${label} must not submit a redirected download twice through the restore path`
    );
  }

  // Native host unavailable: the browser download is left untouched.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.control.nativeMode = "unavailable";
    worker.fire(newDownload(70, "https://example.test/offline.zip"));
    await settle();
    assert.deepEqual(
      worker.calls,
      ["prepare"],
      `${label} must leave the browser download alone when qtIDM is unreachable`
    );
  }

  // Excluded hosts and URL patterns stay with the browser.
  {
    const stores = {
      session: {},
      local: {
        "qtidm-settings": {
          excludedHosts: "*.blocked.test",
          excludedPatterns: "example.test/private/*"
        }
      }
    };
    const worker = startWorker(relativePath, rootName, stores);
    worker.fire(newDownload(80, "https://cdn.blocked.test/file.zip"));
    worker.fire(newDownload(81, "https://example.test/private/file.zip"));
    await settle();
    assert.deepEqual(
      worker.calls,
      [],
      `${label} must leave excluded hosts and URL patterns to the browser`
    );

    worker.fire(newDownload(82, "https://example.test/public/file.zip"));
    await settle();
    assert.equal(downloadMessages(worker).length, 1, `${label} must still intercept allowed URLs`);
  }

  // Unsupported schemes and downloads created by the extension are ignored.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.fire(newDownload(90, "data:application/octet-stream;base64,AAAA"));
    worker.fire(newDownload(91, "https://example.test/own.zip", { byExtensionId: `qtidm-${rootName}-test` }));
    await settle();
    assert.deepEqual(
      worker.calls,
      [],
      `${label} must ignore unsupported schemes and downloads it created itself`
    );
  }

  // A restored record keeps the reason it stopped, even when the state field is
  // missing. Chrome stores a cancelled download as interrupted with
  // error USER_CANCELED.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.fire({ id: 92, url: "https://example.test/user-cancelled.zip", error: "USER_CANCELED", startTime: Date.now() });
    await settle();
    assert.deepEqual(
      worker.calls,
      [],
      `${label} must ignore a restored record that still carries its stop reason`
    );
  }

  // A download link click is handled before the browser creates any item.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    let reply = null;
    // Chrome answers through the callback, Firefox through the returned promise.
    const outcome = worker.api.runtime.onMessage.listeners[0](
      { type: "downloadIntent", url: "https://example.test/app.zip", filename: "app.zip" },
      { tab: { id: 1, url: "https://example.test/page" }, url: "https://example.test/page" },
      (response) => { reply = response; }
    );
    if (outcome && typeof outcome.then === "function") reply = await outcome;
    await settle(10);
    assert.equal(reply?.ok, true, `${label} must accept a pre-download intent`);
    assert.deepEqual(
      worker.calls,
      ["prepare", "native"],
      `${label} must forward a pre-download intent without touching the download manager`
    );
    assert.equal(downloadMessages(worker).length, 1);
  }

  // The post-start fallback stays off unless the user opts in.
  {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores, false);
    worker.fire(newDownload(95, "https://example.test/server-attachment.zip"));
    await settle();
    assert.deepEqual(
      worker.calls,
      [],
      `${label} must leave a download it could not intercept before start to the browser by default`
    );
  }

  // Firefox: the response is cancelled before any download item exists.
  if (rootName === "browser") {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    await settle();
    const event = worker.api.webRequest.onHeadersReceived;
    const index = event.filters.findIndex((filter) => Array.isArray(filter?.types)
      && filter.types.length === 1 && filter.types[0] === "main_frame");
    assert.ok(index >= 0, "Firefox must register a blocking response listener for downloads");
    const response = event.listeners[index]({
      url: "https://example.test/server-file.zip",
      method: "GET",
      type: "main_frame",
      tabId: 1,
      timeStamp: Date.now(),
      originUrl: "https://example.test/page",
      responseHeaders: [
        { name: "Content-Disposition", value: 'attachment; filename="server-file.zip"' },
        { name: "Content-Type", value: "application/zip" }
      ]
    });
    // The value comes from the script's own realm, so compare the property.
    assert.equal(response?.cancel, true, "Firefox must cancel the response before the download manager sees it");
    assert.ok(
      !worker.calls.some((call) => call.startsWith("cancel:") || call.startsWith("pause:")),
      "Firefox must not cancel or pause a download item, because none may exist"
    );
    await settle();
    const forwarded = downloadMessages(worker).at(-1);
    assert.equal(forwarded.downloads[0].url, "https://example.test/server-file.zip");
    assert.equal(forwarded.downloads[0].suggestedFilename, "server-file.zip");
    assert.equal(forwarded.protocol, 2);

    // A refused pre-download request goes back to the browser, and that replay
    // must not be cancelled again.
    worker.control.nativeMode = "refuse";
    worker.calls.length = 0;
    const replayUrl = "https://example.test/refused.zip";
    const refused = event.listeners[index]({
      url: replayUrl, method: "GET", type: "main_frame", tabId: 1, timeStamp: Date.now(),
      responseHeaders: [{ name: "Content-Disposition", value: "attachment" }]
    });
    assert.equal(refused?.cancel, true);
    await settle(80);
    assert.ok(worker.calls.includes("download"), "Firefox must replay a refused download into the browser");
    const replay = event.listeners[index]({
      url: replayUrl, method: "GET", type: "main_frame", tabId: 1, timeStamp: Date.now(),
      responseHeaders: [{ name: "Content-Disposition", value: "attachment" }]
    });
    assert.equal(replay, undefined, "a download replayed by this extension must not be cancelled again");
  }

  // Firefox: erase a cancelled entry again while the list still reports it.
  if (rootName === "browser") {
    const stores = { session: {}, local: {} };
    const worker = startWorker(relativePath, rootName, stores);
    worker.control.searchResult = [{ id: 93, state: "interrupted" }];
    worker.fire(newDownload(93, "https://example.test/retry-erase.zip"));
    await settle();
    assert.deepEqual(
      worker.calls,
      ["prepare", "cancel:93", "erase:93", "erase:93", "native"],
      "Firefox must erase a cancelled entry again while the download list still reports it"
    );
  }
}

// The navigation route: a declarativeNetRequest redirect sends a GET navigation
// that ends in a file type to handoff.html, and the page hands the URL to the
// native host. No chrome.downloads call takes part in this path.
function navigationWorker() {
  const mock = browserApi("chrome");
  const context = {
    chrome: mock.api,
    URL,
    navigator: { userAgent: "qtIDM interception test" },
    btoa(value) { return Buffer.from(value, "binary").toString("base64"); },
    unescape,
    console: { error() {} }
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, "browser/chrome/service_worker.js"), "utf8"),
    context,
    { filename: "browser/chrome/service_worker.js" }
  );
  return { context, mock };
}

// Install and update must reset the state and still create the menu entries.
async function testInstallStateReset() {
  const { context, mock } = navigationWorker();
  const now = Date.now();
  await context.rememberHandled({ id: 41 });
  assert.equal(
    await context.downloadGateReason({ id: 41, url: "https://example.test/a.zip", state: "in_progress", startTime: now }),
    "already-handled"
  );
  await context.clearExtensionState();
  assert.equal(
    await context.downloadGateReason({ id: 41, url: "https://example.test/a.zip", state: "in_progress", startTime: now }),
    "",
    "an install or update must forget handled ids"
  );
  assert.ok(
    mock.api.declarativeNetRequest.sessionRules.some((rule) => rule.id === 5001),
    "navigation rules must be rebuilt after the reset"
  );
  // A smaller saved list must not leave the old trailing rules behind.
  mock.api.storage.local.get = async () => ({ "qtidm-settings": { includedExtensions: "zip,7z" } });
  await context.syncNavigationRules();
  assert.equal(
    mock.api.declarativeNetRequest.sessionRules.filter((rule) => rule.action.type === "redirect").length,
    1,
    "a shorter list must remove the rules it no longer needs"
  );

  // The install handler must run to the end: it clears state, then creates
  // every menu entry.
  for (const listener of mock.api.runtime.onInstalled.listeners) await listener();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    mock.api.contextMenus.created.slice().sort(),
    ["qtidm-all-links", "qtidm-link", "qtidm-selected-links"],
    "onInstalled must create the context menu entries"
  );
}

async function testNavigationRouting() {
  const { context, mock } = navigationWorker();
  const sessionRules = () => mock.api.declarativeNetRequest.sessionRules;
  const settingsStore = (settings) => {
    mock.api.storage.local.get = async () => ({ "qtidm-settings": settings });
  };

  await context.syncNavigationRules();
  const redirects = () => sessionRules().filter((rule) => rule.action.type === "redirect");
  const matches = (url) => redirects().some((rule) => new RegExp(rule.condition.regexFilter, "i").test(url));
  const redirect = redirects()[0];
  assert.ok(redirect, "Chrome must install a navigation redirect rule");
  assert.equal(redirect.id, 5001, "the redirect rule ids must start at 5001");
  assert.ok(redirects().length > 1, "the file types must be split over several rules");
  assert.equal(
    redirects().map((rule) => rule.id).join(","),
    redirects().map((_, index) => 5001 + index).join(","),
    "the redirect rule ids must be contiguous"
  );
  for (const rule of redirects()) {
    assert.equal(rule.action.type, "redirect");
    assert.equal(
      rule.action.redirect.regexSubstitution,
      "chrome-extension://qtidm-test-extension/handoff.html?src=\\0",
      "the redirect must pass the original URL to the handoff page"
    );
    assert.equal(rule.condition.resourceTypes.join(","), "main_frame,sub_frame");
    assert.equal(rule.condition.requestMethods.join(","), "get");
    assert.equal(rule.condition.isUrlFilterCaseSensitive, false);
    // Chrome skips a rule whose compiled regex needs more than 2KB.
    assert.ok(
      rule.condition.regexFilter.length < 512,
      `a rule with a long pattern is skipped by Chrome: ${rule.condition.regexFilter}`
    );
  }

  assert.ok(matches("https://example.test/file.zip"), "a file navigation must match");
  assert.ok(matches("https://example.test/file.zip?token=a&b=2"), "a query must not stop the match");
  assert.ok(matches("https://example.test/file.ISO"), "the match must ignore case");
  assert.ok(matches("https://cdn.example.test/a/b/file.7z"), "a nested path must match");
  assert.ok(matches("https://example.test/doc.pdf"), "a later group must still match");
  assert.ok(matches("https://example.test/app.AppImage"), "the last group must still match");
  assert.ok(!matches("https://example.test/page.html"), "a page must not match");
  assert.ok(!matches("https://example.test/file.zip/inner.html"), "only the end of the URL counts");
  assert.ok(!matches("https://example.test/clip.mp4"), "a video navigation plays inline and must not match");

  // A routed navigation goes to qtIDM without a chrome.downloads call.
  mock.calls.length = 0;
  let reply = null;
  await context.handleNavigationIntent(
    { url: "https://example.test/file.zip" },
    { tab: { id: 5, url: "https://example.test/page" } },
    (answer) => { reply = answer; }
  );
  assert.equal(reply.handled, true);
  assert.equal(reply.ok, true);
  assert.equal(mock.nativeMessages.at(-1).downloads[0].url, "https://example.test/file.zip");
  assert.deepEqual(
    mock.calls.filter((call) => /^(?:pause|resume|cancel|removeFile|erase|download)$/.test(call)),
    [],
    "the navigation route must not touch chrome.downloads"
  );

  // A failed handoff gives the URL back and must not be routed again.
  mock.failNativeAfterPrepare(new Error("qtIDM is not running"));
  reply = null;
  await context.handleNavigationIntent(
    { url: "https://example.test/refused.iso" },
    { tab: { id: 6 } },
    (answer) => { reply = answer; }
  );
  assert.equal(reply.handled, false);
  const allow = sessionRules().find((rule) => rule.action.type === "allow");
  assert.ok(allow, "a declined navigation must get an allow rule");
  assert.equal(allow.priority, 100);
  assert.equal(allow.condition.urlFilter, "|https://example.test/refused.iso|");
  assert.ok(allow.priority > redirect.priority, "the allow rule must win over the redirect rule");

  // An excluded host is left to the browser and removed from the rule.
  settingsStore({ interceptDownloads: true, excludedHosts: "example.test" });
  await context.syncNavigationRules();
  const scoped = sessionRules().find((rule) => rule.id === 5001);
  assert.ok(scoped, "the rule must stay for hosts that are not excluded");
  assert.equal(scoped.condition.excludedRequestDomains.join(","), "example.test",
    "an excluded host must be kept out of the rule");
  reply = null;
  await context.handleNavigationIntent(
    { url: "https://example.test/again.zip" },
    { tab: { id: 7 } },
    (answer) => { reply = answer; }
  );
  assert.equal(reply.handled, false);
  assert.equal(reply.reason, "excluded");

  // Switching the route off removes the rule.
  settingsStore({ interceptNavigations: false });
  await context.syncNavigationRules();
  assert.equal(redirects().length, 0, "the switch must remove every redirect rule");

  // Pausing interception also removes it.
  settingsStore({ interceptNavigations: true, pauseInterception: true });
  await context.syncNavigationRules();
  assert.equal(redirects().length, 0, "pause must remove every redirect rule");
  settingsStore({});
  await context.syncNavigationRules();
  assert.ok(redirects().length > 1, "the rules must come back when routes are on");
}

function handoffPage(search, respond, sharedStore) {
  const replaced = [];
  const sent = [];
  const store = sharedStore || new Map();
  const nodes = {
    state: { textContent: "", classList: { toggle() {} } },
    detail: { textContent: "" }
  };
  const context = {
    chrome: { runtime: { async sendMessage(message) { sent.push(message); return respond(message); } } },
    location: { search, replace(url) { replaced.push(url); } },
    sessionStorage: {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, value); }
    },
    document: { getElementById(id) { return nodes[id] || null; } },
    URL,
    JSON,
    Date,
    Number,
    Object,
    decodeURIComponent
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, "browser/chrome/handoff.js"), "utf8"),
    context,
    { filename: "browser/chrome/handoff.js" }
  );
  return new Promise((resolve) => setTimeout(() => resolve({ replaced, sent, nodes, context }), 20));
}

async function testHandoffPage() {
  const url = "https://example.test/file.zip?token=a&b=2";

  const accepted = await handoffPage(`?src=${url}`, async () => ({ ok: true, handled: true }));
  assert.equal(accepted.sent[0].type, "navigationIntent");
  assert.equal(accepted.sent[0].url, url, "the handoff page must keep the whole URL, query included");
  assert.deepEqual(accepted.replaced, [], "an accepted navigation must not go back to the browser");
  assert.equal(accepted.nodes.state.textContent, "Sent to qtIDM");

  const declined = await handoffPage(`?src=${url}`, async () => ({ ok: true, handled: false, reason: "excluded" }));
  assert.deepEqual(declined.replaced, [url], "a declined navigation must return to the browser");

  const failed = await handoffPage(`?src=${url}`, async () => { throw new Error("worker is gone"); });
  assert.ok(failed.sent.some((message) => message.type === "allowNavigation"),
    "a dead worker must still allow the URL through");
  assert.deepEqual(failed.replaced, [url]);

  // The same URL reaching the page twice in this tab is never routed twice.
  const store = new Map();
  await handoffPage(`?src=${url}`, async () => ({ ok: true, handled: true }), store);
  const looped = await handoffPage(`?src=${url}`, async () => ({ ok: true, handled: true }), store);
  assert.ok(!looped.sent.some((message) => message.type === "navigationIntent"),
    "a repeated handoff must not be routed again");
  assert.deepEqual(looped.replaced, [url]);
}

// Firefox Manifest V2 can ignore world: "MAIN". The page hook then runs in the
// isolated world, must not mark the document, and the bridge must inject it
// once, inline, from the same file.
async function testInlineHookFallback(relativePath) {
  const state = { requests: 0, scripts: [], attributes: new Map(), posts: [] };
  const docEl = {
    nodeType: 1,
    tagName: "HTML",
    getAttribute(name) { return state.attributes.has(name) ? state.attributes.get(name) : null; },
    setAttribute(name, value) { state.attributes.set(name, String(value)); },
    appendChild(node) { state.scripts.push(node); return node; },
    removeChild() {},
    addEventListener() {}
  };
  const context = {
    document: {
      documentElement: docEl,
      head: docEl,
      body: docEl,
      readyState: "complete",
      title: "Page",
      addEventListener() {},
      createElement(tag) { return { tagName: String(tag).toUpperCase(), textContent: "", remove() {} }; }
    },
    location: { href: "https://app.example.test/watch" },
    URL,
    MutationObserver: class { observe() {} },
    addEventListener() {},
    setTimeout,
    clearTimeout,
    postMessage(data) { state.posts.push(data); },
    chrome: {
      runtime: {
        async sendMessage(message) {
          if (message?.type === "getPageHookSource") {
            state.requests += 1;
            return { ok: true, source: "const closingTag = \"</script>\";window.__qtidmInlineHook = true;" };
          }
          return { ok: true };
        },
        onMessage: { addListener() {} }
      },
      storage: { onChanged: { addListener() {} } }
    }
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, relativePath), "utf8"), context, { filename: relativePath });
  await new Promise((resolve) => setTimeout(resolve, 90));

  assert.equal(state.requests, 1, `${relativePath} must ask for the page hook source once`);
  assert.equal(state.scripts.length, 1, `${relativePath} must inject the page hook inline once`);
  const injectedText = state.scripts[0].textContent;
  assert.ok(injectedText.includes("window.__qtidmInlineHook = true;"),
    `${relativePath} must inject the source the background returned`);
  assert.ok(!/<\/script/i.test(injectedText),
    `${relativePath} must not leave a \"</script\" in the injected text`);
  assert.ok(injectedText.includes("<\\/script>"),
    `${relativePath} must escape \"</script\" in the injected text`);

  // The same file must stay inert when the browser runs it in the isolated world.
  const isolated = {
    wrappedJSObject: {},
    document: { documentElement: docEl },
    location: { href: "https://app.example.test/watch" },
    postMessage(data) { state.posts.push(data); },
    setTimeout,
    addEventListener() {}
  };
  isolated.window = isolated;
  isolated.globalThis = isolated;
  state.attributes.clear();
  vm.createContext(isolated);
  vm.runInContext(pageHookSource(relativePath.replace("content_bridge.js", "page_hook.js")), isolated,
    { filename: `${relativePath}#page-hook-isolated` });
  assert.equal(state.attributes.get("data-qtidm-hook"), undefined,
    `${relativePath.replace("content_bridge.js", "page_hook.js")} must not mark the document from the isolated world`);
  assert.ok(!state.posts.some((data) => data?.type === "pageHookReady"),
    `${relativePath.replace("content_bridge.js", "page_hook.js")} must not report ready from the isolated world`);
}

Promise.all([
  testVariant("browser/chrome/service_worker.js", "chrome"),
  testVariant("browser/firefox/background.js", "browser"),
  testNavigationRouting(),
  testInstallStateReset(),
  testHandoffPage(),
  testDownloadGate("browser/chrome/service_worker.js", "chrome"),
  testDownloadGate("browser/firefox/background.js", "browser"),
  testContentBridge("browser/chrome/content_bridge.js"),
  testContentBridge("browser/firefox/content_bridge.js"),
  testShadowDomTraversal("browser/chrome/content_bridge.js"),
  testShadowDomTraversal("browser/firefox/content_bridge.js"),
  testFrameworkComponentSniffing("browser/chrome/content_bridge.js"),
  testFrameworkComponentSniffing("browser/firefox/content_bridge.js"),
  testCrossOriginIframeBridge("browser/chrome/content_bridge.js"),
  testCrossOriginIframeBridge("browser/firefox/content_bridge.js"),
  testServiceWorkerStreamPuller("browser/chrome/content_bridge.js"),
  testInlineHookFallback("browser/chrome/content_bridge.js"),
  testInlineHookFallback("browser/firefox/content_bridge.js"),
  testServiceWorkerStreamPuller("browser/firefox/content_bridge.js")
]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
