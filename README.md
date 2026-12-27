# gas-app-framework

[![Version](https://img.shields.io/badge/version-1.0.1-blue)](https://github.com/daguenther/gas-app-framework/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)

A reusable, zero-dependency app framework for building fast, modern **Google Apps Script (GAS)** web apps and **standalone plain HTML/CSS/JS** apps — **no TypeScript, React, or bundler required**.

Both targets are built from a single source in `src/` so the design system, components, and helpers stay identical whether you run inside Apps Script `HtmlService` or on any static host / backend:

- **`gas/` (With Google Apps Script):** Drop-in files for `clasp`-managed projects — includes `DriveJsonEngine.js` (partitioned Drive JSON database with `ScriptCache` L1, `ScriptProperties` deltas, gzip, atomic sequences, and 3-way merge), `UiStyles.html`, and `UiHelpers.html`.
- **`web/` (Without Google Apps Script):** Plain `ui-styles.css` and `ui-helpers.js` — drop into any HTML page, static site, Flask/Django/Express/Rails app, or prototype with zero Apps Script dependencies.

This repository ships **zero third-party runtime code** (no vendored Alpine.js or Vue reactivity). If you want Alpine.js, see [Optional Alpine.js](#optional-alpinejs) below.

---

## The Problem This Solves

Building internal tools and data-heavy web apps on **Google Apps Script (GAS)** — or lightweight standalone HTML pages — usually forces an awkward choice between brittle DIY code and heavy frontend build pipelines:

- **Google Sheets struggle as a multi-user app database:** Concurrent saves collide, slow reads/writes hold `ScriptLock` too long, there is no atomic snapshot swap or rollback, and partitioning by year/cohort/team gets messy.
- **Apps Script storage limits bite early:** `ScriptProperties` limits each key to ~9 KB (with tight total quota), and `CacheService` limits each key to 100 KB and evicts unpredictably.
- **`HtmlService` doesn't love heavy toolchains:** Setting up React, TypeScript, Vite, or Mantine just to get clean dark mode, modals, popovers, data tables, and toasts adds build complexity that many small teams and solo builders don't want to maintain.
- **UI drift across GAS and non-GAS apps:** Maintaining separate styles/helpers for Apps Script tools and plain static/backend web apps doubles the work.

`gas-app-framework` solves both halves with **one zero-dependency codebase**:
1. **`DriveJsonEngine.js` (GAS)** turns Google Drive JSON files into a fast, partitioned, versioned document store with automatic gzip, L1 `ScriptCache` chunking, sharded `ScriptProperties` deltas (with overflow/quota fallback), brief manifest-swap locking, atomic sequences, and 3-way merge.
2. **`ui-styles.css` + `ui-helpers.js` (GAS & Web)** deliver a cohesive, cascade-layered (`@layer`) design system and auto-bootstrapping UI builders that run straight in the browser with no bundler or framework lock-in.

---

## Choose Your Setup

| Capability | With Google Apps Script (`gas/`) | Without GAS — Standalone Web (`web/`) |
| --- | --- | --- |
| **Files to copy** | `gas/DriveJsonEngine.js`, `gas/UiStyles.html`, `gas/UiHelpers.html` | `web/ui-styles.css`, `web/ui-helpers.js` |
| **How to include** | `<?!= includeHtml('gas/UiStyles'); ?>` & `<?!= includeHtml('gas/UiHelpers'); ?>` | `<link rel="stylesheet" href="web/ui-styles.css">` & `<script src="web/ui-helpers.js"></script>` |
| **Design system (`@layer`, dark mode, accent theming, `<dialog>`, `[popover]`, toasts)** | Included | Included |
| **Config-driven UI builders (`createDataTable`, `createKpiStrip`, `createFormDialog`, etc.)** | Included | Included |
| **Client utilities (`createThemeController`, `createTableView`, `createPersistentCache`, `createSaveQueue`, `createCrossTabSync`, `createHashRouter`, `createVersionPoller`, `uiUtils`)** | Included | Included (pass any `fetchVersions` function to `createVersionPoller`) |
| **Alpine.js (optional, not vendored)** | Run `npm run fetch:alpine` to generate local `gas/VendorAlpine.html` | Official CDN `<script defer>` tag or `npm run fetch:alpine` |
| **Drive JSON Database (`DriveJsonEngine.js`)** | Included | Not applicable (GAS-only) |
| **`gasRpc()` / `gasRpcWithRetry()` / `createRpcClient()`** | Included (`google.script.run` wrapper) | Unused (safely rejects if called without `google.script.run`) |

---

## Repository Structure

```text
gas-app-framework/
├── src/                        # Single source of truth
│   ├── DriveJsonEngine.js      # GAS JSON database engine
│   ├── ui-styles.css           # Cascade-layered CSS design system
│   └── ui-helpers.js           # Client UI & RPC helpers (auto-bootstrapping)
├── gas/                        # Build output: Google Apps Script / clasp target
│   ├── DriveJsonEngine.js
│   ├── UiStyles.html
│   └── UiHelpers.html
├── web/                        # Build output: Standalone / non-GAS target
│   ├── ui-styles.css
│   └── ui-helpers.js
├── examples/
│   ├── preview.html            # Zero-server interactive component preview
│   ├── gas-starter/            # Minimal clasp starter (Code.gs, Index.html, appsscript.json)
│   └── web-starter/            # Minimal standalone HTML starter
├── scripts/
│   ├── build.js                # Zero-dependency builder (supports --check)
│   └── fetch-alpine.js         # Opt-in Alpine.js downloader (writes gitignored local files)
├── test/
│   ├── TestFrameworkEngine.js  # 23 unit tests (DriveJsonEngine + createTableView)
│   └── BenchFrameworkEngine.js # Service-call & latency benchmark
├── VERSION                     # Semantic version string (1.0.1)
├── CHANGELOG.md                # Release history
├── LICENSE                     # MIT License
└── THIRD_PARTY_NOTICES.md      # Zero-vendored-code statement + optional Alpine/Vue license links
```

---

## Quick Start A: With Google Apps Script (`gas/`)

### 1. Grab the GAS files
Download `gas-app-framework-gas-v1.0.1.zip` from the [Releases](https://github.com/daguenther/gas-app-framework/releases) page (or copy the `gas/` directory from this repo) into your `clasp` project.

If you use `.claspignore`, allowlist the files you deploy:

```text
**/**
!appsscript.json
!Code.gs
!Index.html
!gas/DriveJsonEngine.js
!gas/UiStyles.html
!gas/UiHelpers.html
# Uncomment if you ran `npm run fetch:alpine` locally:
# !gas/VendorAlpine.html
```

> **Tip:** You don't need Alpine.js at all for vanilla-JS apps. If you want it inside GAS `HtmlService`, run `npm run fetch:alpine` to download it directly from jsDelivr into gitignored `gas/VendorAlpine.html`.

### 2. Backend (`Code.gs`)

```javascript
const AppDb = DriveJsonEngine.create({
  folderName: '_MY_APP_DB',
  defaultPartition: 'default',
  retentionCount: 3
});

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('My GAS App')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function includeHtml(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function listTasks() {
  return AppDb.collection('tasks', 'items', { pkField: 'id' }).query({ sortBy: 'id' });
}
```

### 3. Frontend (`Index.html`)

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <base target="_top">
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <?!= includeHtml('gas/UiStyles'); ?>
  <!-- Optional app stylesheet overrides @layer fw-* cleanly -->
  <!-- <?!= includeHtml('Stylesheet'); ?> -->
</head>
<body>
  <div id="kpi-mount"></div>
  <div id="table-mount"></div>

  <!-- Shared native confirmation dialog -->
  <dialog id="fw-confirm-dialog" class="fw-dialog fw-dialog-sm" closedby="any" aria-labelledby="fw-confirm-title">
    <h2 id="fw-confirm-title" class="fw-dialog-header" data-role="title">Confirm Action</h2>
    <div class="fw-dialog-body" data-role="message"></div>
    <form method="dialog" class="fw-dialog-footer">
      <button type="submit" class="btn btn-light" value="cancel" data-role="cancel">Cancel</button>
      <button type="submit" class="btn btn-primary" value="confirm" data-role="confirm">Confirm</button>
    </form>
  </dialog>

  <div id="toast-stack" class="toast-stack" aria-live="polite"></div>

  <?!= includeHtml('gas/UiHelpers'); ?>
  <!-- Optional: run `npm run fetch:alpine` to generate gas/VendorAlpine.html locally -->
  <!-- <?!= includeHtml('gas/VendorAlpine'); ?> -->
  <script>
    const toast = createToaster('#toast-stack');
    const table = createDataTable('#table-mount', {
      caption: 'Tasks',
      rowKey: 'id',
      rows: [],
      columns: [
        { key: 'id', label: 'ID', sortable: true },
        { key: 'title', label: 'Title', sortable: true },
        { key: 'status', label: 'Status', sortable: true }
      ],
      search: { placeholder: 'Search...' },
      pagination: { pageSize: 25 }
    });

    gasRpc('listTasks')
      .then((rows) => table.setRows(rows))
      .catch((err) => toast.error(err.message, 'Load failed'));
  </script>
</body>
</html>
```

See the complete starter in [`examples/gas-starter/`](examples/gas-starter/).

> **GAS-safe Node test files:** If you keep local Node test scripts inside a `clasp` repo, either exclude `test/**` in `.claspignore` or guard entrypoints with `if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module)` so Apps Script never throws `ReferenceError: require is not defined`.

---

## Quick Start B: Without Google Apps Script (`web/`)

### 1. Grab the standalone web files
Download `gas-app-framework-web-v1.0.1.zip` from the [Releases](https://github.com/daguenther/gas-app-framework/releases) page (or copy the `web/` directory) into your static assets folder.

### 2. Drop into any HTML page

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>My Web App</title>
  <link rel="stylesheet" href="web/ui-styles.css">
  <!-- Optional app stylesheet overrides @layer fw-* cleanly -->
  <!-- <link rel="stylesheet" href="app.css"> -->
</head>
<body>
  <div class="app-shell">
    <header class="workspace-topbar">
      <strong>My Web App</strong>
      <button type="button" class="btn btn-primary" id="add-btn">New Task</button>
    </header>
    <main class="workspace-body">
      <div id="kpi-mount"></div>
      <div id="table-mount" style="margin-top: 16px;"></div>
    </main>
  </div>

  <div id="toast-stack" class="toast-stack" aria-live="polite"></div>

  <script src="web/ui-helpers.js"></script>
  <!-- Optional: Alpine.js from official CDN (or run `npm run fetch:alpine` for local web/alpine.min.js) -->
  <!-- <script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.x.x/dist/cdn.min.js"></script> -->
  <script>
    const theme = createThemeController({ defaultScheme: 'auto', defaultAccent: 'blue' });
    theme.apply();

    const toast = createToaster('#toast-stack');
    const tasks = [
      { id: 'TSK-0001', title: 'Review layout', status: 'open' },
      { id: 'TSK-0002', title: 'Connect REST API', status: 'done' }
    ];

    const table = createDataTable('#table-mount', {
      caption: 'Tasks',
      rowKey: 'id',
      rows: tasks,
      columns: [
        { key: 'id', label: 'ID', sortable: true },
        { key: 'title', label: 'Title', sortable: true },
        { key: 'status', label: 'Status', sortable: true }
      ],
      filters: { key: 'status', tabs: ['all', 'open', 'done'] },
      search: { placeholder: 'Search...' },
      pagination: { pageSize: 25 }
    });

    createKpiStrip('#kpi-mount', [
      { label: 'Total Tasks', value: tasks.length },
      { label: 'Open', value: tasks.filter((t) => t.status === 'open').length }
    ]);

    const dlg = createFormDialog('task-dialog', {
      title: 'New Task',
      fields: [
        { name: 'title', label: 'Title', required: true },
        { name: 'status', label: 'Status', type: 'select', options: ['open', 'done'], defaultValue: 'open' }
      ],
      onSave: (values) => {
        tasks.push({ id: 'TSK-' + String(tasks.length + 1).padStart(4, '0'), title: values.title, status: values.status });
        table.setRows(tasks);
        toast.success('Task added.', 'Saved');
      }
    });

    document.getElementById('add-btn').addEventListener('click', () => dlg.open());
  </script>
</body>
</html>
```

### Connecting to a non-GAS backend
Use `fetch()` normally for CRUD operations. All framework UI builders return handles with `setRows()` / `setItems()` so live updates plug straight in, and `createVersionPoller()` accepts any async `fetchVersions` function:

```javascript
const poller = createVersionPoller({
  intervalMs: 30000,
  idleTimeoutMs: 5 * 60 * 1000,
  fetchVersions: () => fetch('/api/versions').then((r) => r.json()),
  onStale: () => toast.info('New updates are available.', 'Refresh')
});
poller.start();
```

See the complete starter in [`examples/web-starter/index.html`](examples/web-starter/index.html).

---

## Database Engine (`gas/DriveJsonEngine.js`, GAS only)

Built for high-concurrency Google Apps Script Web Apps and scheduled sync pipelines:

1. **Drive JSON Base Snapshots (`*.json` / `*.json.gz` + `manifest.json`)**
   - Immutable timestamped snapshot files with automatic Trash retention, instant `rollbackDomainSnapshot()`, and automatic Gzip compression at or above `gzipThresholdBytes` (default `100 KB`).
   - Supports **Shared Drive root IDs** (`0A...`) automatically via `utils.createSharedDriveRootAdapter()`, plus configurable `partitionLayout: 'nested'` (default) or `'under_db'`.
2. **L1 `ScriptCache` Acceleration (450 KB ceiling + Automatic Gzip)**
   - Chunks serialized snapshots (`90 KB × 5`) with automatic Gzip + Base64 (`GZ:`) encoding at or above `l1GzipThresholdBytes` (default `300 KB`). Payloads still exceeding `maxL1Bytes` bypass L1 cleanly and purge stale keys; View Cache overflow writes `.json.gz` files to Drive.
   - Set `enableCacheLogs: false` in `DriveJsonEngine.create()` to silence cache hit/miss logs.
3. **Sharded `ScriptProperties` Delta Overlay & Auto-Compaction**
   - Small live edits append via `appendDomainDelta()` with automatic 9 KB per-key overflow safety (spilling to overflow slots or promoting directly to a Drive snapshot if a batch exceeds 8,200 bytes) and quota fallback.
4. **Lock Discipline & Concurrency**
   - `writeDomainSnapshot()` writes the Drive file *first*, acquiring `ScriptLock` **only** for the brief `manifest.json` pointer swap. Pass `{ expectedUpdatedAt, forceOverwrite }` for optimistic concurrency checks (`err.code === 'CONFLICT'`).
   - `mergeDomainSnapshot()` / `DriveJsonEngine.threeWayMerge()` merges concurrent disjoint edits, keyed arrays, and sets without dropping writes.
   - `runCoalescedRefresh()` claims a `ScriptCache` lease + cooldown under a brief lock, then releases the lock before running `refreshFn()`.
5. **Atomic Sequences & Generic Delta Ops**
   - `nextSequence(name, { scope, prefix, padLength })` allocates collision-free sequential IDs under a brief `ScriptLock`, resetting automatically when `scope` changes.
   - Built-in delta ops: `set_field`, `upsert_item`, `patch_item`, `patch_many`, `delete_item`, `append_entry`, `increment_fields` (`roundFields`, `createIfMissing`, `addToSet`), and `replace_table`.

```javascript
const AppDb = DriveJsonEngine.create({
  folderName: '_MY_APP_DB',
  rootFolderId: '0A...',       // Optional: Shared Drive root or parent folder ID
  partitionLayout: 'under_db', // Optional: '_MY_APP_DB/<partition>/'
  defaultPartition: 'global',
  retentionCount: 3,
  defaultActor: 'anonymous'
});

const seq = AppDb.nextSequence('ticket_id', {
  scope: '20261226',
  prefix: 'TKT-20261226-',
  padLength: 4
}); // -> { value: 1, scope: '20261226', formatted: 'TKT-20261226-0001' }

const tasks = AppDb.collection('tasks', 'items', { pkField: 'id', partition: 'global' });
tasks.upsert({ id: seq.formatted, title: 'Review PR', status: 'open', priority: 1 });
tasks.patchMany([seq.formatted], { status: 'done' });
tasks.increment('stats_2026', { jobs: 1, cost: 4.55 }, {
  roundFields: ['cost'],
  addToSet: { uniqueUsers: 'ada@example.com' },
  createIfMissing: { id: 'stats_2026', jobs: 0, cost: 0, uniqueUsers: [] }
});

const openTasks = tasks.query({ where: { status: 'open' }, sortBy: 'priority', limit: 20 });
```

---

## Design System & UI Helpers

### Visual Philosophy: Soft Tinted Chrome
- **Comfortable Proportions:** `14px` base & table text, uniform `38px` controls (`32px` in `data-density="compact"`), `8px` container radii, `56px` topbar, `268px` collapsible sidebar, and `22px` bold modal titles.
- **Cascade-Layered (`@layer`):** All framework styles live in `@layer fw-tokens, fw-base, fw-layout, fw-components, fw-utilities;` so host stylesheets override cleanly without `!important`.
- **Single-Input Dynamic Accent Theming:** Set `--accent` (any hex), `data-accent="blue|indigo|violet|grape|pink|red|orange|amber|yellow|lime|green|teal|cyan"`, or `data-theme-mode="neutral"` on `:root` or any scoped panel/modal. CSS `color-mix(in srgb, ...)` computes `--chrome-bg`, `--chrome-border`, `--title-color`, `--pill-bg`, `--pill-hover-bg`, `--row-stripe`, and `--row-hover` automatically in both Light and Dark modes.
- **Clean Center Canvas Rule:** Tinted chrome is reserved for headers, bands, toolbars, and compact nested rows (`.card-tinted`), keeping primary editing surfaces clean `#ffffff` (light) / `#1a1b1e` (dark).
- **Native Top-Layer Overlays:** `<dialog class="fw-dialog" closedby="any">` modals with spring scale & blur backdrop, `[popover]` anchored menus with fallback positioning, and accessible `popover="hint"` tooltips.

### Practical UI Guardrails
1. **No echo badges:** Corner/header badges must convey orthogonal, changeable state or count — never repeat the title.
2. **Exceptions only:** Avoid stamping identical default-state badges (`Active`, `Enabled`) on every row; highlight exceptions (`Draft`, `Overdue`, `Offline`).
3. **Single-bar chrome:** Keep chrome to one topbar + at most one integrated `.fw-toolbar-integrated` strip inside `.fw-table-card`; swap in-place (`.is-bulk`) on row selection rather than stacking extra bars.
4. **Centered modals:** Use centered `<dialog class="fw-dialog">` popups for record details and settings.
5. **Fixed-anchor multi-select:** Keep `.fw-chip-input` locked to `--input-height` with inline newest chips and a `+N` overflow popover so the dropdown never shifts.
6. **Uniform row height:** Keep controls sharing a row at `--control-height` (`38px` / `32px`). Surface save confirmations via `createToaster()`.

### Auto-Bootstrap & Core APIs
`_fwAutoBootstrap()` automatically wires idempotent behaviors on `DOMContentLoaded` and re-runs via a debounced `MutationObserver` for dynamically injected content: `initDialogLightDismiss`, `initPopoverPositionFallbacks`, `initExpandingGroups`, `initAccordions`, `initTooltips`, and `initCollapsedSidebarTooltips`.

- **Theme:** `OPEN_COLORS`, `getThemeTokens()`, `applyAccentTheme()`, `createThemeController()`
- **Navigation & Layout:** `initBreadcrumbs()`, `initCascadingMenu()`, `syncBreadcrumbsFromSidebar()`, `initExpandingGroups()`, `initSidebarGroups()`, `initCollapsedSidebarTooltips()`, `initTabs()`, `renderPagination()`, `initSplitResizer()`
- **Overlays & Hints:** `initAccordions()`, `initTooltips()`, `createNativeDialogModal()`, `initDialogLightDismiss()`, `closeTopLayer()`, `positionAnchoredPopover()`, `initPopoverPositionFallbacks()`
- **Forms & Interactions:** `initCombobox()`, `initDateQuickPicker()`, `initDropzone()`, `initPointerSortable()`, `createToastManager()`, `initClickableRows()`, `initResponsiveColumns()`
- **Config-Driven Builders:** `createDataTable()`, `createKpiStrip()`, `createProgressList()`, `createAccordion()`, `createStepper()`, `createSplitPane()`, `openQuickEditPopover()`, `openActionMenu()`, `createFormDialog()`, `createToaster()`
- **State, Sync & Data:** `createTableView()`, `createVersionPoller()`, `createCrossTabSync()`, `createPersistentCache()`, `createSaveQueue()`, `createHashRouter()`, `overlayScrollbar()`, `uiUtils` (`formatBytes`, `escapeHtml`, `debounce`, `isTypingTarget`, `downloadCsv`, `printPages`)
- **GAS RPC (GAS-only):** `gasRpc()`, `gasRpcWithRetry()`, `createRpcClient()`

---

## Optional Alpine.js

Alpine.js is **completely optional** and is **not vendored or redistributed** in this repository (which also keeps `@vue/shared` and `@vue/reactivity` out of the repo). Every framework helper and builder runs natively in vanilla JS.

If you want declarative `x-data` reactivity:
- **Web (official CDN):**
  ```html
  <script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.x.x/dist/cdn.min.js"></script>
  ```
  *(For production, pin an exact version such as `@3.17.5` — see the [Alpine.js installation guide](https://alpinejs.dev/essentials/installation).)*
- **GAS `HtmlService` or offline Web (fetch locally from jsDelivr):**
  ```bash
  npm run fetch:alpine              # Fetches alpinejs@3.x.x
  node scripts/fetch-alpine.js 3.17.5  # Or pin an exact version
  ```
  This downloads Alpine.js directly from jsDelivr into gitignored `web/alpine.min.js` and chunked-Base64 `gas/VendorAlpine.html`.

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for license details and links.

---

## Interactive Preview & Development

Open [`examples/preview.html`](examples/preview.html) directly in any browser — no server or build step needed — to test live accent/theme/density switching, topbar pills, responsive data tables, split pills, quick-edit popovers, comboboxes, dropzones, sortable lists, native `<dialog>` modals, and notification toasts.

### Commands (Node >= 18, zero npm dependencies to install)

```bash
npm run build        # Rebuild gas/, web/, and examples/preview.html from src/
npm run build:check  # Verify gas/, web/, and examples/preview.html match src/
npm run fetch:alpine # Opt-in: download Alpine.js from jsDelivr (gitignored)
npm test             # Run 23 unit tests (DriveJsonEngine + createTableView)
npm run bench        # Run local mock service-call benchmark
npm run check        # Run build drift check + unit tests
```

---

## Versioning & Releases

This project follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`):
- Current version lives in [`VERSION`](VERSION) and [`package.json`](package.json) (`1.0.1`).
- Changes are tracked in [`CHANGELOG.md`](CHANGELOG.md).
- Each release publishes a Git tag (`vX.Y.Z`) and a [GitHub Release](https://github.com/daguenther/gas-app-framework/releases) with two ready-to-drop-in archives:
  - `gas-app-framework-gas-vX.Y.Z.zip` (for Google Apps Script / `clasp`)
  - `gas-app-framework-web-vX.Y.Z.zip` (for standalone non-GAS web apps)
  - `SHA256SUMS.txt` (integrity checksums)

Pin a specific release tag (e.g. `v1.0.1`) when copying or vendoring into production apps so upgrades remain predictable.

---

## AI Usage Disclosure

Portions of this framework's code, refactoring, documentation, tests, and packaging were **developed collaboratively with AI coding assistants**, directed, reviewed, and refined by the author against real-world Google Apps Script production workloads.

- **No runtime AI:** The framework itself contains **zero AI/LLM integrations** and makes no external API calls. It is strictly deterministic CSS, browser JavaScript, and Google Apps Script storage/RPC helpers.
- **Verification:** Core database, caching, locking, gzip, merge, and table logic are backed by 23 automated unit tests (`npm test`), a local service-call benchmark (`npm run bench`), build drift checks (`npm run build:check`), and GitHub Actions CI.
- **Design discipline:** The [Practical UI Guardrails](#practical-ui-guardrails) section documents conventions intentionally added to prevent common templated / "AI-looking" UI patterns (such as echo badges, badge soup, and stacked toolbars).

---

## License

MIT License — see [`LICENSE`](LICENSE). As of `v1.0.1`, this repository ships zero third-party runtime code; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for optional Alpine.js / Vue 3 license details and historical `v1.0.0` notices.
