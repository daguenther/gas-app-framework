/**
 * Opt-in Alpine.js downloader for gas-app-framework.
 * Downloads Alpine.js directly from the official jsDelivr npm CDN into:
 *   - `web/alpine.min.js`      (gitignored; for local/offline standalone web apps)
 *   - `gas/VendorAlpine.html`  (gitignored; chunked Base64 wrapper for GAS HtmlService)
 *
 * Neither file is vendored or redistributed in this repository.
 * Alpine.js (and its bundled @vue/shared / @vue/reactivity) are MIT licensed:
 *   https://github.com/alpinejs/alpine
 *
 * Usage (Node >= 18):
 *   node scripts/fetch-alpine.js            # Fetches alpinejs@3.x.x (latest v3)
 *   node scripts/fetch-alpine.js 3.17.5     # Fetches a pinned version
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VERSION_ARG = String(process.argv[2] || process.env.ALPINE_VERSION || '3.x.x').trim();

if (!/^[0-9A-Za-z._-]+$/.test(VERSION_ARG)) {
  console.error(`Invalid Alpine.js version specifier: "${VERSION_ARG}"`);
  process.exit(1);
}

const CDN_URL = `https://cdn.jsdelivr.net/npm/alpinejs@${VERSION_ARG}/dist/cdn.min.js`;

function chunkString(str, size) {
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function buildVendorAlpineHtml(alpineBuf, sourceUrl, resolvedVersion) {
  const b64 = alpineBuf.toString('base64');
  const lines = chunkString(b64, 120).map((chunk, idx, arr) => {
    const comma = idx < arr.length - 1 ? ',' : '';
    return `      "${chunk}"${comma}`;
  });
  return [
    `<!-- Locally fetched Alpine.js (${resolvedVersion}) from ${sourceUrl} -->`,
    '<!-- MIT License — Copyright (c) 2019-present Caleb Porzio and contributors (https://github.com/alpinejs/alpine) -->',
    '<!-- Not redistributed by gas-app-framework; see THIRD_PARTY_NOTICES.md -->',
    '<script>',
    '  (function () {',
    '    var b64 = [',
    ...lines,
    '    ].join("");',
    '    var el = document.createElement("script");',
    '    el.textContent = atob(b64);',
    '    document.body.appendChild(el);',
    '  })();',
    '</script>',
    ''
  ].join('\n');
}

async function main() {
  console.log(`Fetching Alpine.js from ${CDN_URL} ...`);
  const res = await fetch(CDN_URL);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${CDN_URL}`);
  }
  const text = await res.text();
  if (!text || text.length < 1000) {
    throw new Error(`Unexpected empty or truncated response from ${CDN_URL}`);
  }
  const resolvedHeader = res.headers.get('x-jsd-version') || VERSION_ARG;
  const buf = Buffer.from(text, 'utf8');

  fs.mkdirSync(path.join(ROOT, 'web'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'gas'), { recursive: true });

  const webPath = path.join(ROOT, 'web', 'alpine.min.js');
  const gasPath = path.join(ROOT, 'gas', 'VendorAlpine.html');

  const webBanner = [
    `/*! Alpine.js (${resolvedHeader}) fetched locally from ${CDN_URL}`,
    ' * MIT License — Copyright (c) 2019-present Caleb Porzio and contributors',
    ' * https://github.com/alpinejs/alpine',
    ' */',
    ''
  ].join('\n');

  fs.writeFileSync(webPath, webBanner + text, 'utf8');
  fs.writeFileSync(gasPath, buildVendorAlpineHtml(buf, CDN_URL, resolvedHeader), 'utf8');

  console.log(`Saved Alpine.js (${resolvedHeader}, ${buf.length} bytes):`);
  console.log('  - web/alpine.min.js        (gitignored)');
  console.log('  - gas/VendorAlpine.html    (gitignored)');
  console.log('Note: Both files are gitignored so third-party code stays out of git commits.');
}

main().catch((err) => {
  console.error('Failed to fetch Alpine.js:', err && err.message ? err.message : err);
  process.exit(1);
});
