# Changelog

## Unreleased

### Browser Integration
- Firefox on Manifest V2 can ignore `world: "MAIN"` and run `page_hook.js` in the content-script world. The hook now checks `window.wrappedJSObject`, which only the isolated world has, and stays inert there without marking the document. `content_bridge.js` then asks the background for the text of `page_hook.js` and inserts it once as an inline `<script>`, with every `</script` in the text escaped to `<\/script` so the text cannot close the element early; a strict page CSP can still block that copy, so the isolated-world open-Shadow-DOM scan stays as the last fallback.
- The page hook is now `page_hook.js`, a **MAIN-world content script** in both manifests, instead of an inline `<script>` element that `content_bridge.js` inserted. A page Content-Security-Policy that blocks inline scripts, such as the one on kwik.cx, no longer stops media discovery: blob, fetch, XHR, Shadow DOM and framework sniffing all run again on those pages. The hook marks `documentElement` with `data-qtidm-hook="1"` and posts `pageHookReady`; the isolated bridge keeps its open-Shadow-DOM fallback scan, but only when neither signal is present, and it waits one task so the two `document_start` scripts cannot report the same media twice.
- A download that qtIDM answers with `accepted: false` now reports that qtIDM refused the request, not that the native host did not answer. The host answered; the download was cancelled, the URL was not HTTP/HTTPS/FTP, or another qtIDM request was already open. A missing reply keeps the old message.
- Fixed the Chrome navigation rules: Chrome skipped rule 5001 because its `regexFilter` needed more than 2KB of compiled memory. The file types are now split over several rules of eight types each, with contiguous ids from 5001, and each sync removes the whole id range so a shorter extension list leaves no stale rule.
- Fixed the Chrome `onInstalled` handler stopping at its first line: it called `clearExtensionState()`, which did not exist. The function is now defined and drops the replay guards, give-back markers and caches of the previous run, then rebuilds the navigation rules from the stored settings. The context menu entries are created again on install and on update.
- Chrome now routes a **file navigation** to qtIDM before the browser can download it. A `declarativeNetRequest` session rule redirects a GET `main_frame`/`sub_frame` request whose URL ends in an archive, installer, disk-image or document extension to the new `handoff.html` page, which hands the URL to the native host. This covers `window.location`, a GET form submit, `target="_blank"` and a server redirect into a file — cases where no click reaches the content script. No response is ever fetched, so no `DownloadItem`, history row or partial file exists and nothing has to be cancelled. The `chrome.downloads` namespace takes no part in this path.
- A declined or failed handoff gets a short-lived, higher-priority `declarativeNetRequest` allow rule for the exact URL before the page returns it to the browser, so the redirect rule cannot catch the same navigation twice. Allow rules expire after two minutes and are pruned on the next rule sync; rules are rebuilt at worker start, on install and on every settings change, and removed when the route, interception or pause switch says so.
- Added the **Route file navigations** switch (on by default) to the Chrome popup and `interceptNavigations` to the stored settings. Excluded hosts become `excludedRequestDomains` on the rule; excluded URL patterns and the Alt bypass are applied when the intent arrives.
- Documented the navigation route, its state, settings and limits in `docs/BROWSER_INTEGRATION.md` section 11, updated the Chrome limitation table and the comparison with IDM and FDM, and added rule, filter, refusal, exclusion, switch and handoff-page regressions to `tests/browser_interception_test.cjs`.
- Downloads are now intercepted **before** the browser download manager creates an item. Firefox uses a blocking `webRequest.onHeadersReceived` listener: a `GET` `main_frame` response with `Content-Disposition: attachment` is forwarded to qtIDM and answered with `{cancel: true}`, so no `Download` object and no downloads or Places row is ever created. Chrome (Manifest V3) has no such hook, so a content script stops the click on `a[download]` and file-like links before the request is made. Both paths forward to qtIDM first and replay into the browser only when qtIDM declines.
- The old `downloads.onCreated` cancel-and-erase path is now the opt-in `captureAfterStart` fallback (off by default, labelled as a fallback in both popups). It covers the download types no extension can predict: POST attachments, script navigations, `blob:` saves, redirects into an attachment in Chrome, and the Chrome context menu. It is no longer the primary mechanism.
- Firefox gained the `webRequestBlocking` permission and an own-URL check before cancelling, so a download this extension replayed into the browser is never cancelled twice. Its settings are cached for the synchronous listener and refreshed on every settings change.
- Rebuilt Chrome and Firefox download interception around a single gate instead of an unconditional `downloads.onCreated` reaction. Chrome reports already recorded downloads through `onCreated` at launch, including `complete` and `interrupted` items, so every recorded download used to be forwarded to qtIDM again after a restart; those items are now ignored by state, start time and a per-session seen set held in `storage.session`.
- Removed the dead restart guard (`isProcessed`/`markProcessed` and the persisted `qtidm-extension-start` value were never compared with the event) and the in-memory restore marker that an idle Manifest V3 worker discarded.
- Browser downloads are now cancelled and erased instead of paused. A paused item is durable and Chrome restores it on the next launch, which produced the repeated qtIDM prompts; a cancelled item is final.
- Added a persisted own-restore marker and a synchronous per-event reservation, so a replayed download cannot be intercepted again and duplicate events produce one logical request.
- Added native-messaging protocol version 2 with an idempotency key. The host keeps a bounded ledger in `<data dir>/native-host-requests.json` and answers a repeated request with `duplicate: true` without asking qtIDM again; unknown protocol versions and malformed identifiers are rejected.
- Chrome: established the mechanism behind the reported resurrection. Chrome does not restart those downloads; `DownloadHistory::LoadHistoryDownloads` re-materialises persisted rows (including `complete` and interrupted/`USER_CANCELED` ones) through `DownloadManager::CreateDownloadItem`, which notifies `ExtensionDownloadsEventRouter` and fires `chrome.downloads.onCreated`. The gate now also rejects any item that still carries an `error` string, a second signal independent of `state`.
- Firefox: downloads are now cleaned with `cancel()` then `erase()`, without `removeFile()`, which Firefox rejects for every incomplete download and which `cancel()` already covers by dropping partial data. A cancelled entry is erased again when `downloads.search` still reports it, so the downloads panel keeps no cancelled rows. Firefox never showed the resurrection because `DownloadMap.lazyInit()` replays existing downloads before `onCreated` listeners are attached; the gate keeps that behaviour as a regression requirement.
- Added wildcard URL pattern exclusions (`excludedPatterns`) to both extensions and their popups.
- Added `docs/BROWSER_INTEGRATION.md` with the API limits, root causes, lifecycle rules, protocol and test matrix, and extended `tests/browser_interception_test.cjs` with restart, replay, duplicate, refusal and exclusion regressions for both browsers.

## 0.3.4

### Core Engine & Protocols
- Added a native multi-threaded HLS/M3U8 chunk downloader (`HlsPlaylistParser` and `HlsDownloader` in `src/core/`, integrated into `MediaDownloader`) that fetches media segments concurrently over libcurl epoll with AES-128 decryption, fMP4 `EXT-X-MAP` initialization segment support, resume state persistence, and local lossless FFmpeg remuxing (`-c copy`).
- Added DNS-over-HTTPS (DoH) support via `CURLOPT_DOH_URL` (`dohUrl` on `DownloadRequest`, with Cloudflare, Google, Quad9, and custom resolver presets in Options) wired through `CurlEpollDownloader`, `HlsDownloader`, and `MediaStreamProxy`.
- Added a 4 KiB page-aligned dynamic segment planner (`SegmentPlanner`) in `CurlEpollDownloader` with two-phase range locking (`claim` / `commit`), dynamic range splitting, and EWMA TTFB-guided preemption of stalled pending connections.

### Network Resilience, Naming & Site Adapters
- Added automatic expired-URL recovery (`src/integration/sites/`): persisted origin page (`refreshTarget`), token (`siteAdapterToken`), and adapter hint (`siteAdapterHint`) in `DownloadRequest` / SQLite (`request_json`), with `SiteAdapterRegistry` and built-in `MediaFireAdapter` (`/download_repair.php` & `downloadButton` extraction), `GoogleDriveAdapter` (virus-scan confirmation form parsing and OAuth 2.0 `refresh_token` exchange), and `GoFileAdapter` (`api.gofile.io` token re-query and `accountToken` cookie injection). Guarded `CurlEpollDownloader::writeCallback` against adopting HTML interstitial `Content-Length` headers before recovery.
- Added per-domain connection limits and throttling rules (`DomainRule` and the `domain_rules` SQLite table in `DownloadRepository`), supporting subdomain-aware `max_segments`, `max_concurrent_downloads`, `speed_limit_bps`, `custom_user_agent`, and `custom_headers_json`, enforced in `DownloadScheduler` and `CurlEpollDownloader` and loaded on startup in `MainWindow`.
- Added magic-byte format sniffing and semantic file naming (`FileNaming`), capturing the leading 64 bytes at offset 0 during download (supporting MKV, WebM, MP4, M4V, M4A, MOV, ZIP while preserving `.docx`/`.epub`/`.apk`/`.jar`, 7z, RAR, PDF, GZIP, XZ, ZSTD, BZIP2, PNG, JPEG, GIF, WebP, AVI, WAV, FLAC, OGG, MP3, FLV, SQLite, and TAR) and renaming meaningless URL filenames (`videoplayback`, `download.bin`, `download.php`, UUIDs, hashes) using the browser-forwarded page title (`_qtidmPageTitle`) plus the sniffed extension, emitting `targetPathChanged` to synchronize SQLite and the download table.
- Added browser-like TLS and HTTP/2 camouflage (`BrowserCamouflage`) in `CurlEpollDownloader`, configuring OpenSSL TLS 1.2 cipher lists (`CURLOPT_SSL_CIPHER_LIST`), TLS 1.3 suites (`CURLOPT_TLS13_CIPHERS`), and EC curves (`CURLOPT_SSL_EC_CURVES`) for Chrome and Firefox profiles alongside strict browser HTTP header ordering and internal `_qtidm*` header stripping.

### Browser Extensions & Native Stream Pulling
- Added `blob:` and `URL.createObjectURL` / `URL.revokeObjectURL` interception across both Chrome and Firefox extensions (`content_bridge.js`, `service_worker.js`, `background.js`, `popup.js`) with Blob metadata capture, in-page refresh, and fallback downloads.
- Added open, closed, and Declarative Shadow DOM traversal (`Element.prototype.attachShadow` hook, recursive media discovery, `event.composedPath()` click handling, and strict-CSP Isolated-World fallback).
- Added multi-framework component state sniffing (`window.__qtidm_component_sniffer`) for React 16–19, Vue 2/3, Preact, Svelte, Angular Ivy, and attached player SDK references with Shadow DOM host crossing, SSRF/noise blocklisting, and bounded traversal budgets; also fixed double-escaped manifest regex literals in Main-World `fetch`/`XHR` hooks.
- Added a cross-origin iframe agent and structured `postMessage` frame bridge (`match_about_blank`, `match_origin_as_fallback`, bounded `frameRegistry`, frame-scoped `blob:` refresh, iframe `Referer`/`Origin` preservation, `frameUnloaded` pruning, and popup `iframe` indicators).
- Added a ServiceWorker stream puller (`window.__qtidm_sw_puller`, `pullServiceWorkerStream` in background scripts, and `SwStreamSessionManager` in `NativeMessagingHost`) streaming same-origin ServiceWorker `ReadableStream` responses in 32 KiB chunks over Native Messaging directly into `SparseFileWriter` with atomic `.qtidm-part` promotion and strict sequence/path validation.
- Forwarded `_qtidmPageTitle` and `_qtidmRefreshTarget` from Chrome and Firefox background scripts to `MainWindow` for semantic naming and automatic expired-URL recovery.

### Tests
- Added `qtIDM_hls_parser_tests`, `qtIDM_hls_downloader_tests`, `qtIDM_sw_stream_tests`, `qtIDM_segment_planner_tests`, and `qtIDM_network_resilience_tests` (bringing the CTest suite to 30 targets) and expanded `tests/browser_interception_test.cjs` to cover blobs, Shadow DOM, framework sniffing, cross-origin iframes, and ServiceWorker stream pulling across both Chrome and Firefox.

## 0.3.3

- Added multi-architecture release packaging for `arm64` (`aarch64`) alongside `amd64` (`x86_64`) across Debian (`.deb`), AppImage (`.AppImage`), and Flatpak (`.flatpak`) bundles, matching existing Fedora RPM and Arch Linux package support.
- `packaging/build-deb.sh` now accepts `--arch amd64|arm64`, passing `-a` to `dpkg-buildpackage` for cross or native architecture builds.
- `packaging/build-appimage.sh` now accepts `--arch amd64|arm64` and `--toolchain`, validates architecture-specific continuous `linuxdeploy` and `linuxdeploy-plugin-qt` binaries, and produces `qtIDM-<version>-<arch>.AppImage`.
- `packaging/build-flatpak.sh` and `packaging/release/build-flatpak-bundle.sh` now accept `--arch`, staging architecture-specific archive dependencies and outputting `qtIDM-<version>-<arch>.flatpak`.
- Bundled the `deno` standalone JavaScript runtime into Flatpak (`/app/bin/deno`) and AppImage (`$APPDIR/usr/bin/deno`) packages to resolve `yt-dlp` YouTube player challenge solver requirements without relying on host system packages.
- Added dynamic release-time resolution in CI and Flatpak staging to bundle the newest upstream release of Deno on the fly without hardcoded version pins, computing archive SHA-256 checksums dynamically.
- Added `deno | nodejs` to Debian package `Suggests`, `deno` to Arch Linux `optdepends`, and `nodejs` to Fedora RPM `Suggests`.
- Overhauled `.github/workflows/build-release.yml` with a modular parallel job matrix (`build-test`, `package-deb-appimage-flatpak`, `package-rpm`, `package-arch`, and `publish-release`) leveraging GitHub's native `ubuntu-24.04-arm` runners for native ARM64 compilation and packaging.
- Updated `packaging/release/update-linuxdeploy-hashes.sh` to track continuous multi-arch hashes for linuxdeploy and Flatpak dependencies.
- Extended `tests/PackagingMetadataTest.cpp` to validate multi-arch script flags, Flatpak and AppImage Deno bundling, and release workflow job structure.
- Added an in-app update checker (`UpdateChecker` and `UpdateDialog`) that queries the GitHub releases API for new qtIDM releases and checks installed versions against upstream releases for external dependencies (`yt-dlp`, `Deno`, `FFmpeg`, `7-Zip`).
- Added an automatic background update check on application startup that prompts the user when new versions are available and offers one-click review and updating.
- Added a dedicated "Updates" toolbar button, "Check for Updates…" under the Help menu, and update check triggers in both the Options and About dialogs.
- Supported direct in-app dependency upgrades for `yt-dlp` and `Deno` with live streaming terminal output and status refreshing upon completion.

## 0.3.2

- `packaging/build-rpm.sh` and `packaging/build-arch.sh` now take `--arch amd64|arm64`, defaulting to the architecture of the machine they run on, and `--toolchain FILE` for cross builds. Fedora RPMs (`x86_64`/`aarch64`) and Arch `pkg.tar.zst`/`pkg.tar.xz` packages (`x86_64`/`aarch64`) can therefore be produced for arm64 as well as amd64. A target that differs from the host without a toolchain file is refused instead of being built with the host compilers and mislabelled.
- `packaging/rpm/qtidm.spec` replaces `BuildArch`/`ExclusiveArch: x86_64` with `ExclusiveArch: x86_64 aarch64` and passes `qtidm_toolchain` to CMake only when `build-rpm.sh --toolchain` defines it; `packaging/arch/PKGBUILD` lists both architectures, forwards `QTIDM_CMAKE_TOOLCHAIN_FILE` to CMake, and takes its architecture from the `CARCH` the script sets.
- Added `packaging_normalize_arch` and `packaging_host_arch` to `packaging/common.sh` so both scripts accept the `amd64`/`x86_64` and `arm64`/`aarch64` spellings and reject anything else rather than guessing, and added `distroPackagingSupportsBothArchitectures` to the packaging tests.

## 0.3.1

- Added a widgets-free automation surface (`src/integration/AutomationApi.{h,cpp}`) that drives the real engine, scheduler and repository: `listJson()`, `pauseJson()`, `startJson()`, `removeJson()`, `deleteJson()`, `startQueueJson()`, `stopQueueJson()`, and `handleVerb()` dispatch. Every answer is a JSON object with `done` and `skipped` entries carrying a reason (`unknown id`, `not active`, `not resumable`, `already complete`, `already queued`, `media control failed`).
- Exposed the automation verbs on the existing session D-Bus service as `ListDownloads`, `PauseDownloads`, `StartDownloads`, `RemoveDownloads`, `DeleteDownloads`, `StartQueue`, `StopQueue`, routed through a `SingleInstance::AutomationHandler` so the D-Bus class keeps no engine or storage dependency. `src/app/AutomationNames.h` is now the single source of the service, object, interface and discovery-file names.
- Added the `qtidm-cli` executable: `list`/`status`, `pause`, `start`, `remove`, `delete`, `start-queue`, `stop-queue`, plus `--json` (exact JSON answer) and `--data` (another qtIDM data directory). It links only the new `qtidm_automation` static library, so it builds and runs without Qt Widgets, a display or a tray. Exit status is `0` on success, `1` on failure (including an error answer) and `2` on a usage error.
- Added `src/app/AutomationIpc.{h,cpp}`, which publishes `ipc.json` in the data directory at startup with a per-start token, process id, version and channel names, owner-readable only, and removes it on exit.
- Split the build into `qtidm_automation` (engine, storage, scheduler, automation) and `QTIDM_UI_SOURCES`, so the application, the CLI and the automation tests all exercise the same code; `install()` now ships `qtidm-cli` beside `qtIDM` and `qtIDM-native-host`.
- Media jobs are now controllable through the automation channel: `MainWindow::controlMediaDownload` answers pause, start and cancel for HLS/DASH and social-media downloads, and the tri-state handler reports `std::nullopt` for ordinary transfers so they stay with the engine instead of being silently skipped.
- `AutomationApi::listJson()` always reports the `Main` queue, even before Options has touched it or anything has been queued, so scripts can address it on a fresh install.
- Fixed interrupted transfers being stranded after a crash or quit: `MainWindow::resumeInterruptedDownloads()` re-queues records still marked queued, connecting or downloading, using the extracted `MainWindow::resumeRecord` path, and `main.cpp` calls it once at startup so queue limits and metered-network rules still apply. Paused, failed and completed entries are untouched.
- Added portable mode: `Paths::setDataDirectory()`, `Paths::dataDirOverride()` and `Paths::instanceSuffix()` redirect the database, logs, queue file, discovery file and a `config/` directory, driven by `--data DIR` or `QTIDM_DATA_DIR`. A portable copy takes its own session bus name (`io.qtidm.Qtidm.<8 hex>`, derived from a stable SHA-1 prefix rather than the per-process `qHash`) so it can run beside an installed instance, and `qtidm-cli` reads that name from `ipc.json` while accepting only the canonical name or that name with the project's suffix.
- Fixed `Paths` deriving its directories from the application name, which made `qtidm-cli` and the native messaging host resolve a different data directory than the application; both now use the generic locations plus a fixed project name.
- Added `packaging/build-rpm.sh` and `packaging/rpm/qtidm.spec` for Fedora and RHEL-family systems, with `BuildArch: x86_64`, an explicit `%files` list covering all three binaries, desktop entry, icons, metainfo, MIME data, browser integration and native-messaging manifests, and a `Version:` rewritten from `CMakeLists.txt` during the build.
- Added `packaging/build-arch.sh` and `packaging/arch/PKGBUILD` for Arch Linux, building through CMake so every installed target is packaged, with `--pkg-ext zst|xz` to choose `.pkg.tar.zst` or `.pkg.tar.xz`, `/etc` manifests declared as `backup` files, and a refusal to run `makepkg` as root.
- Added `stage_source_tree` to `packaging/common.sh`, shared by the RPM and Arch scripts, which copies tracked and untracked files without build output or packaging artifacts.
- Fixed the Debian package dropping `qtidm-cli`: `packaging/debian/install` is an explicit list and did not mention it.
- Made the AppImage launch the bundled CLI when it is invoked under that name (`ln -s qtIDM-<version>-x86_64.AppImage qtidm-cli`), reading the invocation name from the AppImage runtime's `ARGV0`.
- Extended the release workflow smoke tests to require `qtidm-cli` in the Debian package, the AppImage and the Flatpak bundle.
- Added the `qtIDM_automation_tests` suite covering the list answer, per-id `done`/`skipped` results for pause, start, remove and delete, media routing including the engine fallback, the duplicate-queue guard, `Start now` overriding a future schedule, queue verbs and unknown verbs, and the `ipc.json` contents, token rotation, permissions and published service name.
- Added the `qtIDM_paths_tests` suite covering the standard locations, the data-directory override redirecting every path, the stability of the instance suffix across calls, its uniqueness between directories and restoring the defaults.
- Extended `qtIDM_main_window_tests` with `resumeInterruptedDownloadsRequeuesActiveTransfers` and `mediaControlOnlyClaimsMediaDownloads`, and `qtIDM_packaging_metadata_tests` with the Debian binary list, the AppImage launcher and version tracking for the RPM spec and PKGBUILD.
- Documented the command line, the D-Bus interface, the discovery file and portable mode in `README.md`, added the Automation and portable-mode rows to `docs/CAPABILITIES.md`, and recorded the new suites in `docs/TEST_PLAN.md`.

## 0.3.0

- Overhauled the main download table in `MainWindow` to display `File Name` (with MIME-type file icons via `QMimeDatabase`), `Size`, `Status`, `Progress`, `Download Speed`, `Date Added`, `ETA`, and `Save To`, removing the redundant `Source URL` and inline `Segments` columns while keeping source URLs searchable, copyable, and exportable via `Qt::UserRole` and retaining segment inspection in the bottom `Segments` tab.
- Added `SortableTableItem` so `Size`, `Progress`, `Download Speed`, `Date Added`, and `ETA` sort by their underlying numeric values or timestamps rather than formatted text.
- Added viewport-responsive column sizing (`adjustDownloadColumnsForViewport`) to proportionally expand and shrink `File Name` and `Save To` when the window resizes while preserving interactive column resizing.
- Added `ElidedTooltipDelegate` with single-line right-elided cells across the download table, category tree, and details/segment views so full values appear in tooltips only when text is elided, paired with explicit `QToolTip` styling for dark and light themes in `ThemeManager::styleSheet`.
- Synchronized status and metric updates across the download table and `General` details pane (`lastStatuses_`, `applyRowStatusUi`), keeping `Connecting`, `Downloading`, retry, and terminal states consistent, preserving row selection on updates, and restoring the configured `record.request.segments` count when resuming downloads.
- Connected single and double clicks on the system tray icon (`QSystemTrayIcon::activated`) to restore hidden or minimized windows while preserving maximized state, set the `"qtIDM"` tray tooltip, and added `StartupWMClass=qtIDM` to `assets/io.qtidm.Qtidm.desktop`.
- Offloaded DNS validation, IP pinning, and `probeSize` metadata probing in `CurlEpollDownloader` to a pool of 4 background worker threads (`runProbeWorker`), keeping the epoll transfer loop responsive and supporting immediate probe cancellation (`abortCallback` and `deferredControls_`) on cancel, pause, or shutdown.
- Updated `CurlEpollDownloader` segment and retry scheduling (`refillQueuedSegments`, `addDueRetries`, `batchOrder_`) to fairly balance connections across concurrent batches by fewest active connections while enforcing both per-download and per-host connection limits, including dynamic segment splitting (`splitActiveSegment`).
- Improved libcurl + epoll event handling in `CurlEpollDownloader` by disabling `CURLOPT_PIPEWAIT` for multi-segment transfers so parallel TCP connections are opened instead of serializing behind HTTP/2, capping `CURLMOPT_MAX_CONCURRENT_STREAMS` at 2, tracking `curlTimeoutDeadlineMs_` accurately in `timerCallback`, handling `EINTR` and `EPOLLHUP`, removing edge-triggered `EPOLLET`, and separating periodic 250 ms `emitBatchProgress` updates.
- Unified error cleanup in `CurlEpollDownloader::failBatch` to cancel sibling transfers and pending retries, persist segment checkpoints, and emit a single terminal `Failed` status; added `reportedStatus` tracking across `Connecting` and `Downloading` transitions, HTTP/1.1 fallback on `CURLE_OPERATION_TIMEDOUT` retries, and a guard preventing 4xx/5xx errors from being misreported as byte-range failures.
- Improved context-menu batch link collection (`sendBatchToHost` and `qtidm-selected-links`) in `browser/chrome/service_worker.js` and `browser/firefox/background.js` to walk non-collapsed selection ranges, support SVG `href.baseVal` and enclosing anchor elements, validate `http`/`https`/`ftp` schemes, deduplicate up to 100 links, forward frame `Referer` URLs, guard negative `frameId` values, and report a clear error when no downloadable links are found.
- Refreshed `README.md` with a centered logo and summary, build/release/technology/license badges, navigation links, clean-room standards note, and an application and browser-extension screenshot gallery under `assets/screenshots/`.
- Added the `qtIDM_main_window_tests` suite (`tests/MainWindowTest.cpp`, running headless with `QT_QPA_PLATFORM=offscreen`) covering status synchronization, tray window restoration, column layout, dynamic resizing, and elided-cell tooltips.
- Expanded `DownloaderIntegrationTest` (`concurrentBatchSharesHostLimitAndReportsHeaderTimeoutAccurately` and `/stall-headers.bin` fixture) and `tests/browser_interception_test.cjs` to cover retry status sequences, shared per-host limits, header timeouts, frame-aware selected-link batching, and empty-selection rejection.

## 0.2.9

- Added URL path normalization in `SocialMediaExtractor::normalizeUrl` for international Bilibili URLs, automatically stripping the `/en` path prefix (`/en/video/` -> `/video/`) so `yt-dlp` matches its dedicated Bilibili extractor rather than falling back to the generic extractor (`ext: html`) which returned no downloadable video or audio streams.
- Updated browser extension popup logic (`browser/chrome/popup.js` and `browser/firefox/popup.js`) with `normalizeMediaUrl` to sanitize international Bilibili URLs before sending extraction requests to qtIDM.
- Added comprehensive unit test coverage in `SocialMediaExtractorTest` verifying `normalizeUrl` transforms `/en/video/...` paths while preserving standard Bilibili URLs and unrelated domains.

## 0.2.8

- Replaced hardcoded fallback extensions in `resolveDownloadFilename` and browser extension background scripts with a comprehensive MIME-to-extension dictionary (`extensionFromMime`), supporting audio, video, subtitle, document, and archive formats (Opus, WebM, FLAC, AAC, M4A, MP4, MP3, MKV, MOV, VTT, SRT).
- Implemented container validation and mismatch correction in filename resolution across single and batch download dialogs, correcting mismatched title extensions (such as page titles ending in `.mp4` for Opus or WebM streams) according to authoritative `Content-Type` headers (`_qtidmMimeType`) or URL paths to prevent file extension mismatch and unplayable files.
- Enhanced browser extension media capture resolution (`mediaExtension` and `mediaSuggestedFilename`) so direct audio and video streams lacking URL path extensions dynamically adopt their proper container extension from their response `Content-Type`.
- Forwarded intercepted `Content-Type` from browser extensions to qtIDM as `_qtidmMimeType` to ensure consistent format detection between the browser and desktop application.
- Fixed a layout issue in the browser extension popup where the `#notice` status footer floated upward into the middle of the popup when only one or few media items were captured; converted the popup container to a flex column layout with `margin-top: auto; flex-shrink: 0;` so the footer is permanently anchored to the bottom of the popup.
- Made the extension popup active panels internally scrollable (`overflow-y: auto`) within bounded height (`min-height: 420px; max-height: 600px;`), keeping the header, navigation tabs, and status footer pinned in place while long capture lists or settings scroll smoothly.
- Added visual styling enhancements to the extension popup, including distinctive accent borders and type indicators for adaptive streams (`.item.stream`), full-height empty state placeholders, and descriptive stream title formatting based on tab titles.
- Enhanced `yt-dlp` discovery in `SocialMediaExtractor` to query and compare versions across all available installation sources (user pip in `~/.local/bin`, pyenv in `~/.pyenv/shims`, Python 3 modules via `python3 -m yt_dlp`, `/usr/local/bin`, and system distribution packages in `/usr/bin`), dynamically prioritizing and running whichever source has the newest release.
- Updated documentation and CI configurations to install and recommend `yt-dlp` via pip / `pipx` for up-to-date extractor definitions rather than outdated distribution packages.
- Resolved a pipe buffering race condition in `DownloaderIntegrationTest` ALPN test cases where the local HTTP/2 mock server's CA certificate path was read before being fully flushed to stdout.
- Fixed AppImage packaging failure with continuous `appimagetool` by explicitly staging the application icon (`io.qtidm.Qtidm.png`), creating `.DirIcon`, and passing `--desktop-file` and `--icon-file` in `packaging/build-appimage.sh`.
- Bundled `7zz`/`7z` and `secret-tool` in AppImage packaging when present on the host to ensure self-contained archive extraction and credential retrieval.
- Updated Debian packaging recommendations to `pipx | yt-dlp` to ensure users install up-to-date PyPI extractor packages rather than stale distribution packages.
- Upgraded Flatpak packaging dependencies to the newest upstream releases (`yt-dlp` 2026.10.26, 7-Zip 26.05 from GitHub mirror `ip7z/7zip`, and `libsecret` 0.21.8).
- Expanded automated CI dependency updater (`packaging/release/update-linuxdeploy-hashes.sh`) to automatically monitor, verify, and bump Flatpak dependencies alongside continuous `linuxdeploy` AppImage hashes.
- Added comprehensive unit test coverage in `DownloadTypesTest` and `browser_interception_test.cjs` covering dynamic MIME mappings, extension overrides, and container correction.

## 0.2.7

- Enhanced `CurlEpollDownloader` DNS inspection and address pinning (`isPrivateOrLoopbackHost`) to discover, validate, and preserve all resolved public IPv4 and IPv6 addresses for multi-homed hosts and anycast CDN networks (such as GitHub release assets hosted on Fastly CDN), eliminating single-point-of-failure hangs when individual CDN edge nodes time out or drop packets.
- Standardized all pinned IP addresses according to libcurl `CURLOPT_RESOLVE` syntax (including square-bracketed notation `[...]` for IPv6 addresses), enabling libcurl's built-in multi-IP connection failover across all validated CDN addresses during the initial request probe and segment transfers.
- Added automatic address rotation in `CurlEpollDownloader::retryTransfer`, cycling the pinned IP list so subsequent retry attempts immediately target the next healthy CDN edge node without waiting through redundant connection timeouts on unresponsive nodes.
- Added test coverage in `DownloaderIntegrationTest` verifying multi-IP discovery and validation for multi-homed domains while strictly preserving private, loopback, and cloud metadata SSRF boundaries.
- Resolved an E2E test assertion defect in `tests/browser_extension_e2e.py` where repeated fixture download triggers in Firefox resulted in queued prepare requests, verifying persistent port reuse across all pre-download messages rather than assuming an exact two-message sequence.

## 0.2.6

- Added automated fallback handling in `CurlEpollDownloader` for server-side byte-range compression corruption (such as Cloudflare returning compressed lengths in `Content-Range` while streaming uncompressed payloads, causing `response exceeds its declared Content-Range`). The engine automatically cancels split transfers, truncates staging, reconfigures the transfer to a single connection without dynamic range splitting, and seamlessly restarts as an unsegmented full-file `GET` request.
- Implemented an ephemeral loopback HTTP/2 stream proxy (`MediaStreamProxy`) that negotiates TLS ALPN (`h2`) with libcurl and forwards browser headers (`Referer`, `Origin`, `User-Agent`, `Cookie`), enabling native downloads of HLS/DASH streams hosted on HTTP/2-only CDNs and Cloudflare-protected endpoints (such as `vault-14.owocdn.top` / `uwu.m3u8`) that reject FFmpeg's HTTP/1.1 client with 403 Forbidden.
- Added virtual playlist rewriting in `MediaStreamProxy` to normalize disguised media extensions (e.g. `.jpg` segment files) to virtual `.ts` paths, preventing FFmpeg from misdetecting MPEG-TS streams as image formats.
- Added combined video and audio stream extraction and remuxing in `SocialMediaExtractor` and `MediaDownloader` for DASH and adaptive streaming platforms (Bilibili, YouTube) that serve video and audio as separate tracks. Each video format is automatically paired with the highest-bitrate compatible audio track (matching MP4 with AAC/M4A, WebM with Opus), presented at the top of the format dialog sorted by resolution, and downloaded simultaneously into a unified container (`.mp4`, `.webm`) using FFmpeg with lossless copy (`-c copy`).
- Enhanced `SocialMediaExtractor` executable discovery to check user-local installation directories (`~/.local/bin/yt-dlp` and `~/.pyenv/shims/yt-dlp`) in addition to system `PATH` so qtIDM reliably locates the latest updated `yt-dlp` release even when launched from desktop menus.
- Added smart URL routing and popup awareness for YouTube and Bilibili, providing direct "Download with qtIDM (yt-dlp)" prompts in the browser extension popup and automatically offering Social Media stream extraction when adding media URLs via the standard "Add URL" dialog or context menu.

## 0.2.5

- Fixed an issue where adaptive stream (`.m3u8`, `.mpd`) suggested filenames were truncated at periods/full-stops (`.`) in titles (such as `Steel Ball Run: JoJo's Bizarre Adventure Ep. 7` becoming `Ep.mkv`) by replacing `QFileInfo::completeBaseName()` with extension-targeted stripping (`MediaDownloader::suggestedFilename`), fully preserving periods in title numbers, abbreviations, and names across single and batch download dialogs.
- Improved media title filename sanitization across browser extensions and native application dialogs, converting unsupported filesystem characters (`/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|`) to safe readable equivalents (` - `, `'`, `_`) while preserving full Unicode titles and preventing truncation at path or title separators.
- Corrected file collision deduplication in the downloader reactor, download scheduler, and batch dialogs to extract suffixes using the final dot rather than the first period, preventing title corruption for files containing periods.
- Unblocked YouTube and Bilibili in site-specific social media extraction, removing the hardcoded prohibition in the Social Media dialog and adding `youtube.com`, `youtu.be`, `bilibili.com`, `b23.tv`, and `bili2233.cn` to supported extraction hosts.
- Fixed a CSS specificity defect in the browser extension popup where `.empty { display: flex; }` overrode the HTML `hidden` attribute, causing the "No downloadable media yet" empty placeholder box to render simultaneously underneath captured media cards.
- Added `"all_frames": true` to Chrome and Firefox content script definitions so streaming media is detected inside embedded player iframes (e.g. Kwik, RapidCloud, MegaCloud).
- Added direct DOM media element observers (`play`, `playing`, `loadedmetadata`, `canplay` and a `MutationObserver` on `<video>`, `<audio>`, and `<source>` tags) in the content bridge to reliably capture media streams even when site Content Security Policy (CSP) blocks inline script injection.
- Added decoupled request and Service Worker tab resolution (`resolveTabId`) in the extension service worker and background script, correlating non-tab media buffering requests (`tabId: -1`) to active tabs matching the request's initiator origin.
- Extended direct media detection (`isDirectMediaResponse`) to recognize video and audio content returned from `fetch()` and `XMLHttpRequest` requests while ignoring transport stream segments (`.ts`, `.m4s`, `.key`, `.vtt`).
- Added real-time captures list refresh in the extension popup using storage change listeners and runtime broadcast events (`mediaCaptured`), updating the panel dynamically as playback begins without requiring the user to close and reopen the panel.
- Filtered out internal metadata headers starting with `_` (such as `_qtidmMediaType`) from being forwarded in outbound HTTP requests by FFmpeg (`MediaDownloader`) and `CurlEpollDownloader`, preventing CDN and Cloudflare WAF 403 Forbidden errors.

## 0.2.4

- Hardened DNS rebinding and TOCTOU protection by pinning validated public IP addresses via `CURLOPT_RESOLVE`, rejecting untrusted JSON `pinnedIp` injection, and enforcing fail-closed handling for private, loopback, or unresolvable domains.
- Verified single-connection HTTP/2 multiplexing across concurrent streams over TLS ALPN (`h2`), adding trusted local CA certificate configuration alongside optional self-signed test overrides.
- Implemented strict RFC 6265 cookie scoping, enforcing host-only versus domain cookie separation, hierarchical path filtering, plaintext HTTP secure cookie suppression, and expired cookie rejection.
- Updated continuous release CI workflows with refreshed `linuxdeploy` continuous SHA-256 checksums, and raised the Firefox extension `strict_min_version` to 142.0 for AMO compliance with `data_collection_permissions`.
- Hardened engine durability by switching SQLite to WAL mode with `synchronous=FULL`, enforcing durable checkpoint flushes before persisting segment layout changes, and verifying byte-exact recovery from out-of-process `SIGKILL` termination.

## 0.2.3

- Improved protected HLS/DASH downloads by restoring a missing browser `Origin` header and giving FFmpeg additional time and data to detect sparse codec metadata.
- Replaced raw FFmpeg failures for expired or denied media sessions and image/preview manifests with concise recovery guidance.
- Updated the release workflow to Node.js 24-compatible major versions of the checkout, Node setup, artifact upload, and GitHub release actions.
- Fixed unknown-length downloads growing beyond their real size after a connection drop by resuming with validated open-ended HTTP Range requests instead of appending a restarted response.
- Improved remote-size detection by falling back from HEAD to a one-byte Range probe, reading totals from `Content-Range`, and adopting metadata from the actual download response.
- Hardened resumed downloads with exact segment and final-file size validation, per-range write bounds, preserved unknown-length partial files, and persisted ETag/Last-Modified source checks.
- Added regression coverage for missing or rejected HEAD metadata, unknown-length automatic and manual resume, ignored Range requests, changed remote entities, and committed-byte session accounting.

## 0.2.2

- Changed new download queues to allow unlimited concurrent downloads by default, while retaining optional per-queue limits from 1 to 64 and preserving existing saved limits.
- Redesigned the alternate speed-limit control with larger, centered speedometer icons and distinct needle directions for inactive and active states.
- Reworked the About dialog into a balanced two-column layout with the branding icon on the left and application details on the right.

## 0.2.1

- Replaced runtime SVG toolbar and application icons with embedded PNG assets so icons render consistently even when a Linux Qt package omits the SVG image plugin.
- Regenerated the application, desktop, tray, README, About dialog, and browser-extension logo variants in the dark wine brand palette, removing the retired royal-blue identity from shipped assets.
- Bumped the Chrome and Firefox extensions to version 0.4.0 so browsers install the redesigned popup, stylesheet, and icon assets as an update instead of continuing to use cached 0.3.2 files.
- Strengthened browser-package tests to inspect generated ZIP and XPI contents for the current dark stylesheet, popup logo, toolbar icons, and brand colors.
- Added resource tests that require PNG application and action icons and prevent accidental fallback to runtime SVG resources.

## 0.2.0

- Added a permanent session dashboard to the bottom status bar with combined download speed, data downloaded during the current session, and an alternate per-download speed-limit control.
- Added persistent alternate-limit presets and custom limits that apply immediately to active downloads and automatically to new or resumed transfers.
- Fixed segmented downloads multiplying their configured speed limit by the number of active connections; limits now cap the aggregate rate of each download.
- Replaced volatile instantaneous speed and ETA values with a smoothed recent download rate, stable ETA calculation, resume-safe sampling, and explicit stalled or unavailable states.
- Added exact session-byte accounting across regular and media progress updates without recounting pre-existing partial data after resume.
- Replaced host-dependent theme icons with a complete embedded SVG action-icon set, preventing missing toolbar icons on minimal distributions and keeping Debian, Flatpak, and AppImage builds visually consistent.
- Added distinct semantic colors for action icons while reserving the application brand color exclusively for qtIDM identity assets.
- Added dynamic pointing-hand and forbidden cursors for enabled and disabled toolbar icon buttons.
- Restored the simplified download-arrow logo, changed the brand from royal blue to a dark wine palette, and propagated it to the application window, dialogs, About dialog, system tray, README, desktop metadata, and browser extensions.
- Added reproducible 16–512 px application icons and browser-toolbar variants generated from the canonical SVG.
- Added a permanently dark Chrome and Firefox extension theme using qtIDM's wine branding and warm copper accents.
- Changed the application ID to `io.qtidm.Qtidm` across Flatpak, AppStream, desktop files, icons, D-Bus, runtime association, packaging, and CI.
- Expanded packaging and integration tests to cover application identity, static icon completeness, extension branding, generated icon sizes, native-host metadata, and aggregate segmented-transfer throttling.

## 0.1.8

- Fixed Flatpak builds with stricter Qt headers by including the complete JSON array type used by single-instance browser handoffs.
- Fixed Firefox browser-download forwarding so suggested filenames from the browser are preserved without synthetic collision suffixes.
- Fixed browser-originated signed and encoded URLs being decoded too early, which could make libcurl reject valid URLs as malformed.
- Added a persistent bottom properties pane inspired by qBittorrent, with General, Request, and Segments tabs for inspecting selected downloads without opening a blocking edit dialog.
- Updated toolbar, menu, and context-menu actions so start, pause, stop, delete, and edit are enabled only when the current download selection supports them.
- Tightened the main splitter layout so the category pane, download list, and details pane no longer leave a large empty gap between panes.
- Expanded the About dialog with the application version, UTC build time, Qt runtime version, and project GitHub URL.

## 0.1.6

- Fixed structured browser downloads and captured HLS/DASH requests being decoded as empty D-Bus maps, which caused valid URLs to be rejected with a batch-download warning.
- Prevented failed browser handoffs from repeatedly intercepting their own restored downloads, and made browser-originated dialogs non-reentrant so malformed or repeated requests cannot create an uncontrollable modal popup storm.

## 0.1.5

- Reworked browser native messaging into a persistent, request-correlated session with explicit desktop acceptance before a browser download is removed; failed handoffs restore or resume the browser download.
- Added browser forwarding for POST downloads, including form data and raw/binary request bodies up to 4 MiB.
- Added one shared application-side options dialog for browser batches while preserving each URL's cookies, headers, filename, media hint, and POST context.
- Added context-menu collection for page links/images and selected links, bounded to 100 URLs per batch.
- Added browser interception policies for included/excluded extensions, minimum size, pause, current-site exclusion, and configurable Alt-key bypass.
- Added explicit `qtidm:` link handling and bounded per-tab capture of HLS, DASH, direct media, and subtitle requests.
- Strengthened real Chrome and Firefox E2E tests to require a persistent native-messaging prepare/download session on the same host process; CI now fails if either E2E test is missing.
- Updated CI browser tooling to resolve the current active Node.js LTS automatically.
- Browser downloads now use the resolved `Content-Disposition` filename, discard browser-generated collision suffixes such as `(1)` or `(2)`, and remove the browser's temporary file before qtIDM opens its download-options dialog; qtIDM adds numbered suffixes only for real destination or active `.part` conflicts.
- Chrome release packaging now publishes both a stable-ID unpacked ZIP for branded Chrome and a developer-signed CRX for compatible Chromium variants and managed Linux installation, avoiding `CRX_REQUIRED_PROOF_MISSING` as the only GitHub installation path.
- New single-URL downloads default to category folders in `~/Downloads` (such as Videos, Music, Images, Programs, Documents, Compressed, and Others), creating the selected destination folder when the download is confirmed.
- Closing the main window now keeps qtIDM running in the system tray; active downloads prompt to keep running, quit, or cancel the close.

## 0.1.4

- Added collision-free browser-extension version generation for signed CI runs and reruns.
- Added tagged-release version synchronization when a higher GitHub tag is ahead of `CMakeLists.txt`.
- Fixed Linux native-messaging manifest installation so Chrome, Chromium, and Firefox can find the qtIDM host.
- Browser interception now removes successfully redirected items from browser download history and resumes the browser download if qtIDM is unavailable.
- Captured HLS/DASH requests now retain their browser request context in session storage and route extensionless manifests through FFmpeg.
- Browser redirects now retain resolved filenames, while adaptive-media requests serialize header capture and pass browser User-Agent and Referer through FFmpeg's dedicated HTTP options.
- Removed empty theme-watcher and invalid fully-decoded URL warnings, and stopped duplicate empty failure reports after HTTP errors.

## 0.1.1

- Added generic MD5, SHA-1, SHA-256, and SHA-512 verification.
- Persisted complete request options so resumed downloads retain headers, credentials, proxy, checksum, timeout, retry, and automation settings.
- Added configurable concurrency, retry, timeout, redirects, proxy, User-Agent, and HTTP/FTP session data-quota defaults.
- Added search, status filters, sorting, automatic categories, size/speed/ETA display, multi-row actions, file actions, desktop notifications, and richer property editing.
- Added text-link import/export, multi-link clipboard capture, recursive grabber depth, post-download move/list cleanup, and completion-command placeholders.
- Added browser-capture host and file-extension exclusions.
- Added JavaScript-rendered same-origin site grabbing with rendered-DOM saving, dynamic resource discovery, and static fallback.
- Added real Chrome and Firefox extension end-to-end tests for browser download interception and native-messaging context forwarding.
- Added automated development and release browser-extension packaging, including stable Chrome CRX signing, unlisted Firefox XPI signing, application-package bundling, and Debian Chrome registration.
- Added a platform-aware capability and project-scope matrix.
- Added guarded automatic archive extraction with traversal and symbolic-link checks.
- Added Secret Service credential-vault integration without persisting vault-backed passwords in request JSON.
- Added NetworkManager metered-network policies to allow, hold, or pause and resume downloads.
- Added maintained social-site extraction through yt-dlp, excluding YouTube.
- Added explicit DRM-manifest detection and safe refusal; DRM bypass remains intentionally unsupported.
- Hardened Debian, AppImage, and Flatpak release packaging with clean source
  staging, deterministic artifacts, verified packaging tools, complete AppStream
  metadata, a supported Flatpak runtime, scoped sandbox permissions, and bundled
  Flatpak helper tools.

## 0.1.0

- Initial Linux-native Qt6 Widgets application.
- Added libcurl multi + Linux epoll download engine.
- Added segmented downloads, sparse mmap writes, SQLite persistence, scheduler, site grabber, ZIP/ZIP64 preview, import/export, native messaging browser integration, and Linux packaging.
