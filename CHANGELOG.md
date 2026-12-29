# Changelog

All notable changes to `gas-app-framework` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-28

### Fixed
- **`ui-helpers.js` / `UiHelpers.html` (`overlayScrollbar`):** Cached `_rootEl` during `init()` so `updateThumb()` and `_isPointerInside()` always reference the component root (`.table-scroll-wrap`) instead of Alpine's dynamic `this.$el`. Switched thumb sizing/positioning to percentage CSS variables (`--fw-thumb-top`, `--fw-thumb-h`) with `MutationObserver` + `window.resize` + `requestAnimationFrame` throttling, horizontal scrollbar height inset (`hBarH`), and cached `_trackH` in `startDrag()`.
- **`ui-helpers.js` / `UiHelpers.html` (`gasRpc`):** Added `fw:rpc-activity` `CustomEvent` emission tracking active/queued RPC counts and active function names.
- **`ui-styles.css` / `UiStyles.html`:** Added `.overlay-scrollbar-track.is-pct-positioned > .overlay-scrollbar-thumb` percentage positioning rules, `overflow: hidden` on `.table-scroll-wrap` / `.overlay-scrollbar-track`, `box-sizing: border-box` and `min-height: 24px` on overlay thumbs, and `position: relative; z-index: 2` on `.fw-pagination`.

## [2.0.0] - 2026-12-26

### Changed
- **WCAG 2.1 AA by default:** Tuned default soft tinted-chrome tokens (`8%` light / `14%` dark `--chrome-bg`, `12%` / `18%` `--pill-bg`), dark-mode bright-accent ink (`#0b0c0e`), and `--input-border-dark` (`#727782`) across all 13 Open Color presets. Upgraded `getContrastColor()` from YIQ to exact WCAG relative luminance.
- **Viewport-locked app shells:** Both `.topnav-shell` and `.app-shell` lock `html` and scroll strictly inside their main pane (`.topnav-main` / `.workspace-body`).
- **Auto-hide overlay scrollbars with reserved padding:** Hardened `.overlay-scroll-track` / `.overlay-scroll-thumb` and `overlayScrollbar()` with edge-to-edge rows, reserved right padding, dynamic sticky `<thead>` offset, and arrowless `::-webkit-scrollbar` fallback (`prefers-contrast: more` override included).
- **Modern skeleton loading state:** Replaced stacked spinner + bottom sweep bar on `.pane-loader` with shimmer skeleton rows and a compact floating status pill (`.fw-loading-page` + `.fw-loading-dots`).

### Added
- **Opt-in theme modes:** `data-contrast="high"` (plus `prefers-contrast: more` when `contrast === 'auto'`) and `data-shape="crisp"`, wired into `createThemeController()` (`defaultContrast`, `setContrast`, `defaultShape`, `setShape`).
- **Top-bar portal shell:** Enhanced `.topnav-shell` (`.topnav-header` with `.is-tinted`/`.is-dark`/`.is-brand`/`.is-brand-solid`, `.topnav-inner.is-centered`, `.fw-topbar-nav`, `.fw-topbar-btn`, `.fw-nav-badge`) plus auto-bootstrapped `initTopnav()`.
- **Reusable form & workflow components:** `fieldset.fw-section-card`, `.fw-form-grid`, `.fw-choice-card`, `.fw-choice-grid` + `.fw-choice-tile`, `.fw-radio-pills` (+ `.is-wrapped`), `.fw-swatch-dot`, `.fw-qty-stepper` (+ `initQtySteppers()`), `.fw-action-dock`, `dialog.fw-dialog-xl` / `.fw-dialog-preview`, `.badge.is-solid`, `.toast-stack.is-top`, and extended `.fw-file-chip`.
- **Calendar Date Picker:** `.fw-datepicker` / `.fw-calendar`, `initDatePicker(targetEl, options)`, and `addBusinessDays(baseDate, count, options)`.
- **Neutral section nav accent:** `data-nav-accent="neutral"` across `.nav-group-section` and `.fw-menu-item`.
- **Versioning markers:** `window.FW_VERSION` and `DriveJsonEngine.VERSION`.

### Fixed
- **`DriveJsonEngine.js`:** Added `isTrashed()` guards across manifest/cache/snapshot read and trash paths and switched `append_entry` to `const arr`.
- **`ui-helpers.js` / `UiHelpers.html`:** Fixed `initExpandingGroups()` room math with `getSiblingNaturalWidth()` so `flex: 1` left siblings don't block `.fw-search-expand` from expanding on hover.
- **`ui-styles.css` / `UiStyles.html`:** Kept active `.fw-topbar-btn` / `.topnav-tab` at `font-weight: 600` (no horizontal shift), inset clipped focus rings (`outline-offset: -2px`), moved dark topbar control overrides into `@layer fw-components`, hid collapsed `.fw-profile-pill` labels below `900px`, and added `:where(.fw-switch input:disabled)`.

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
