# qtIDM Test Plan

## Automated CTest Coverage

- `qtIDM_core_tests`
  - Create SQLite schema.
  - Store/list downloads.
  - Persist segments.
  - Update progress.
  - Update status.
  - Delete download and segment rows.

- `qtIDM_download_types_tests`
  - Round-trip every `DownloadStatus`.
  - Serialize/deserialize full `DownloadRequest`.
  - Serialize/deserialize `DownloadRecord` with segments.

- `qtIDM_import_export_tests`
  - Export history JSON.
  - Import history JSON.
  - Preserve segment state.
  - Reject invalid import JSON.

- `qtIDM_sparse_file_writer_tests`
  - Create sparse target file.
  - Write data at multiple offsets.
  - Verify file size.
  - Reject out-of-range writes.
  - Reject writes before open.

- `qtIDM_site_grabber_tests`
  - Crawl same-origin file links.
  - Respect crawl depth.
  - Create `DownloadRequest` entries.
  - Report fetch errors.
  - Save JavaScript-rendered DOM.
  - Discover dynamic `href`, `src`, and `srcset` resources.
  - Fall back to static fetching when the renderer fails.

- `browser_interception` (Node VM harness, both extensions)
  - Stop a download-link click before the browser makes a request; keep ordinary page links untouched.
  - Forward a click intent to the native host without touching the download manager.
  - Firefox: cancel a `Content-Disposition: attachment` response and forward it; assert that no download item was created.
  - Firefox: replay a refused pre-download request into the browser and do not cancel the replay.
  - Ignore `onCreated` while the opt-in fallback is off (default).
  - Intercept exactly once at launch, after a restart, and for duplicate events in one task.
  - Clean up Chrome and Firefox items with their own correct call sequences.

- `qtIDM_chrome_extension_e2e_tests`
  - Load the MV3 extension into Chrome for Testing or Chromium.
  - Trigger and intercept a real browser download.
  - Verify cookie, referrer, and User-Agent forwarding through native messaging.

- `qtIDM_firefox_extension_e2e_tests`
  - Load the MV2 extension temporarily with `web-ext`.
  - Trigger and intercept a real browser download.
  - Verify cookie, referrer, and User-Agent forwarding through native messaging.

- `qtIDM_scheduler_tests`
  - Persist future queue.
  - Reload queued requests.
  - Preserve URL and segment count.
  - Persist named-queue concurrency and enabled state.
  - Prevent paused queues from dispatching and resume them on enable.
  - Assign stable schedule IDs and edit, reorder, and remove pending entries.
  - Hold new work while the active connection is metered.

- `qtIDM_archive_extractor_tests`
  - Recognize supported archive suffixes.
  - Reject traversal, absolute-path, and symbolic-link entries.
  - Extract a real archive when 7-Zip is available.

- `qtIDM_credential_vault_tests`
  - Derive stable, opaque credential keys.
  - Pass secrets over standard input rather than command-line arguments.
  - Store, retrieve, and clear credentials with a controlled Secret Service helper.

- `qtIDM_metered_network_tests`
  - Map NetworkManager metered-state values to policy state.

- `qtIDM_social_media_extractor_tests`
  - Recognize supported social hosts (including YouTube and Bilibili `/en` path normalization).
  - Parse direct and combined video+audio formats and HTTP headers from yt-dlp metadata.
  - Reject metadata explicitly marked as DRM-protected.

- `qtIDM_update_checker_tests`
  - Compare application and external-tool versions against release metadata.
  - Parse upstream release responses for qtIDM, `yt-dlp`, and Deno.

- `qtIDM_browser_interception_tests`
  - Exercise Chrome and Firefox content bridge and background orchestration in Node VM harnesses.
  - Forward a new download once, then cancel and erase the browser item before qtIDM is asked.
  - Ignore the download history that Chrome replays through `downloads.onCreated` at launch.
  - Ignore items from a previous browser run after `storage.session` is cleared, and still intercept a new download.
  - Ignore a redelivered event after a worker restart, and collapse duplicate events queued in one task.
  - Give a refused download back to the browser without intercepting the replay.
  - Leave the browser download untouched when the native host is unavailable.
  - Leave excluded hosts and excluded URL patterns to the browser, and ignore unsupported schemes.
  - Ignore a restored record that still carries its stop reason (`error`), even when `state` is absent.
  - Chrome regression: replayed download records after a browser restart never reach qtIDM, and a new download does.
  - Firefox: erase a cancelled entry again while `downloads.search` still reports it, and never call `removeFile()`.
  - Ignore a restored record that still carries its stop reason (`error`), even when `state` is absent.
  - Chrome regression: replayed download records after a restart never reach qtIDM, and a new download does.
  - Firefox: erase a cancelled entry again while `downloads.search` still reports it, and never call `removeFile()`.
  - Verify `blob:` / `URL.createObjectURL` interception, open/closed/Declarative Shadow DOM traversal and strict-CSP fallback, React/Vue/Preact/Svelte/Angular component state sniffing, cross-origin iframe `postMessage` bridging and frame-scoped blob refresh, and ServiceWorker `ReadableStream` chunk pulling.

- `qtIDM_automation_tests`
  - List downloads and queues as JSON, including unknown sizes as `null`.
  - Always report the `Main` queue, even on a scheduler that has never seen one.
  - Pause active downloads and skip inactive, unknown and media ids with a reason.
  - Start resumable downloads, force `Start now`, and refuse a duplicate queue entry.
  - Remove entries while keeping files; delete entries together with the file and `.part`.
  - Route media jobs through the supplied handler and fall back to the engine without one.
  - Start, stop and reject unknown queues.
  - Dispatch named verbs and reject an unknown verb.
  - Write `ipc.json` with an owner-only token, rotate it per start, publish the channel name and remove the file on exit.

- `qtIDM_paths_tests`
  - Use the fixed project directory for the default locations.
  - Redirect the database, log and config directories under a data-directory override.
  - Derive a stable instance suffix that differs between directories.
  - Restore the default locations when the override is cleared.

- `qtIDM_packaging_metadata_tests`
  - Validate `.desktop` launch metadata.
  - Validate Chrome native messaging manifest JSON.
  - Validate Firefox native messaging manifest JSON.
  - Validate browser extension manifest JSON.
  - Require the Debian `install` list to name every installed binary, `qtidm-cli` included.
  - Require the AppImage `AppRun` to expose the bundled CLI.
  - Require the RPM spec and Arch `PKGBUILD` to track the project version and ship every binary.

- Browser packaging workflow
  - Exercise development and release orchestration with local signing-service test doubles.
  - Lint and build unsigned development packages on every CI run.
  - Derive the Chrome extension ID from the protected release key.
  - Reject a configured Chrome ID that does not match the key.
  - Require an AMO-signed XPI for tagged releases.
  - Verify signed CRX/XPI files are present in Debian, AppImage, and Flatpak artifacts.
  - Verify the Debian package installs the external Google Chrome descriptor.

- `qtIDM_zip_preview_tests`
  - Parse classic ZIP central directory.
  - Parse ZIP64 entry sizes.
  - Parse ZIP64 EOCD count and offset.
  - Parse 70,000-entry ZIP64 archive.
  - Reject missing EOCD.
  - Reject missing ZIP64 locator.
  - Reject invalid central directory offset.

- `qtIDM_downloader_integration_tests`
  - Start local Python HTTP fixture server.
  - Complete segmented range download.
  - Verify downloaded bytes.
  - Fall back on non-range server.
  - Complete basic-auth download.
  - Reject resume when remote size changes.
  - Pause active transfer.
  - Cancel active transfer.

- `qtIDM_media_downloader_tests`
  - Recognize HLS and MPEG-DASH manifest URLs.
  - Download and mux separate DASH audio/video tracks with FFmpeg.
  - Detect explicit Widevine, PlayReady, FairPlay, and SAMPLE-AES manifests.

- `qtIDM_hls_parser_tests`
  - Parse HLS master playlists, variant bandwidth/codec selection, media segments, `EXT-X-MAP` initialization segments, `EXT-X-BYTERANGE`, AES-128 `EXT-X-KEY` entries, and DRM refusal.

- `qtIDM_hls_downloader_tests`
  - Download multi-threaded HLS segments concurrently against a local HTTP server, decrypt AES-128 segments, persist/resume partial segment sets, and remux cleanly into the final container.

- `qtIDM_crash_injection_tests`
  - Terminate an active segmented worker process with `SIGKILL` and verify byte-exact recovery from durable SQLite checkpoints.

- `qtIDM_sw_stream_tests`
  - Stream 32 KiB base64 chunks through `SwStreamSessionManager` into `SparseFileWriter` for both known-length and unknown-length transfers.
  - Enforce filename sanitization, collision-safe numbering, sequence/offset validation, strict base64 decoding, concurrency caps, and `.qtidm-part` cleanup on abort.

- `qtIDM_segment_planner_tests`
  - Verify 4 KiB page-aligned initial segment layout, dynamic range splitting, two-phase range locking (`claim` / `commit`), and EWMA TTFB-guided preemption of stalled pending connections.

- `qtIDM_network_resilience_tests`
  - Verify `MediaFireAdapter`, `GoogleDriveAdapter` (virus-scan confirmation form + OAuth 2.0 `refresh_token`), and `GoFileAdapter` (`api.gofile.io` token re-query).
  - Verify SQLite persistence and subdomain specificity for `domain_rules` and `DownloadRecord` `refreshTarget` round-trips.
  - Verify 64-byte magic-byte format sniffing and semantic file naming (including ZIP container preservation for `.docx`).
  - Verify Chrome/Firefox OpenSSL TLS cipher profiles and strict browser HTTP header ordering.
  - Exercise live local HTTP recovery for MediaFire repair redirects, Google Drive HTML virus-scan prompts, magic-byte renaming, header camouflage, and `DownloadScheduler` per-domain concurrency caps.

- `qtIDM_main_window_tests`
  - Synchronize status and progress updates between the download table and details pane.
  - Restore hidden or minimized-maximized windows on system tray activation.
  - Verify updated download table columns, hidden-URL search/copy, dynamic column resizing, and elided-cell tooltips.
  - Re-queue only the transfers that were mid-flight when the process stopped.
  - Claim only media downloads for automation control, and refuse to resume a finished one.

- `qtIDM_performance_smoke_tests`
  - Seed 10,000 persisted downloads.
  - Verify list/load path remains under budget.

Run:

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build
ctest --test-dir build --output-on-failure
```

## Manual / Integration Cases

- Main window opens and restores persisted history.
- Add URL dialog accepts URL, path, category, segments, proxy, auth, speed limit, and schedule time.
- Start resumes selected persisted download.
- Pause preserves segment offsets.
- Stop cancels active segment transfers.
- Delete removes selected history row and persisted record.
- Segments details tab updates while downloading.
- Tray menu opens app, adds URL, and quits.
- System theme change updates light/dark stylesheet through portal D-Bus.
- Single-instance D-Bus forwards URL to existing process.
- D-Bus automation lists, pauses, resumes, removes and deletes downloads, and starts or holds a queue.
- `qtidm-cli` mirrors each D-Bus verb, prints the same JSON with `--json`, and exits `1` on an error answer.
- `qtidm-cli --data DIR` reaches a portable instance whose `ipc.json` publishes a suffixed bus name.
- A portable copy (`--data DIR`) runs beside an installed instance; each keeps its own database, log and D-Bus name.
- A transfer interrupted by a crash resumes automatically on the next start, honoring queue limits and metered policy.
- HLS/DASH and social-media jobs pause, resume and delete through the automation verbs.
- Chrome extension context-menu link capture sends URL, cookie, referrer, and user-agent.
- Firefox extension context-menu link capture sends URL, cookie, referrer, and user-agent.
- HTTPS download completes.
- FTP download completes.
- Speed limit caps transfer rate.
- Proxy URL routes transfer.
- Username/password authentication is applied.
- Site grabber saves a representative JavaScript-rendered application and queues its dynamic resources.
- ZIP preview shows classic ZIP entries.
- ZIP preview shows ZIP64 entries over 4 GiB.
- Import restores exported history.
- Scheduler dispatches due queued download.
- Scheduler edits, reorders, and removes pending entries.
- Scheduler persists per-queue concurrency and pause/resume state.
- Metered-policy modes hold new transfers or pause and resume active transfers.
- Vault credentials store and load through the desktop Secret Service without appearing in persisted request JSON.
- Successful supported archives extract automatically and unsafe archive members are rejected.
- Supported social-site URLs expose selectable non-DRM formats through yt-dlp.
- `.deb` installs, launches, and removes cleanly, and includes `/usr/bin/qtidm-cli` (tested on amd64 and arm64).
- AppImage runs on a clean supported distribution, and the bundled CLI runs when the image is invoked as `qtidm-cli` (tested on amd64 and arm64).
- Flatpak bundle installs, launches, has network/session-bus access, and reaches `qtidm-cli` through `flatpak run --command=qtidm-cli` (tested on amd64 and arm64).
- RPM installs, launches, and removes cleanly on Fedora, and includes `qtidm-cli` (tested on amd64 and arm64).
- Arch package installs, launches, and removes cleanly, as `.pkg.tar.zst` or `.pkg.tar.xz` (tested on amd64 and arm64).
- GitHub tag `vX.Y.Z` matching `CMakeLists.txt` publishes release assets.
- GitHub mismatched tag/version fails release workflow.

## GitHub Actions Flow

The workflow `.github/workflows/build-release.yml` runs:

1. `build-test`: Linux dependencies, CMake configure and build, CTest suite, packaging metadata validation, browser extension E2E, performance smoke, signed browser packages and changelog preparation.
2. `package-deb-appimage-flatpak`: Matrix across `amd64` (`ubuntu-24.04`) and `arm64` (`ubuntu-24.04-arm`) building and smoke-testing Debian packages, AppImages, and Flatpak bundles.
3. `package-rpm`: Matrix across `amd64` and `arm64` in Fedora 40 containers building and smoke-testing RPM packages.
4. `package-arch`: Matrix across `amd64` and `arm64` in Arch Linux containers building and smoke-testing Arch packages.
5. `publish-release`: Consolidates all package artifacts and publishes the GitHub Release with body generated from changelog.
