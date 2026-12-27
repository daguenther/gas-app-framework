# Changelog

All notable changes to `gas-app-framework` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-26

### Changed
- **Removed all vendored third-party runtime code** (`src/vendor/alpine.min.js`, `gas/VendorAlpine.html`, and `web/alpine.min.js`). Removing Alpine.js also removes the `@vue/shared` and `@vue/reactivity` code that Alpine bundles — the repository and release archives now ship 100% first-party code.
- **Added opt-in `scripts/fetch-alpine.js` (`npm run fetch:alpine`)** so developers who want Alpine.js locally (for offline web apps or GAS `HtmlService`) can download it directly from the official jsDelivr release into gitignored `web/alpine.min.js` and `gas/VendorAlpine.html`.
- Updated `README.md`, starters, `.gitignore`, `.claspignore`, `scripts/build.js`, and `THIRD_PARTY_NOTICES.md` to reflect CDN and `fetch:alpine` opt-in setup.

## [1.0.0] - 2026-12-26

### Added
- **Dual-target packaging from a single source (`src/`)** built via `scripts/build.js`:
  - `gas/`: Drop-in Google Apps Script / `clasp` files (`DriveJsonEngine.js`, `UiStyles.html`, `UiHelpers.html`, `VendorAlpine.html`).
  - `web/`: Standalone plain web files (`ui-styles.css`, `ui-helpers.js`, `alpine.min.js`) requiring no Apps Script runtime.
- **`DriveJsonEngine.js` (GAS JSON Database Engine)**:
  - Multi-partition immutable Drive JSON snapshots (`manifest.json` atomic pointer swap, Trash retention, rollback, and automatic `.json.gz` compression).
  - Shared Drive root (`0A...`) adapter and configurable `nested` / `under_db` partition layouts.
  - L1 `ScriptCache` acceleration (450 KB ceiling, chunked 90 KB × 5, automatic Gzip + Base64 encoding, and Drive overflow for View Cache).
  - Sharded `ScriptProperties` delta overlay with 9 KB per-key overflow safety, quota fallback, copy-on-write delta reduction, and automatic compaction.
  - Atomic scoped sequences (`nextSequence()`), optimistic concurrency checks, 3-way JSON merge (`threeWayMerge()` / `mergeDomainSnapshot()`), per-domain version vectors, and coalesced single-flight refreshes (`runCoalescedRefresh()`).
- **Soft Tinted Chrome Design System (`ui-styles.css` / `UiStyles.html`)**:
  - Cascade-layered (`@layer fw-tokens, fw-base, fw-layout, fw-components, fw-utilities`) design system with zero runtime dependencies.
  - Dynamic single-input accent theming (`--accent`, `data-accent`, `data-theme-mode="neutral"`), OS-synced Light/Dark mode, and Comfortable/Compact density modes.
  - Native `<dialog>` frameless tinted-band modals, `[popover]` anchored menus, collapsible sidebar with rail tooltips, integrated table toolbars, split pills, combobox multi-select, dropzone, sortable lists, progress bars, stepper, split panes, and tinted notification toasts.
- **UI & RPC Helpers (`ui-helpers.js` / `UiHelpers.html`)**:
  - Zero-boilerplate auto-bootstrap (`_fwAutoBootstrap()`) with debounced `MutationObserver`.
  - Config-driven builders (`createDataTable`, `createKpiStrip`, `createProgressList`, `createAccordion`, `createStepper`, `createSplitPane`, `openQuickEditPopover`, `openActionMenu`, `createFormDialog`, `createToaster`).
  - Client utilities (`createThemeController`, `createTableView`, `createPersistentCache`, `createSaveQueue`, `createCrossTabSync`, `createHashRouter`, `createVersionPoller`, `uiUtils`).
  - GAS RPC helpers (`gasRpc`, `gasRpcWithRetry`, `createRpcClient`) with concurrency throttling and jittered retries.
- **Opt-in bundled Alpine.js v3.17.6** (`gas/VendorAlpine.html` and `web/alpine.min.js`) with MIT notices in `THIRD_PARTY_NOTICES.md`. (Removed from the repo in `v1.0.1` in favor of CDN / `npm run fetch:alpine`.)
- **Interactive Preview (`examples/preview.html`)**, copy-paste starters (`examples/gas-starter/`, `examples/web-starter/`), unit tests (`test/TestFrameworkEngine.js`, 23 tests), and service-call benchmark (`test/BenchFrameworkEngine.js`).
