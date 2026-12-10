# Browser integration: direct download interception

This document records what each browser lets an extension do, where qtIDM
intercepts a download, why the earlier implementation behaved badly, and which
downloads still have to fall back to the browser.

The requirement is that a supported download never becomes a browser-managed
download: the browser must not create the item, and qtIDM must own the
transfer. Cancelling an item the browser already created is treated as a
fallback, never as the mechanism.

## 1. Where an extension can intercept a download

| Browser | Point that stops the download before an item exists | Available to an ordinary extension? |
| --- | --- | --- |
| Chrome, Manifest V3 | blocking `webRequest.onHeadersReceived` | **No.** MV3 grants `webRequestBlocking` only to policy-installed extensions ([docs](https://developer.chrome.com/docs/extensions/reference/api/webRequest), [issue 40849349](https://issues.chromium.org/issues/40849349)) |
| Chrome, Manifest V3 | `declarativeNetRequest` redirect of the navigation request to an extension page | **Yes**, for GET navigations whose URL ends in a file type. The rule runs before any response exists, so the browser never receives the attachment. Cannot test `Content-Disposition`, MIME type or size |
| Chrome, Manifest V3 | `chrome.debugger` (`Fetch.enable`, `Network.setBlockedURLs`) | Technically yes, not usable: it shows a permanent "started debugging this browser" infobar and needs the `debugger` permission for all tabs |
| Chrome, Manifest V3 | page-level `click` interception in a content script | **Yes.** Stops a link-triggered download before any request is made |
| Firefox, WebExtensions (MV2) | blocking `webRequest.onHeadersReceived` | **Yes**, with the `webRequestBlocking` permission |
| Firefox, WebExtensions (MV2) | page-level `click` interception | **Yes** |

Chrome has no `onBeforeDownload` event, and `chrome.downloads.onCreated` fires
*after* the browser created the `DownloadItem`
([API reference](https://developer.chrome.com/docs/extensions/reference/api/downloads)).
So the two mechanisms used here are different by design:

- **Firefox: response-level interception.** A blocking `onHeadersReceived`
  listener sees the response before the download service does. When a `GET`
  `main_frame` response carries `Content-Disposition: attachment`, the listener
  forwards the URL to qtIDM and returns `{cancel: true}`. The download service
  never sees the response, so **no `Download` object is created, no downloads
  row is written and no Places record appears**. The tab stays on its page and
  the cancelled load is not shown as a failed navigation.
- **Chrome: intent-level interception.** A content script stops clicks on links
  that the browser would turn into a download (`a[download]`, or an HTTP(S) link
  whose path ends in a known archive/media/document extension) with
  `preventDefault()` and `stopImmediatePropagation()`. No request is made, so
  nothing enters the download manager. The background script then sends the
  download to qtIDM.
- **Chrome: navigation routing.** A click is not the only way a download
  starts. `window.location = "…zip"`, a GET form submit, a `target="_blank"`
  navigation and a server redirect into a file reach the download service with
  no click, so the content script never sees them. A `declarativeNetRequest`
  session rule redirects that navigation to `handoff.html` before a response
  exists, and the page hands the URL to qtIDM. See section 11.

Both adapters forward to qtIDM first and only replay into the browser when qtIDM
declines, so a refused request is not lost.

## 2. Root causes of the reported defects

The two symptoms have different causes and are fixed independently. The Chrome
fix is not needed in Firefox, and the Firefox cleanup is not needed in Chrome.

### Chrome: old downloads came back after a restart

Chrome does **not** re-create or restart those downloads. It re-materialises the
persisted download records as `DownloadItem` objects and notifies every observer,
which the extension receives as a fresh `onCreated` event:

```
DownloadHistory::QueryCallback
  → DownloadHistory::LoadHistoryDownloads        (rows from the history DB)
    → DownloadManager::CreateDownloadItem
      → DownloadManagerImpl::OnDownloadCreated   (chrome/browser/...)
        → ExtensionDownloadsEventRouter::OnDownloadCreated
          → chrome.downloads.onCreated
```

`DownloadManagerImpl::ImportInProgressDownloads` does the same for rows from the
in-progress database. A cancelled download is stored as an interrupted row with
interrupt reason `USER_CANCELED`, so the replayed item reports
`state: "interrupted"` and `error: "USER_CANCELED"`. No bytes are transferred;
the items are history records. This matches
[chromium issue 451089037](https://issues.chromium.org/issues/451089037)
(reproduced on Chrome 141 stable and 155 beta).

So the old extension was processing **historical download records**, not new
events, and not restored requests. It forwarded each replayed record to qtIDM.

1. **The listener had no state filter.** Every replayed record was treated as a
   new download.
2. **The restart guard was dead code.** `isProcessed()` and `markProcessed()`
   existed but were never called, and the persisted `qtidm-extension-start`
   timestamp was read and written but never compared with `item.startTime`. The
   `processedIdsSet` therefore stayed empty for the whole life of the extension.
3. **Downloads were paused, not cancelled.** A paused `DownloadItem` is durable:
   Chrome keeps it and restores it on the next launch, which fires `onCreated`
   again. Each restart added more paused items and more prompts. FDM shows the
   same weakness, because its extension also pauses the browser download
   ([FDM extension description](https://chromewebstore.google.com/detail/download-with-free-downlo/jlodlegnpjplclncjkgolcmdhjmlokna)).
4. **The restore path could loop.** After a refusal the extension called
   `chrome.downloads.download()` and relied on `byExtensionId` plus an in-memory
   one-shot map. Some Chrome builds omit `byExtensionId` for extension-created
   downloads, and an MV3 worker is stopped when idle, so the marker disappeared
   and the restored download was intercepted again.
5. **No idempotency.** Neither the extension nor the native host could recognise
   a request that had already been applied, so a repeated event added a second
   download and a second prompt.

### Firefox: cancelled entries stayed in the download list

Firefox did not show the resurrection behaviour, and the reason is visible in
`toolkit/components/extensions/parent/ext-downloads.js`:

- `DownloadMap.lazyInit()` adds a view to `Downloads.ALL`, and a new view receives
  `onDownloadAdded` for every download already in the list (see
  `DownloadList.addView`). Existing downloads are therefore replayed.
- The replay happens while `lazyInit()` runs, but listeners are attached only
  *after* `DownloadMap.getDownloadList()` resolves
  (`registerPromise.then(() => DownloadMap.on(event, handler))`). The replayed
  events fire before any listener exists, so an extension never sees old items.

This is why Firefox did not resurrect downloads even with the old listener, and
`testDownloadGate` keeps it as a regression requirement for both browsers.

The Firefox defect is in the cleanup step of the old fallback path:

1. **`downloads.erase()` does not stop a download.** It calls
   `DownloadList.remove()`, which only unlinks the item. The old failure path used
   `pause()` and then `resume()`, which left paused items in the list.
2. **`downloads.removeFile()` cannot succeed for the item being removed.** The API
   throws `Cannot remove incomplete download id` for any download that is not
   `complete`, and `cancel()` already removes the partial data. The old code still
   called it, so the cleanup sequence always carried a rejected call.
3. **A cancelled item can still be listed for one update cycle**, so a single
   erase can leave the cancelled entry visible in the panel.

## 3. Architecture

```
Chrome
  page click on a download link ──► content_bridge stops the click
                                    (no request, no DownloadItem)
                                    └─► downloadIntent ─► prepare host ─► native message

Firefox
  GET main_frame response ──► blocking onHeadersReceived
    Content-Disposition: attachment?  ── yes ─► prepare host ─► native message
                                       └─────► {cancel: true}: no DownloadItem

Both
  native host declines ─► replay with downloads.download(), marked as our own
```

The post-start path (`downloads.onCreated`) still exists, but it is **off by
default** (`captureAfterStart`) and is labelled in the popup as a fallback, not
as direct interception. It is the only path for the download types listed in
section 9.

### The page hook

`page_hook.js` is a **MAIN-world content script** in both manifests, so it runs
in the page's own JavaScript context. A page Content-Security-Policy that blocks
inline scripts, such as the one on kwik.cx, cannot stop it: the browser loads it
as a file, not as an inline `<script>` element. It runs at `document_start` in
every frame and reports only with `window.postMessage`, because a MAIN-world
script has no extension API. `content_bridge.js` runs in the isolated world and
keeps the open-Shadow-DOM fallback scan, but only when the hook has not marked
`documentElement` with `data-qtidm-hook="1"`.

Firefox on Manifest V2 may ignore `world: "MAIN"`. A content script's isolated
world has `window.wrappedJSObject` and the page world does not, so the hook
checks for it and stays inert when it is not in the page world, without marking
the document. The bridge then asks the background for the text of
`page_hook.js` and inserts it once as an inline `<script>`, after it escapes every
`</script` in that text to `<\/script` so the text cannot close the element early.
A strict page CSP can
still block that inline copy, so the isolated-world scan stays as the last
fallback.

### The gate

`downloadGateReason(item)` returns a reason string when the item must be left
alone, or an empty string when it may be intercepted:

| Reason | Condition |
| --- | --- |
| `invalid-item` | no numeric download id |
| `unsupported-scheme` | not `http:`/`https:` |
| `own-download` | `byExtensionId` is this extension, or the id was created by a replay |
| `not-in-progress` | the item reports `complete`, `interrupted` or `cancelled` |
| `own-restore` | the URL was replayed by this extension within the last 2 minutes |
| `already-handled` | the download id is in the persisted seen set |
| `historical` | `startTime` is older than the start of this browser session |
| `duplicate` | the same URL is already being forwarded |

Settings (interception switch, pause, excluded hosts, URL patterns and
extensions, minimum size, Alt bypass) are applied after the gate.

### Session scope and persistent state

All state lives in `storage.session`, which the browser clears when it exits, so
one browser run cannot inherit the decisions of the previous one:

| Key | Content |
| --- | --- |
| `qtidm-session` | session id and `startedAt` in milliseconds |
| `qtidm-seen` | handled download ids, bounded to 500 |
| `qtidm-own` | ids and URL keys created by this extension, with an expiry |
| `qtidm-pending` | URL keys currently being forwarded, with an expiry |

`storage.session` survives an MV3 worker restart inside one browser run, which is
what stops a single download from being submitted twice. When the API is not
available the adapters fall back to `storage.local`; a stale `startedAt` only
makes the gate more conservative, never less.

An in-memory `reservations` set claims an id synchronously (before the first
`await`), so two events for one download queued in the same task cannot both pass
the asynchronous gate.

### Firefox blocking listener constraints

A blocking `webRequest` listener must answer synchronously. The listener
therefore reads a cached copy of the settings (`blockingSettings`) that is
refreshed at startup and on every `storage.onChanged` for `qtidm-settings`. Before
the cache is ready the listener answers `undefined`, which lets the download
continue in the browser instead of dropping it.

The own-URL marker is consulted before cancelling, so a download that this
extension replayed into the browser is never cancelled a second time. The marker
is persisted in `storage.session`, and `loadState()` runs at startup so the
listener can consult it.

### Browser differences that stay separate

| Concern | Chrome | Firefox |
| --- | --- | --- |
| Primary mechanism | Content-script click interception | Blocking `onHeadersReceived` + `{cancel: true}` |
| Download item ever exists | Only for the fallback path | No |
| History replay reaches the listener | Yes, on every browser start | No: the replay fires before listeners attach |
| Fallback cleanup calls | `cancel` → `removeFile` → `erase` | `cancel` → `erase`, then erase again while `search` still finds it |
| `removeFile` | Required before `erase` for a completed file | Rejected for every incomplete download, so never called |
| `erase` alone | Removes the item and aborts it | Only unlinks the item, so `cancel` must come first |
| Worker lifetime | Stopped when idle, so all state is persisted | Persistent background page; state is still persisted |
| `storage.session` | Cleared on browser exit | Cleared on browser exit |

Both adapters share the gate, the settings, the intent handler and the native
messaging protocol. Only the interception point and the cleanup calls differ.

## 4. Lifecycle rules

| Situation | Behaviour |
| --- | --- |
| Click on a download link (both browsers) | Click stopped, request prepared, forwarded with a `requestId`; the browser makes no request |
| Firefox: attachment response | Response cancelled, forwarded; no download item is created |
| qtIDM declines a pre-download request | Replayed with `downloads.download()`, marked as this extension's own |
| Fallback path enabled, new download | Prepare host, cancel, erase, forward with a `requestId` |
| Fallback path disabled (default) | The item is left to the browser |
| Browser restart | `storage.session` is empty; replayed items are `complete`/`interrupted` or older than the session start and are ignored |
| Extension reload / worker restart | Seen ids and own-restore markers are still in `storage.session`; the same id is ignored |
| Cancelled download | `state` is not `in_progress` and the start time predates the session: never forwarded |
| Completed download | Never forwarded (`state` check) |
| Interrupted download | Left to the browser |
| Native host unavailable | Nothing was cancelled for a pre-download request, so the browser keeps its download |
| Duplicate event | One logical request: persisted seen id plus the synchronous reservation |
| No `onChanged` handling | Deliberate: reacting to state changes re-introduces the restored-item failure mode |

## 5. Native messaging protocol, version 2

Every message carries `protocol: 2`. The host answers `unsupported-protocol` with
both versions when they differ, so a stale extension cannot be misread.

Download requests carry an idempotency key:

```json
{
  "protocol": 2,
  "requestId": "mq3f1x-8d2k:41:1750000000000",
  "downloads": [
    {
      "url": "https://example.test/file.zip",
      "requestId": "mq3f1x-8d2k:41:1750000000000",
      "headers": { "Cookie": "…", "Referer": "…", "User-Agent": "…" },
      "cookies": [ { "name": "…", "value": "…", "domain": "…", "path": "/" } ],
      "method": "",
      "body": "",
      "suggestedFilename": "file.zip"
    }
  ]
}
```

The host keeps a bounded ledger of applied request ids in
`<data dir>/native-host-requests.json` (256 entries, 24 hours) and answers a
repeat with `{"ok": true, "accepted": true, "duplicate": true}` without asking
qtIDM again. The ledger records an answer even when qtIDM refused the request,
because the user has already seen that prompt. Invalid identifiers are rejected
with `invalid-request-id`.

`type: "status"` reports `protocol` and `applicationVersion` for compatibility
checks.

Firefox pre-download requests use `<session>:pre:<fnv1a-url-hash>:<timeStamp>` as
the request id, so the same URL loaded twice in one session is two requests while
a repeated listener call for one response is one request.

## 6. Metadata

Forwarded: original URL, suggested filename from `Content-Disposition` (the
browser's collision suffix is removed), MIME type, HTTP method and POST body
(from `webRequest`), request headers limited to `Accept`, `Accept-Language`,
`Authorization`, `Cookie`, `Origin`, `Referer`, `User-Agent`, `Sec-CH-UA*` and
`Sec-Fetch-*`, RFC 6265-scoped cookies with their domain, path, secure,
host-only and expiry attributes, referrer, and the page title.

Not forwarded: anything from another origin's cookie jar that does not match the
target URL; headers outside the allow-list; credentials in logs. The native host
rejects header and cookie values that contain CR or LF.

## 7. Configuration

A click is intercepted for `a[download]` links and for HTTP(S) links whose path
ends in an archive, installer, disk-image, torrent or document extension. Audio
and video types are exempt because browsers play them inline, so a click on one
means "view", not "save"; the media capture switch covers those.

Both popups expose: intercept downloads, **capture downloads the browser already
started** (off by default, described as a fallback), pause interception, capture
page media, excluded hosts, excluded URL patterns (wildcards,
`example.com/files/*`), excluded extensions, included extensions, minimum size,
and Alt bypass. Each browser has its own extension and its own stored settings.

## 8. Tests

`tests/browser_interception_test.cjs` runs both real background scripts and both
content bridges in Node VM contexts with a fake browser.

| Scenario | Expected result | Assertion |
| --- | --- | --- |
| Chrome: click on a file link | Click stopped, one intent message, no request | `preventDefault` and `stopImmediatePropagation` called; `downloadIntent` carries the URL |
| Chrome: click on a page link | Default action kept | nothing prevented, no message |
| Intent accepted by the host | Forwarded without touching the download manager | Chrome/Firefox `["prepare","native"]` |
| Firefox: attachment response | Cancelled, forwarded, no download item | `{cancel: true}` and one download message with `protocol: 2` |
| Firefox: host refuses a pre-download request | Replayed in the browser, replay not cancelled | `download` call, second listener call returns `undefined` |
| Fallback off (default) | `onCreated` ignored | no calls |
| Fallback on, new direct download | Forwarded once with item cleanup | Chrome `["prepare","cancel:1","removeFile:1","erase:1","native"]`; Firefox `["prepare","cancel:1","erase:1","native"]` |
| Firefox list still shows the item | Erased a second time | `["prepare","cancel:93","erase:93","erase:93","native"]` |
| History replay at launch | Nothing forwarded | no calls |
| Browser restart (Chrome regression) | Old items ignored, new download still forwarded | no calls, then one request |
| Restored record with a stop reason | Ignored even when `state` is absent | no calls |
| Worker restart in one session | Same id ignored | no calls |
| Duplicate events in one task | One request | one download message |
| Refused by qtIDM (fallback path) | Replayed in the browser, not intercepted again | `… "native","download"` |
| Native host unavailable | Browser download untouched | `["prepare"]` |
| Excluded host or URL pattern | Browser handles it | no calls |
| Unsupported scheme / own download | Ignored | no calls |
| Chrome: file navigation (`window.location`, GET form) | Redirect rule sends it to `handoff.html`, one request to qtIDM, `chrome.downloads` untouched | rule id 5001, `no pause/cancel/erase/download` calls |
| Chrome: navigation refused | Allow rule wins for that URL, page returns it to the browser | allow rule priority 100 |
| Chrome: excluded host | Rule keeps the host in `excludedRequestDomains`; page returns the URL | `excludedRequestDomains` contains the host |
| Chrome: route switch off or pause | Rules removed | no rule in the 5001 range |
| Chrome: same handoff twice in one tab | Routed once | one `navigationIntent` |

Real-browser end-to-end runs (`tests/browser_extension_e2e.py`) still cover
cookie, referrer and User-Agent forwarding through native messaging for both
browsers; they need Chrome for Testing with Puppeteer, or Firefox with
`web-ext`, and skip when that tooling is absent.

## 9. Known limitations

### Chrome: no response-level interception is possible

Manifest V3 withholds blocking `webRequest` from ordinary extensions, and no
other API exposes "this response is an attachment" before the download manager
acts. Chrome has two hooks instead: the click (`content_bridge.js`) and the
navigation request (`handoff.html` through `declarativeNetRequest`). Neither can
see a header, so neither can test `Content-Disposition`, MIME type or size. The
cases below are **left to the browser** by default. The opt-in
`captureAfterStart` fallback cancels and reroutes them, but that is
post-creation cancellation and is documented as such in the popup.

| Download type | Chrome | Reason |
| --- | --- | --- |
| `a[download]` link, `Content-Disposition` link, file-extension link | Intercepted before start | Click is stopped; no request |
| `window.location = "…file.zip"`, `form.submit()` GET, `target="_blank"` | Intercepted before start | The navigation request is redirected to the handoff page; no response is ever fetched |
| Server redirect into `…file.zip` | Intercepted before start | The rule tests each URL in the redirect chain, so the final URL matches |
| `POST` form download | Browser | A redirect cannot reproduce a POST body |
| Navigation to an opaque URL that answers with an attachment | Browser | The URL has no file extension, so no rule can match it without breaking ordinary pages |
| `blob:` / `data:` URL built by page script | Browser | The URL only exists inside the page session |
| `fetch` + `showSaveFilePicker`, XHR + `msSaveBlob` | Browser | Never becomes a navigation or a download request |
| Right-click "Save link as" | Depends | The click path covers dispatched clicks only; the context menu does not |
| Downloads started by another extension | Browser | No click and no navigation the rule can scope to this extension |

### Firefox

- **Attachment responses are covered; the rest is not.** `webRequest` sees the
  `main_frame` response, so a GET attachment is cancelled before it starts. A
  `POST` attachment is not intercepted (the body cannot be reproduced from a
  `webRequest` cancellation), and a `blob:` download is not a network request at
  all. Those use the opt-in fallback.
- **The tab keeps its page.** A cancelled `main_frame` load leaves the previous
  document in place. This is the intended behaviour and is not shown as an error
  page.

### Both browsers

- **Session-dependent URLs** are forwarded as observed. qtIDM keeps the referrer
  and page title so its site adapters can recover expired links, but an
  extension cannot mint a new token.
- **A cancelled Chrome fallback item is visible briefly.** It exists between
  `cancel()` and `erase()`. This is exactly why the fallback is off by default.
- **Firefox keeps a Places record for the fallback path.** `downloads.erase()`
  removes the item from the downloads panel but not from the Library listing,
  which is Places-backed ([bug 1890187](https://bugzilla.mozilla.org/show_bug.cgi?id=1890187)).
  No WebExtension API removes one Places download record. Downloads intercepted
  before start never reach Places at all.
- **Chrome detail:** the fallback cleanup needs `removeFile` before `erase` for a
  completed file; Firefox rejects `removeFile` for incomplete items.
- **Navigation routing cannot be size-limited.** A `declarativeNetRequest` rule
  decides from the URL alone, so `minDownloadBytes` applies only after qtIDM has
  the response headers.

## 10. How other managers do it

- **IDM** used an NPAPI plugin plus blocking `webRequest` listeners in the MV2
  era, which is genuine pre-download interception and is no longer possible in
  Chrome MV3
  ([analysis](https://stackoverflow.com/questions/17608498/how-does-internet-download-managers-chrome-extension-work)).
  Its modern extension still ships `webRequest`, `declarativeNetRequest` and
  `downloads` permissions, registers the `com.tonec.idm` native-messaging host,
  and is reported to also open a loopback socket at `ws://127.0.0.1:1001`
  ([permission inventory](https://amibeingpwned.com/extensions/tonec-idm-integration-module),
  [host registration](https://github.com/imacncheese/open-download-manager/blob/main/docs/REVERSE_ENGINEERING.md)).
  The vendor does not publish its rule set, so the exact split between the
  click path, the request path and the post-start path is not verifiable from
  outside. What is verifiable is the shape: the download is handed to the
  desktop program and the desktop program performs the transfer itself.
- **Free Download Manager** observes new downloads, pauses them and sends the URL
  to the application over a native client
  ([FDM](https://chromewebstore.google.com/detail/download-with-free-downlo/jlodlegnpjplclncjkgolcmdhjmlokna)).
  That is post-creation, so the browser item exists first; qtIDM keeps the same
  path only as the opt-in `captureAfterStart` fallback, for the reason in
  section 2.
- **JDownloader** offers a context-menu mode and an optional "interrupt the
  built-in download manager" mode that needs its native client, plus a
  clipboard/LinkGrabber path
  ([extension](https://chromewebstore.google.com/detail/download-with-jdownloader/jfpmbokkdeapjommajdfmmheiiakdlgo)).
  Its interception mode is opt-in, which matches qtIDM's `pauseInterception`
  switch.

## 11. Chrome navigation route: declarativeNetRequest and the handoff page

Section 1 leaves one Chrome case open: a download the page starts without a
click. This section closes it without the `chrome.downloads` namespace, so no
part of the browser download application takes part in the transfer.

### Mechanism

1. The service worker builds `declarativeNetRequest` **session rules** from the
   current settings. They match a GET navigation (`main_frame` or `sub_frame`)
   whose URL ends in a file extension from the archive, installer, disk-image
   and document set, or from the user's **Only intercept extensions** list when
   that list is not empty. Chrome skips a `regexFilter` whose compiled form needs
   more than 2KB, so the file types are split over several rules of eight types
   each. The ids start at 5001 and are contiguous.
2. Each rule action is `redirect` with
   `regexSubstitution: chrome-extension://<id>/handoff.html?src=\0`, so the
   original URL reaches the handoff page intact, query string included.
3. `handoff.html` shows a short status and sends `navigationIntent` over
   `runtime.sendMessage`.
4. The worker applies the same policy as every other path: the interception
   switch, pause, the navigation switch, the Alt bypass and `isExcluded()`. On
   acceptance it calls the native host (`prepare`, then the download request)
   with cookies, referrer and User-Agent taken from the observed request. The
   page then reports that qtIDM owns the transfer.
5. On refusal, or when the host fails, the worker adds a higher-priority `allow`
   session rule for that exact URL. The page then calls
   `location.replace(originalUrl)`, and the allow rule stops the redirect rule
   from catching the same URL again. Allow rules expire after two minutes and
   are removed on the next rule sync.

Because the navigation is redirected before the request is sent, the browser
never receives the attachment response. There is no `DownloadItem`, no
downloads history row and no partial file, so nothing has to be cancelled or
erased afterwards.

### State

| Item | Where | Lifetime |
| --- | --- | --- |
| Redirect rules | `chrome.declarativeNetRequest` session rules, ids from 5001 | Browser run; rebuilt by the worker at start, on install and on every settings change |
| Allow rules | Session rules, ids from 6000 | Two minutes, then removed by the next sync |
| Allow rule list | `storage.session` key `qtidm-nav-allow` | Browser run |
| Loop guard | `sessionStorage` in the handoff page, per tab | 5 seconds per URL |

### Settings and limits

The route has its own switch in the Chrome popup, **Route file navigations**,
on by default, plus the existing pause switch and excluded hosts. Excluded
hosts become `excludedRequestDomains` on the rule itself, so a known host never
sees a redirect. Excluded URL patterns and the Alt bypass are checked when the
intent arrives, which costs one redirect and one give-back for those cases.

- **GET only.** A POST body cannot be reproduced through a redirect, so a POST
  download still uses the opt-in `captureAfterStart` fallback or stays in the
  browser.
- **URL pattern only.** The rule cannot test `Content-Disposition`, MIME type or
  the size, so an opaque URL (`/download?id=7`) that answers with an attachment
  is not routed, and `minDownloadBytes` cannot apply before the response.
- **Media stays inline.** Audio, video, images and HTML are not in the default
  list: a navigation to those means "view", so routing them would break the
  page. The media capture switch covers playback.
- **The tab shows the handoff page briefly.** After an accepted route the tab
  stays on that page, because the address it was going to no longer has a
  document. This is the same visual cost FDM and IDM pay for a routed
  navigation, and it replaces a cancelled or half-written browser download.

### Tests

`tests/browser_interception_test.cjs` runs the real service worker and the real
handoff page in Node VM contexts:

| Scenario | Expected result |
| --- | --- |
| Rule build | Rules 5001 and up are redirects to `handoff.html?src=\0`, `main_frame`/`sub_frame`, GET, case-insensitive; each `regexFilter` stays under the 2KB compile limit |
| Rule filter | Matches `file.zip`, `file.ISO`, `a/b/file.7z`, `doc.pdf`, `app.AppImage`, with and without a query; ignores `page.html`, `file.zip/inner.html`, `clip.mp4` |
| Rule shrink | A shorter saved extension list leaves one rule, not the old trailing rules |
| Accepted navigation | One `navigationIntent`, one download request, no `chrome.downloads` call |
| Host fails | No route, an allow rule at priority 100 for that exact URL |
| Excluded host | Host in `excludedRequestDomains`, page returns the URL |
| Route off or paused | Rules removed; they return when the route is back on |
| Handoff page: accepted | Full URL with `&` kept, no `location.replace` |
| Handoff page: refused, or worker gone | `allowNavigation` sent, URL returned to the browser |
| Handoff page: same URL twice | Routed once |
