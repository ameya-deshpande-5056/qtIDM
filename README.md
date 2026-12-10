<p align="center">
  <img src="assets/io.qtidm.Qtidm.svg" width="120" height="120" alt="qtIDM logo">
</p>

<h1 align="center">qtIDM</h1>

<p align="center">
  <strong>Fast, native, and feature-complete Internet Download Manager for Linux.</strong><br>
  Built with modern C++20, Qt6 Widgets, and libcurl epoll.
</p>

<p align="center">
  <a href="https://github.com/ameya-deshpande-5056/qtIDM/actions"><img src="https://img.shields.io/github/actions/workflow/status/ameya-deshpande-5056/qtIDM/build-release.yml?branch=main&style=flat-square&logo=github&label=build" alt="Build Status"></a>
  <a href="https://github.com/ameya-deshpande-5056/qtIDM/releases"><img src="https://img.shields.io/github/v/release/ameya-deshpande-5056/qtIDM?include_prereleases&style=flat-square&color=8A1C3C" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/C%2B%2B-20-00599C?style=flat-square&logo=c%2B%2B&logoColor=white" alt="C++20">
  <img src="https://img.shields.io/badge/Qt-6.x-41CD52?style=flat-square&logo=qt&logoColor=white" alt="Qt6">
  <img src="https://img.shields.io/badge/Platform-Linux-FCC624?style=flat-square&logo=linux&logoColor=black" alt="Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#screenshots">Screenshots</a> •
  <a href="#browser-companion-extension-chrome--firefox">Browser Extensions</a> •
  <a href="#command-line-and-automation">Automation</a> •
  <a href="#build">Build</a> •
  <a href="#packaging">Packaging</a>
</p>

<p align="center">
  <img src="assets/screenshots/qtidm_main_window.png" alt="qtIDM Main Window" width="100%">
</p>

> [!NOTE]
> qtIDM is an original, clean-room implementation developed independently from open web standards (RFC 7230, RFC 7233, RFC 6265, RFC 7540) and standard browser Native Messaging specifications. It accepts only original contributions or material distributed under compatible open-source licenses.

## Screenshots

### Application & Dialogs

| Download Options & Segment Allocation | Application Preferences & Engine Settings |
| :---: | :---: |
| <img src="assets/screenshots/qtidm_download_options.png" alt="Download Options Dialog" width="100%"> | <img src="assets/screenshots/qtidm_options.png" alt="Application Options Dialog" width="100%"> |

### Browser Companion Extension (Chrome & Firefox)

| Media Stream Captures | Interception & Policies | Batch / Manual URL Submission |
| :---: | :---: | :---: |
| <img src="assets/screenshots/qtidm_browser_extension_captures.png" alt="Extension - Media Captures" width="100%"> | <img src="assets/screenshots/qtidm_browser_extension_settings.png" alt="Extension - Settings & Policies" width="100%"> | <img src="assets/screenshots/qtidm_browser_extension_addUrl.png" alt="Extension - Add URLs" width="100%"> |

## Features

### Download Engine

- Segmented HTTP, HTTPS, and FTP downloads through the libcurl multi-interface and Linux `epoll`, with asynchronous background DNS and metadata probing so new transfers never stall active downloads.
- Up to 32 simultaneous connections per download with fair multi-download connection balancing and configurable per-host connection limits.
- 4 KiB page-aligned dynamic segment planner (`SegmentPlanner`) with two-phase range locking (`claim` / `commit`), dynamic range splitting, and EWMA TTFB-guided preemption of stalled pending connections.
- DNS-over-HTTPS (DoH) support via `CURLOPT_DOH_URL` with Cloudflare, Google, Quad9, and custom resolver options across direct downloads, native HLS transfers, and the HTTP/2 stream proxy.
- Browser-like TLS and HTTP/2 camouflage (`BrowserCamouflage`) matching Chrome and Firefox OpenSSL TLS 1.2/1.3 cipher lists, elliptic curves, and strict browser HTTP header ordering.
- Automatic expired-URL recovery via built-in site adapters (`MediaFireAdapter`, `GoogleDriveAdapter`, and `GoFileAdapter`) using persisted origin pages (`refreshTarget`), virus-scan confirmation forms, OAuth 2.0 refresh tokens, and API token re-queries.
- Per-domain connection limits and throttling rules stored in SQLite (`domain_rules`), supporting subdomain-aware `max_segments`, `max_concurrent_downloads`, speed limits, custom `User-Agent`, and custom headers enforced by both `DownloadScheduler` and `CurlEpollDownloader`.
- Magic-byte format sniffing and semantic file naming (`FileNaming`), inspecting the first 64 bytes (`.mkv`, `.webm`, `.mp4`, `.m4v`, `.zip`, `.7z`, `.rar`, `.pdf`, and more) and combining browser-forwarded page titles with sniffed extensions when URL filenames are generic or opaque (e.g. `videoplayback`, `download.bin`, UUIDs, or hashes).
- Sparse `.part` files using `mmap` windows with a `pwrite` fallback.
- Atomic promotion from `.part` to the final destination after successful completion.
- Pause, cancel, and range-based resume with remote-size validation.
- Automated fallback to clean single-stream `GET` requests when servers return corrupted byte-range responses (e.g. Cloudflare Content-Range compression mismatches).
- Exponential retries for temporary transfer failures.
- Per-download speed limits, proxy configuration, HTTP headers, and username/password authentication.
- Shared HTTP/HTTPS/FTP session data quota with live usage and reset controls.
- Rename, overwrite, or skip behavior for existing destinations.
- Optional executable and arguments launched after a successful download without invoking a shell.
- Optional post-download move and automatic successful-entry cleanup.
- Safe automatic extraction of ZIP, 7z, RAR, and tar-family archives through 7-Zip, with path-traversal, symbolic-link, and hard-link rejection plus private staging before publication.
- Secret Service credential storage through `secret-tool`; vault-backed passwords are not serialized into download request JSON.
- MD5, SHA-1, SHA-256, and SHA-512 verification.

### Streaming Media

- Native multi-threaded HLS/M3U8 chunk downloader (`HlsPlaylistParser` + `HlsDownloader`) fetching media segments concurrently over libcurl epoll with AES-128 decryption, fMP4 `EXT-X-MAP` initialization segment handling, resume persistence, and local lossless FFmpeg remuxing (`-c copy`).
- Non-DRM MPEG-DASH and fallback HLS downloading through FFmpeg.
- Dedicated loopback HTTP/2 stream proxy (`MediaStreamProxy`) negotiating ALPN `h2` with browser header forwarding, unblocking HLS/DASH streams on HTTP/2-only CDNs and Cloudflare endpoints that reject FFmpeg's HTTP/1.1 client.
- Virtual playlist rewriting in `MediaStreamProxy` normalizing disguised media extensions (e.g. `.jpg` segment files) to virtual `.ts` paths.
- Explicit Widevine, PlayReady, FairPlay, and SAMPLE-AES detection with a clear refusal instead of attempting DRM circumvention.
- Separate adaptive and progressive audio and video track downloading and remuxing into unified `.mp4` or `.webm` containers via FFmpeg without quality loss (`-c copy`).
- Maintained social-site extraction through `yt-dlp` for supported YouTube, Bilibili, Instagram, Facebook, X/Twitter, TikTok, Reddit, Vimeo, Dailymotion, Twitch, and SoundCloud links, with automatic combined audio+video pairing and dynamic discovery prioritizing the newest version across user pip (`~/.local/bin`), pyenv (`~/.pyenv/shims`), Python 3 modules (`python3 -m yt_dlp`), and system packages.
- Browser detection of HLS, DASH, direct audio/video, `blob:` object URLs, and common subtitle responses, with YouTube/Bilibili extension popup awareness and smart URL routing.
- Accurate stream title preservation capturing complete names and numbers (e.g. `Ep. 7`) without truncation at periods before the file extension.
- Pause, resume, cancel, progress reporting, and persisted history for media downloads.

### Queues And Scheduling

- Persistent named queues (`Main` by default, unlimited concurrency unless configured), with optional independent limits (`1`–`64`).
- Pause and resume dispatch for each queue without interrupting active downloads.
- Editable, removable, and reorderable pending entries with stable schedule IDs in the **Scheduler** dialog (**Queue** toolbar button).
- Per-download start times, allowed weekdays, daily/overnight time windows, priorities (`-100` to `100`), and repeat intervals.
- Queue settings and pending requests survive application restarts in `scheduled-downloads.json`, while dispatched transfers move to the main list (`downloads.sqlite3`).
- Configurable metered-network handling: allow downloads, hold new work, or pause active work until NetworkManager reports an unmetered connection.

See [Queues and Scheduler](#queues-and-scheduler) below for dialog usage, workflows, and limitations.

### Desktop Application

- Qt6 Widgets UI with category filtering, download properties, segment visualization, and system tray integration; clicking the tray icon restores hidden or minimized windows, and closing the window keeps qtIDM running in the tray with an active-download confirmation before quitting.
- Search and status filtering, MIME file icons, numeric/date column sorting, viewport-responsive columns with elided-text tooltips, multi-row actions, automatic categories, file/folder actions, and desktop notifications.
- Integrated update checker querying GitHub Releases and external tool versions (`yt-dlp`, Deno, FFmpeg, 7-Zip), with optional startup check prompts, one-click dependency upgrades, and live output streaming.
- New single-URL downloads default to created category folders under `~/Downloads` (`Videos`, `Music`, `Images`, `Programs`, `Documents`, `Compressed`, or `Others`); the destination remains editable before confirmation.
- Batch URL editor that creates multiple downloads without opening one dialog per URL.
- Clipboard monitoring for HTTP and HTTPS links.
- Replacement of expired source URLs while preserving downloaded ranges.
- SQLite download, segment, queue, and history persistence.
- Same-origin site grabber with optional Chrome/Chromium JavaScript rendering, dynamic-link discovery, and rendered-DOM saving.
- Classic ZIP and ZIP64 central-directory preview.
- JSON history import and export.
- Newline-separated URL list import and export.
- D-Bus single-instance URL forwarding.
- Dynamic light/dark theme tracking through the desktop portal with desktop-environment fallbacks.
- Persistent diagnostic logging in the Qt application-data directory.
- Transfers interrupted by a crash or a quit resume automatically on the next start.
- Session D-Bus automation interface and `qtidm-cli` for scripted control of a running instance.

### Browser Integration

- Chrome and Firefox extensions with native messaging integration.
- Automated Chromium ZIP, signed Chrome CRX, and signed Firefox XPI packaging.
- Persistent, request-correlated native messaging with explicit desktop acceptance; a failed handoff resumes or recreates the browser download.
- Browser-download interception policy controls for included/excluded extensions, excluded hosts, minimum size, pause, current-site exclusion, and an optional Alt-key bypass.
- Context-menu capture for links, images, audio, video, all page links/images, and selected links; batches are limited to 100 URLs.
- Cookies, referrer, browser user agent, page title (`_qtidmPageTitle`), origin page URL (`_qtidmRefreshTarget`), resolved `Content-Disposition` filenames, and per-URL request headers forwarding; redirected browser files are removed before qtIDM presents its download-options dialog to avoid false filename collisions.
- POST forwarding for form data and raw/binary request bodies up to 4 MiB; POST downloads use one safe connection rather than ranged segments.
- Deep media discovery across `blob:` / `URL.createObjectURL` object URLs, open/closed/Declarative Shadow DOM trees (the page hook is a MAIN-world content script, so a page CSP cannot block it), framework component state (React 16–19, Vue 2/3, Preact, Svelte, Angular Ivy), and cross-origin / `about:blank` / `about:srcdoc` iframes via a structured frame bridge.
- ServiceWorker stream pulling (`SwStreamSessionManager` + `window.__qtidm_sw_puller`) streaming same-origin ServiceWorker `ReadableStream` responses in 32 KiB chunks over Native Messaging directly into `SparseFileWriter` for sites that synthesize downloads client-side.
- Captured HLS, DASH, `blob:`, direct audio/video, and subtitle requests are retained in bounded per-tab storage for review and submission, with real-time popup refresh and iframe-aware metadata.
- `qtidm:` links can explicitly send an HTTP, HTTPS, or FTP URL to qtIDM.
- Manual single-URL and batch submission of up to 100 addresses, with one shared application-side batch-options dialog for destination, queue, scheduling, connections, and conflict handling.
- Real Chrome and Firefox E2E tests verify interception, browser context forwarding, and persistent native-messaging sessions.

### Distribution

- Debian, RPM (Fedora), Arch, Flatpak, and AppImage packaging routes for amd64 and arm64.
- Signed browser-extension artifacts bundled into tagged application releases.
- GitHub Actions build, test, multi-arch package, smoke-test, artifact, and tagged-release workflow.

## Runtime Integrations

The core application builds without these tools, but individual features use
them when available:

| Integration | Enables |
| --- | --- |
| FFmpeg | Non-DRM HLS/DASH downloading, HTTP/2 proxy streaming, and adaptive/combined track remuxing |
| 7-Zip (`7zz` or `7z`) | Automatic archive extraction |
| `secret-tool` from libsecret | Desktop Secret Service credential storage |
| `yt-dlp` | Maintained social-site format extraction (supports Python `secretstorage` for Chromium cookie decryption) |
| Deno | Standalone JavaScript runtime for solving YouTube player challenges in `yt-dlp` |
| Chrome or Chromium | JavaScript-rendered site grabbing and Chrome extension testing |
| NetworkManager | Automatic metered-network state detection |

Missing optional tools are reported in the relevant dialog and do not prevent
ordinary HTTP, HTTPS, or FTP downloads.

## Build

Linux only:

```bash
sudo apt-get install -y cmake ninja-build g++ qt6-base-dev qt6-base-dev-tools libcurl4-openssl-dev libsqlite3-dev libssl-dev pkg-config
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build
```

Install all optional runtime integrations on Ubuntu with:

```bash
sudo apt-get install -y ffmpeg 7zip libsecret-tools pipx chromium
pipx install yt-dlp
```

> [!TIP]
> Distribution `apt` packages of `yt-dlp` are frequently months or years out of date. Installing `yt-dlp` via `pipx install yt-dlp` or `pip install --user --upgrade yt-dlp` provides the latest platform extractor definitions. qtIDM automatically discovers, queries versions for, and prioritizes the newest installation across user pip (`~/.local/bin`), pyenv (`~/.pyenv/shims`), Python 3 modules (`python3 -m yt_dlp`), and system directories.

For release builds with Chrome native messaging, pass the ID derived from the
persistent Chrome signing key:

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DQTIDM_CHROME_EXTENSION_ID=<chrome-extension-id>
```

## Run

Start the locally built application:

```bash
./build/qtIDM
```

Common entry points:

- **Add URL** configures a direct download, credentials, scheduling, checksum,
  completion actions, and optional archive extraction.
- **Queue** opens the **Scheduler** dialog to configure per-queue concurrency
  limits, pause or resume queue dispatch, and reorder, edit, or remove waiting
  downloads (see [Queues and Scheduler](#queues-and-scheduler)).
- **Social** discovers selectable non-DRM formats on supported social sites.
- **Grabber** saves same-origin resources and can render pages through an
  installed Chrome/Chromium browser before link discovery.
- **Options** configures download defaults, session quotas, metered-network
  behavior, and archive automation.
- **Updates** (toolbar button or `Help` -> `Check for Updates…`) checks for new
  qtIDM releases on GitHub and inspects external dependencies (`yt-dlp`, Deno,
  FFmpeg, 7-Zip), offering in-app upgrades with live logs.
- **`--data DIR`** (or `QTIDM_DATA_DIR`) keeps the settings, database, logs and
  discovery file in `DIR`. This makes a copy portable and lets it run beside an
  installed qtIDM: the extra instance publishes its own D-Bus name, so the two
  do not hand downloads to each other.
- The Chrome and Firefox extensions can intercept downloads or submit captured
  media through the native messaging host.

For a system installation, use `sudo cmake --install build` after configuring
the desired native-messaging options.

### Checking for Updates

qtIDM includes an integrated application and dependency update checker:

- **Manual Check**: Click **Updates** in the main toolbar, choose `Help` -> `Check for Updates…`, or click `Check for Updates…` in the **About** or **Options** dialogs.
- **Startup Check**: An optional background check runs at application launch (configurable via `Options` -> `Updates` or the update dialog). When an update is found, qtIDM presents a prompt allowing you to review release notes and apply updates or choose "Remind Me Later". When everything is current, the startup check is completely silent.
- **Application Releases**: Compares the installed version against the newest release published on GitHub, showing changelog notes and direct access to download packages.
- **Dependency Upgrades**: Automatically inspects local versions and queries upstream releases for tools like `yt-dlp` and `Deno`, providing 1-click in-app upgrades with real-time log output.

## Command Line and Automation

A running qtIDM publishes a session D-Bus interface, so scripts can list and
control its downloads without touching the window. The service is the same one
used for single-instance URL forwarding.

### `qtidm-cli`

`qtidm-cli` talks to the running application over the session bus. It links only
the widgets-free automation library, so it needs no display, tray, or GUI
dependency.

```bash
qtidm-cli list                          # downloads and queues, human readable
qtidm-cli --json list                   # the same answer as JSON
qtidm-cli pause 4f1c…
qtidm-cli start 4f1c… 9ab2…
qtidm-cli remove 4f1c…                  # drop from the list, keep the file
qtidm-cli delete 9ab2…                  # drop it and delete the file and .part
qtidm-cli stop-queue Main               # hold a queue without stopping transfers
qtidm-cli start-queue Main
```

| Command | What it does |
| --- | --- |
| `list` / `status` | Downloads and queues, including the `Main` queue even when nothing is queued |
| `pause <id>...` | Pause active downloads |
| `start <id>...` | Start or resume paused, failed, or canceled downloads |
| `remove <id>...` | Remove entries, keeping their files |
| `delete <id>...` | Remove entries and delete their file and `.part` file |
| `start-queue <name>` | Let a queue dispatch downloads |
| `stop-queue <name>` | Hold a queue without interrupting active transfers |

`--json` prints the exact JSON answer. `--data <dir>` points the client at
another data directory; the application accepts the same option, so a portable
instance and its client always agree. Exit status is `0` for a completed
command, `1` for a failure (including an error answer), and `2` for a usage
error.

The `.deb` installs `qtidm-cli` as `/usr/bin/qtidm-cli`. Inside the AppImage,
invoke the image under that name:

```bash
ln -s qtIDM-<version>-x86_64.AppImage qtidm-cli && ./qtidm-cli list
```

Inside the Flatpak, use `flatpak run --command=qtidm-cli io.qtidm.Qtidm list`.

### D-Bus interface

Service `io.qtidm.Qtidm`, object `/io/qtidm/Qtidm/Application`, interface
`io.qtidm.Qtidm.Application`. Every control verb returns a JSON string.

| Method | Answer |
| --- | --- |
| `ListDownloads()` | `{"downloads":[…],"speed":…,"queues":[…],"free":…}` |
| `PauseDownloads(ids)`, `StartDownloads(ids)`, `RemoveDownloads(ids)`, `DeleteDownloads(ids)` | `{"action":…,"done":[…],"skipped":[{"id":…,"why":…}]}` |
| `StartQueue(name)`, `StopQueue(name)` | `{"queue":…,"running":…}`, or `{"error":…,"code":"unknown-queue"}` |

`AddUrl`, `AddUrls`, `AddDownloadsJson`, `ExtractSocialMedia`, and `Activate`
remain the intake verbs. Skip reasons are the same over every transport:
`unknown id`, `not active`, `not resumable`, `already complete`,
`already queued`, `media control failed`.

A running instance writes `ipc.json` (token, process id, version, and channel
names) to its data directory, readable by its owner only, so other programs can
discover the channel. The token is reserved for a future loopback transport;
`port` is currently `null`.

Adaptive HLS/DASH and social-media jobs are owned by the window's media
downloader, and these verbs drive them as well, so `pause`, `start`, and
`delete` behave the same for a transfer and for a media job.

## Queues and Scheduler

qtIDM separates **scheduling and queue management** (`DownloadScheduler`) from
**active transfer execution** (`CurlEpollDownloader`).

### How It Works

1. **Submission**: Confirming a standard HTTP, HTTPS, or FTP download in
   **Download Options** (`Add URL`), **Batch Download** (`Links` import or
   browser batch capture), **Site Grabber**, or a non-adaptive **Social**
   extract submits a request to `DownloadScheduler`.
   - Each entry gets a stable `scheduleId`, defaults to queue `Main` if left
     blank, and defaults `Start at` to the current time (`Start now`).
   - Resuming a paused, failed, or canceled standard download from the main
     list also routes back through `DownloadScheduler` so queue limits and
     metered-network rules still apply.
2. **Dispatch loop**: `DownloadScheduler` checks pending entries every second
   and immediately whenever items are scheduled or edited, queue settings
   change, metered-network state changes, or an active transfer completes,
   pauses, fails, or cancels.
3. **Eligibility checks**: An entry starts only when:
   - the network is unmetered (or **Options** → **Metered networks** is set to
     **Allow downloads**),
   - `scheduledAt` is at or before the current time,
   - if **Restrict execution time** is enabled, the current weekday (`Mo`–`Su`)
     and local time fall inside `[Allowed from, Allowed until)` (overnight
     windows such as `22:00:00` to `06:00:00` are supported),
   - **Dispatch downloads from this queue** is enabled for its queue,
   - active transfers in that queue are below **Concurrent downloads** (or the
     limit is `Unlimited` / `0`), and
   - any Secret Service credential (`secret-tool`) lookup succeeds.
4. **Ordering**: Eligible items sort by **priority** descending (`-100` to
   `100`), then **scheduled time** ascending, and finally by their position in
   the pending queue table (**Move Up** / **Move Down**).
5. **Handoff and repeat**: Once dispatched, an entry moves out of the
   scheduler into `CurlEpollDownloader` and the main download list. If **Repeat
   every** is greater than `0`, the next occurrence is scheduled forward past
   the current time and appended back to the queue.
6. **Slot backfill and completion automation**: When a scheduled download ends
   or pauses, its queue slot is released and the next eligible entry dispatches
   automatically. On completion, `DownloadScheduler` runs configured
   post-download actions in order: move to **Move after completion** (applying
   file-conflict policy), launch **After completion** without a shell
   (substituting `{file}`, `{dir}`, and `{url}`), extract supported archives
   via 7-Zip (with optional archive deletion), and optionally remove the
   completed list entry.

### Why the Scheduler Table May Be Empty

Clicking the **Queue** toolbar icon opens the **Scheduler** dialog, which only
lists downloads **currently waiting to start**. With default settings (`Main`
queue, **Dispatch downloads from this queue** checked, and **Concurrent
downloads** set to `Unlimited` or a high cap such as `64`), downloads added
with **Start now** dispatch immediately to the main window list and do not
remain in the **Scheduler** table.

Downloads stay in the **Scheduler** table while any of these apply:

- **Dispatch downloads from this queue** is unchecked for that queue.
- All **Concurrent downloads** slots for that queue are occupied.
- **Start at** is in the future, or **Schedule window** is currently closed.
- **Options** → **Metered networks** is holding new work on a metered
  connection.

### Using the Scheduler Dialog

- **Queue controls (top)**:
  - **Queue**: Choose `Main` or a custom queue name (matched
    case-insensitively).
  - **Concurrent downloads**: Set `0` (`Unlimited`) or `1`–`64`.
  - **State (`Dispatch downloads from this queue`)**: Uncheck to pause starting
    new work from this queue without interrupting active transfers.
  - **Save** *(bottom-right)*: Saves **Concurrent downloads** and **State** for
    the queue selected at the top and keeps the dialog open. (**Save** does not
    apply the **Selected ...** row fields below.)
- **Pending entries & editor (middle and bottom)**: Select a row in the
  `Queue | Priority | Scheduled | URL` table to populate the editor:
  - **Selected queue** (editable; type a new name to move/create a queue),
    **Selected priority** (`-100` to `100`), and **Selected start**
    (`yyyy-MM-dd HH:mm:ss`).
  - **Move Up** / **Move Down**: Reorders pending rows for priority/time tie
    breaking.
  - **Apply Entry Changes**: Applies **Selected queue**, **Selected priority**,
    and **Selected start** to the selected row.
  - **Remove**: Removes the waiting entry before dispatch.
  - **Close**: Closes the dialog (saved queue settings and applied row edits
    are preserved).

### Common Workflows

- **Download sequentially (or N at a time)**: Open **Queue**, set **Concurrent
  downloads** to `1` (or `2`, etc.), click **Save**, then **Close**. Add
  multiple URLs (`Add`, `Links` import, or browser batch): the first starts
  immediately while the rest wait in **Scheduler** and start automatically as
  slots free up.
- **Build a queue now, start later**: Open **Queue**, uncheck **Dispatch
  downloads from this queue**, click **Save**, then **Close**. Add downloads
  (they accumulate in **Scheduler** where you can reorder, prioritize, or remove
  them), then re-check **Dispatch downloads from this queue** and click **Save**
  when ready.
- **Create a separate named queue (e.g., `Night`)**: Enter the custom queue
  name in **Download Options** or **Batch Download** (`Queue:`), or move a
  waiting entry via **Selected queue** + **Apply Entry Changes** in
  **Scheduler**. Reopening **Scheduler** lists the new queue in the top
  **Queue** dropdown with its own independent concurrency limit and dispatch
  toggle.
- **Metered-network behavior**: Configure **Options** → **Metered networks**
  (`Allow downloads`, `Hold new downloads`, or `Pause active and hold new
  downloads`). **Options** → **Concurrent downloads** also acts as a shortcut
  for the `Main` queue's concurrency limit.

### Persistence & Limitations

- Queue settings and pending scheduled requests persist in
  `scheduled-downloads.json` inside qtIDM's Qt application-data directory
  (vault-backed passwords are never written to JSON); dispatched transfers are
  stored in `downloads.sqlite3`.
- **Download Options** exposes `Queue`, `Priority`, `Repeat every`, `Start at`,
  and `Schedule window`; **Batch Download** exposes shared `Queue` and
  `Schedule window` settings (waiting batch entries can be reprioritized or
  rescheduled individually in **Scheduler**).
- Adaptive HLS/DASH and combined audio+video streams routed to `MediaDownloader`
  bypass `DownloadScheduler`, so scheduled start times, time windows, and
  post-download scheduler automation are not available for adaptive media jobs.

## Test

```bash
ctest --test-dir build --output-on-failure
```

The automated suite covers persistence, scheduling, queue controls, per-domain
connection and throttling rules, segmented and resumed transfers, 4 KiB-aligned
segment planning and stalled-connection preemption, native multi-threaded HLS
parsing and chunk downloading, DNS-over-HTTPS, site-adapter expired-URL recovery
(MediaFire, Google Drive, GoFile), magic-byte sniffing and semantic naming,
browser-like TLS/header camouflage, ServiceWorker stream pulling, retries,
checksums, conflict policies, per-host limits, metered-network dispatch, archive
safety and extraction, credential-vault transport, social metadata and DRM
filtering, adaptive-media handling, ZIP/ZIP64 parsing, main window UI behavior,
packaging metadata, JavaScript-rendered site grabbing, browser interception
(blobs, Shadow DOM, framework state, cross-origin iframes, ServiceWorkers),
automation answers, the `ipc.json` discovery file, the portable data-directory
override, crash recovery, and performance smoke tests. The downloader and
browser-extension integration suites start localhost HTTP fixture servers, so
restricted sandboxes must permit localhost port binding.

Browser extension tests skip when their optional local tooling is unavailable; CI runs them strictly with Chrome for Testing plus Puppeteer, and Firefox plus `web-ext`. To run the same required checks locally, make Node available on `PATH`, install the tools, build the tests, and run:

```bash
export PATH="$HOME/.nvm/versions/node/v24.16.0/bin:$PATH" # adapt if Node is installed elsewhere
npm install --global puppeteer web-ext
QTIDM_BROWSER_E2E_STRICT=1 \
ctest --test-dir build -R '^qtIDM_(chrome|firefox)_extension_e2e_tests$' \
  --output-on-failure
```

Set `QTIDM_E2E_CHROME` and/or `QTIDM_E2E_FIREFOX` if the browser executables are not on `PATH`. Chrome 137 and newer branded builds no longer accept command-line unpacked extensions; use Chrome for Testing or Chromium for the Chrome test.

Performance smoke tests run in CI on the weekly schedule. To run them locally:

```bash
QTIDM_RUN_PERF_TESTS=1 ctest --test-dir build -R qtIDM_performance_smoke_tests --output-on-failure
```

## Packaging

```bash
sh packaging/build-deb.sh        # Debian and Ubuntu, amd64
sh packaging/build-appimage.sh   # portable AppImage, x86-64
sh packaging/build-flatpak.sh    # Flatpak for the KDE 6.11 runtime
sh packaging/build-rpm.sh        # Fedora and RHEL-family, x86_64
sh packaging/build-arch.sh       # Arch Linux, x86_64 (.pkg.tar.zst)
```

Local package prerequisites on Ubuntu:

```bash
sudo apt-get update
sudo apt-get install -y build-essential cmake ninja-build qt6-base-dev qt6-base-dev-tools libcurl4-openssl-dev libsqlite3-dev libssl-dev pkg-config debhelper-compat devscripts appstream desktop-file-utils flatpak flatpak-builder libfuse2 ffmpeg 7zip libsecret-tools
```

Build and test the Debian package:

```bash
sh packaging/build-deb.sh                    # the machine's own architecture
sh packaging/build-deb.sh --arch arm64       # arm64 package
sudo apt-get install -y ./dist/qtidm_0.3.4-1_amd64.deb
qtIDM --version
```

Debian artifacts, including the optional debug-symbol `.ddeb`, are written to `dist/`.
All packaging scripts use temporary workspaces and Flatpak state under `/tmp`
and clean them up on exit, so they do not create persistent `build-*` or
`.flatpak-builder` directories in the checkout.

Build and test the AppImage:

```bash
curl -L -o linuxdeploy.AppImage https://github.com/linuxdeploy/linuxdeploy/releases/download/continuous/linuxdeploy-x86_64.AppImage
curl -L -o linuxdeploy-plugin-qt.AppImage https://github.com/linuxdeploy/linuxdeploy-plugin-qt/releases/download/continuous/linuxdeploy-plugin-qt-x86_64.AppImage
printf '%s  %s\n' \
  df908b19f1ed1cdafa79508d415aa12d6c56ce4d56d4149aa8c09286718706e5 linuxdeploy.AppImage \
  cfc1055b2b9dbc08412b579f20990b7b41a17b61beaa5847dc9477c96c9e9617 linuxdeploy-plugin-qt.AppImage \
  | sha256sum --check --strict
chmod +x linuxdeploy.AppImage linuxdeploy-plugin-qt.AppImage
sudo mv linuxdeploy.AppImage /usr/local/bin/linuxdeploy
sudo mv linuxdeploy-plugin-qt.AppImage /usr/local/bin/linuxdeploy-plugin-qt
APPIMAGE_EXTRACT_AND_RUN=1 sh packaging/build-appimage.sh              # machine architecture
APPIMAGE_EXTRACT_AND_RUN=1 sh packaging/build-appimage.sh --arch arm64 # arm64 (aarch64)
APPIMAGE_EXTRACT_AND_RUN=1 ./dist/qtIDM-0.3.4-x86_64.AppImage --version
```

The script writes versioned and architecture-labelled AppImages (`qtIDM-<version>-x86_64.AppImage` or `qtIDM-<version>-aarch64.AppImage`) bundling FFmpeg, 7-Zip, `secret-tool`, `yt-dlp`, and Deno to `dist/`. The checksums pin
the reviewed `continuous` linuxdeploy artifacts; when upstream replaces either
artifact, review the new binaries and update both this section and the workflow
checksums together.

Build and test the Flatpak bundle:

```bash
sh packaging/release/version-info.sh
sh packaging/release/build-flatpak-bundle.sh              # machine architecture
sh packaging/release/build-flatpak-bundle.sh --arch arm64 # arm64 (aarch64)
flatpak install --user -y dist/qtIDM-0.3.4-x86_64.flatpak
flatpak run io.qtidm.Qtidm --version
```

The Flatpak targets the supported KDE 6.11 runtime, has write access only to the
user's Downloads directory plus portal-selected files, and bundles FFmpeg
through the runtime together with `secret-tool`, 7-Zip, yt-dlp, and Deno (for
YouTube challenge execution). The bundled 7-Zip, yt-dlp, and Deno helpers
support both x86_64 and aarch64 release architectures.

Build and test the RPM (Fedora):

```bash
sudo dnf install -y rpm-build cmake ninja-build gcc-c++ qt6-qtbase-devel libcurl-devel sqlite-devel openssl-devel
sh packaging/build-rpm.sh                    # the machine's own architecture
sh packaging/build-rpm.sh --arch arm64       # arm64, on an arm64 machine
sudo dnf install -y ./dist/qtidm-0.3.4-1.fc40.x86_64.rpm
qtIDM --version
qtidm-cli --version
```

`packaging/rpm/qtidm.spec` declares `ExclusiveArch: x86_64 aarch64` and the
script passes `--target` for the selected architecture, so one spec produces
either `qtidm-0.3.4-1.fc40.x86_64.rpm` or `qtidm-0.3.4-1.fc40.aarch64.rpm`.
`--arch` defaults to the machine's own architecture; asking for the other one on
an amd64 host also needs `--toolchain FILE` pointing at an aarch64 CMake
toolchain file, and without one the script refuses rather than mislabelling the
package. Artifacts are written to `dist/`; the `Version:` line is rewritten from
`CMakeLists.txt` during the build.

Build and test the Arch package:

```bash
sudo pacman -S --needed base-devel cmake ninja qt6-base curl sqlite openssl
sh packaging/build-arch.sh                 # dist/qtidm-0.3.4-1-x86_64.pkg.tar.zst
sh packaging/build-arch.sh --pkg-ext xz    # the same package as .pkg.tar.xz
sh packaging/build-arch.sh --arch arm64    # dist/qtidm-0.3.4-1-aarch64.pkg.tar.zst
sudo pacman -U ./dist/qtidm-0.3.4-1-x86_64.pkg.tar.zst
qtIDM --version
qtidm-cli --version
```

`packaging/arch/PKGBUILD` builds and installs through CMake, so it ships every
installed target (`qtIDM`, `qtIDM-native-host`, `qtidm-cli`) with no file list to
keep in step, and `arch=('x86_64' 'aarch64')` states the supported
architectures; the script passes the selected one through `CARCH`, so a build
produces `qtidm-0.3.4-1-x86_64.pkg.tar.zst` or
`qtidm-0.3.4-1-aarch64.pkg.tar.zst`. `--arch` defaults to the machine's own
architecture, and building the other one needs `--toolchain FILE`. The two
native-messaging manifests under `/etc` are declared as `backup` files, and
`makepkg` refuses to run as root. `--pkg-ext` picks the compression: `zst`
(Arch's default) or `xz`.

### Browser extension packages

Install the browser packaging tools in addition to the application build
dependencies:

```bash
sudo apt-get install -y zip unzip openssl nodejs npm
sudo npm install --global web-ext
```

Build development archives without signing credentials:

```bash
sh packaging/browser/build-extensions.sh \
  --mode development \
  --output build/browser-packages
```

This creates `qtidm-chrome.zip` for unpacked Chromium-family browser testing
and `qtidm-firefox-unsigned.xpi` for temporary Firefox testing.

For release-equivalent packaging with browser integration, set:

```bash
export QTIDM_CHROME_EXTENSION_ID=<your 32-character Chrome extension ID>
export QTIDM_CHROME_EXTENSION_KEY=/path/to/qtidm-chrome.pem
export QTIDM_CHROME_EXECUTABLE=/path/to/chrome
export WEB_EXT_API_KEY=<your AMO API key>
export WEB_EXT_API_SECRET=<your AMO API secret>
sh packaging/browser/build-extensions.sh --mode release
```

The release command creates a stable-ID Chrome unpacked ZIP, a
private-key-signed CRX for Linux package registration, and an unlisted
Mozilla-signed XPI. Subsequent `.deb`, AppImage, and Flatpak builds bundle the
CRX and XPI from `browser/packages/`; GitHub releases publish the stable-ID
Chrome ZIP, developer-signed Chromium CRX, and Firefox XPI. Release packaging
additionally requires a Chrome/Chromium executable and `web-ext` 8 or newer.

### Versioning

The application and browser integrations have independent version tracks:

| Component | Current version | Authoritative files |
| --- | --- | --- |
| qtIDM application and release tag | `0.3.4` / `v0.3.4` | `CMakeLists.txt`, overridden by a higher release tag in CI, with release notes in `CHANGELOG.md` |
| Chrome and Firefox extensions | `0.4.0` | `browser/chrome/manifest.json` and `browser/firefox/manifest.json` |

The two checked-in browser manifest versions must always match each other, but
they do not need to match the application version. Signed CI builds derive a
higher four-part version from this three-part base version, the GitHub workflow
run number, and the run attempt. New runs and reruns therefore cannot reuse an
AMO version. Local signing builds still use the checked-in version and must bump
it manually before resubmission. Version changes do not alter the Chrome
extension ID, Firefox add-on ID, Chrome signing key, or AMO API credentials.

For application releases, a valid tag is authoritative when it is newer than
the version in `CMakeLists.txt`. For example, a `v0.1.2` tag on a checkout that
still declares `0.2.0` updates the CI checkout to `0.2.1` before configuration,
testing, and packaging. This is an ephemeral runner change and is not committed
back to the branch. Matching versions are left unchanged, and tags older than
the CMake version are rejected to prevent downgrade releases.

## GitHub Actions

The repo uses one workflow:

```text
.github/workflows/build-release.yml
```

Normal push or pull request:

- installs dependencies,
- lints and builds unsigned development extension packages,
- configures CMake,
- builds,
- runs the CTest suite,
- runs strict Chrome and Firefox extension end-to-end tests.

Weekly scheduled run:

- runs the normal build and tests,
- also runs the performance smoke test.

Manual workflow dispatch:

- runs build and tests,
- optionally builds signed browser packages when `sign_extensions` is selected,
- builds `.deb`, AppImage, and Flatpak,
- smoke-tests the packages,
- uploads workflow artifacts,
- does not publish a GitHub Release.

Version tag push:

- validates the Chrome signing key and extension ID,
- runs build and tests,
- builds a stable-ID Chrome ZIP, a package-internal signed CRX, and an unlisted
  Mozilla-signed XPI,
- bundles both extensions into every application package,
- builds and smoke-tests packages,
- uploads artifacts,
- publishes the GitHub Release.

## Browser Signing Configuration

For normal branch pushes, no Chrome extension ID is required. The workflow uses a development ID.

Generate the Chrome signing key once, keep it outside the repository, and
calculate its stable extension ID:

```bash
openssl genrsa -out qtidm-chrome.pem 2048
sh packaging/browser/chrome-extension-id.sh qtidm-chrome.pem
```

Before pushing a release tag, add that ID as a GitHub Actions repository variable:

```text
GitHub repo -> Settings -> Secrets and variables -> Actions -> Variables -> New repository variable
```

```text
Name: QTIDM_CHROME_EXTENSION_ID
Value: <your 32-character Chrome extension ID>
```

Add these repository secrets:

```text
QTIDM_CHROME_EXTENSION_KEY_B64 = <base64-encoded qtidm-chrome.pem>
WEB_EXT_API_KEY                = <AMO API key/JWT issuer>
WEB_EXT_API_SECRET             = <AMO API secret>
```

Create the key value with `base64 -w0 qtidm-chrome.pem`. Do not commit the
private key or upload it as an artifact. Firefox signing uses AMO's unlisted
self-distribution channel; it does not create a public add-on listing.

## Browser Extensions

Current behavior:

- browser extension source is kept under `browser/chrome` and `browser/firefox`,
- every CI run lints and builds development extension archives,
- tagged releases build a stable-ID Chrome ZIP, a package-internal Chrome CRX,
  and `qtidm-firefox.xpi`,
- signed extension files are included in the `.deb`, AppImage, and Flatpak,
- the `.deb` registers the bundled CRX as an external Google Chrome extension,
- the signed XPI remains available for user installation from a file,
- native messaging host manifests are generated during CMake configure,
- app packages include the extension source for manual/developer installation,
- release app packages use `QTIDM_CHROME_EXTENSION_ID` for the Chrome native host allowlist,
- the popup provides Captures, Add URL, and Settings views,
- media captures can be reviewed and submitted individually,
- manual and page/selection batches are forwarded to one application-side batch editor with per-URL browser context,
- interception and media capture can be toggled independently, with extension/host/size rules and an Alt-key bypass,
- raw POST request bodies are forwarded only when exposed by the browser and are limited to 4 MiB,
- `qtidm:` links provide an explicit page-to-application download handoff,
- Firefox extension `0.4.0` requires Firefox 140 or newer for Mozilla's built-in
  data-collection consent declaration,
- real Chrome and Firefox automation verifies download interception through a temporary native host.

Extension signing, private-key handling, and installation boundaries are documented in:

[Browser Extension Packaging and Private Distribution](docs/BROWSER_EXTENSION_PUBLISHING.md).

### Installing bundled extensions

For the standalone Chrome asset from a GitHub release, extract
`qtIDM-browser-chrome-<version>.zip`, open `chrome://extensions`, enable
**Developer mode**, select **Load unpacked**, and choose the extracted
directory. Directly opening a developer-signed CRX in branded Chrome fails
with `CRX_REQUIRED_PROOF_MISSING`; use the ZIP for branded Chrome.

The release also provides `qtIDM-browser-chromium-<version>.crx` for Chromium
variants that accept developer-signed CRX files. Support varies by browser,
platform, version, and policy, so the stable-ID ZIP is the reliable fallback.

The release `.deb` installs the signed files at:

```text
/usr/share/qtidm/browser/packages/qtidm-chrome.crx
/usr/share/qtidm/browser/packages/qtidm-firefox.xpi
```

- The release `.deb` also installs an external-extension descriptor for Google
  Chrome. Restart Chrome after installing the package; users can still disable
  or uninstall the extension.
- The `.deb` installs the native host as `/usr/bin/qtIDM-native-host` and
  registers it for Firefox, Google Chrome, and Chromium. Reinstall or upgrade
  the package and fully restart the browser after changing browser integration.
- In Firefox, open Add-ons and Themes, select **Install Add-on From File**, and
  choose `qtidm-firefox.xpi`. Standard Firefox requires this Mozilla-signed
  release XPI; the unsigned development XPI is only for temporary testing.
- AppImage and Flatpak releases contain the files but do not modify host-browser
  configuration. Their internal locations are
  `/usr/share/qtidm/browser/packages` and `/app/share/qtidm/browser/packages`,
  respectively. Use the `.deb` or a separate host-side integration installer
  when native messaging is required.
- Flatpak cannot expose its sandboxed native host directly to a host-installed
  browser.

## Current Limitations

- DRM-protected media is intentionally unsupported.
- BitTorrent is not implemented.
- `qtidm-cli` lists and controls existing downloads but cannot add new ones; use
  the D-Bus `AddUrl`, `AddUrls`, or `AddDownloadsJson` verbs, or the window.
- Chrome release builds require the signing-key-derived extension ID through `QTIDM_CHROME_EXTENSION_ID`.
- Flatpak does not install native messaging manifests into host browser directories; install a host package for browser integration.
- JavaScript-rendered site grabbing requires an installed Chrome/Chromium-family browser; static grabbing remains available as a fallback.
- Website-specific extraction and browser interception can be affected by site or browser changes.

## Logs

Application and native-host diagnostics are written to `qtidm.log` below each executable's Qt application-data directory. On Linux, logs can be located with:

```bash
find "${XDG_DATA_HOME:-$HOME/.local/share}" -name qtidm.log -print
```

Transfer failures are also shown in the download status and recorded with their download ID. Sensitive headers such as cookies should be removed before sharing logs.

## Release

Prepare application and extension changes before starting the release commit.
Code changes should already be committed; the release commit should contain
only version and release-metadata updates.

1. Add the release notes to `CHANGELOG.md`. Updating the project version in
   `CMakeLists.txt` is recommended, but a higher `vMAJOR.MINOR.PATCH` release
   tag automatically updates the CI checkout before it is built.
2. Review the three-part base versions in `browser/chrome/manifest.json` and
   `browser/firefox/manifest.json`. They must match each other and are
   independent of the project version. The release workflow automatically
   derives a unique, increasing signed-package version; increment the base
   manually only when starting a new extension release line or signing locally.
3. Update the current-version table in this README.
4. Confirm the signing variable and secrets described above are configured.
5. Build and test the release candidate before committing:

```bash
VERSION="$(sh packaging/release/version-info.sh)"
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build
ctest --test-dir build --output-on-failure
```

Review and create the release commit with an explicit file list so the Chrome
private key and unrelated working-tree files cannot be staged accidentally:

```bash
VERSION="$(sh packaging/release/version-info.sh)"
git status --short
git add CMakeLists.txt CHANGELOG.md README.md \
  browser/chrome/manifest.json browser/firefox/manifest.json
git diff --cached --check
git diff --cached
git commit -m "Prepare v${VERSION} release"
```

Create an annotated tag only after the release commit exists, then push the
commit before the tag:

```bash
VERSION="$(sh packaging/release/version-info.sh)"
git tag -a "v$VERSION" -m "qtIDM $VERSION"
git push origin main
git push origin "v$VERSION"
```

The GitHub Actions workflow `.github/workflows/build-release.yml` builds, tests, packages for Debian, RPM, Arch, Flatpak, and AppImage across both `amd64` and `arm64`, smoke-tests each package, uploads artifacts, and publishes the GitHub Release for version tags.
Treat pushed release tags as immutable. If a published tag points at the wrong
commit, prefer preparing a new patch release instead of force-moving the tag.

## Documentation

- [Test plan](docs/TEST_PLAN.md)
- [Linux differences](docs/LINUX_DIFFERENCES.md)
- [Browser extension packaging and private distribution](docs/BROWSER_EXTENSION_PUBLISHING.md)
- [Capability matrix](docs/CAPABILITIES.md)
