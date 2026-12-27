/**
 * Zero-dependency build script for gas-app-framework.
 * Generates both distribution flavors from the single source in `src/`:
 *   - `gas/`  -> Drop-in Google Apps Script / clasp files
 *   - `web/`  -> Standalone plain CSS & JS files (no GAS required)
 *   - `examples/preview.html` -> Self-contained interactive demo synced to `src/`
 *
 * Usage:
 *   node scripts/build.js          # Build outputs and syntax-check
 *   node scripts/build.js --check  # Verify committed outputs match `src/`
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const GAS_OUT = path.join(ROOT, 'gas');
const WEB_OUT = path.join(ROOT, 'web');
const CHECK_ONLY = process.argv.includes('--check');

function ensureDir(dir) {
  if (!CHECK_ONLY) fs.mkdirSync(dir, { recursive: true });
}

function toLF(str) {
  return str.replace(/\r\n/g, '\n');
}

function chunkString(str, size) {
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function buildVendorAlpineHtml(alpineBuf) {
  const b64 = alpineBuf.toString('base64');
  const lines = chunkString(b64, 120).map((chunk, idx, arr) => {
    const comma = idx < arr.length - 1 ? ',' : '';
    return `      "${chunk}"${comma}`;
  });
  return [
    '<!-- Bundled Alpine.js v3.17.6 (chunked Base64 for Google Apps Script HtmlService) -->',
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

function syntaxCheckJs(code, filename) {
  new vm.Script(code, { filename });
}

function syntaxCheckHtmlScripts(html, label) {
  const re = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  let count = 0;
  while ((match = re.exec(html)) !== null) {
    count++;
    const body = match[1];
    if (!body.trim()) continue;
    syntaxCheckJs(body, `${label}#script-${count}`);
  }
  return count;
}

function writeOrCheck(filePath, content, drifted) {
  const expectedBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (CHECK_ONLY) {
    if (!fs.existsSync(filePath)) {
      drifted.push(`MISSING: ${path.relative(ROOT, filePath).replace(/\\/g, '/')}`);
      return;
    }
    const actualBuf = fs.readFileSync(filePath);
    if (!actualBuf.equals(expectedBuf)) {
      drifted.push(`DRIFTED: ${path.relative(ROOT, filePath).replace(/\\/g, '/')}`);
    }
    return;
  }
  fs.writeFileSync(filePath, expectedBuf);
}

function main() {
  ensureDir(GAS_OUT);
  ensureDir(WEB_OUT);

  const engineJs = toLF(fs.readFileSync(path.join(SRC, 'DriveJsonEngine.js'), 'utf8'));
  const stylesCss = toLF(fs.readFileSync(path.join(SRC, 'ui-styles.css'), 'utf8')).replace(/\n+$/, '\n');
  const helpersJs = toLF(fs.readFileSync(path.join(SRC, 'ui-helpers.js'), 'utf8')).replace(/\n+$/, '\n');
  const alpineBuf = fs.readFileSync(path.join(SRC, 'vendor', 'alpine.min.js'));
  const previewTpl = toLF(fs.readFileSync(path.join(ROOT, 'examples', 'preview.template.html'), 'utf8'));

  // Syntax check source JS files before emitting outputs
  syntaxCheckJs(engineJs, 'src/DriveJsonEngine.js');
  syntaxCheckJs(helpersJs, 'src/ui-helpers.js');
  syntaxCheckJs(alpineBuf.toString('utf8'), 'src/vendor/alpine.min.js');

  const gasStylesHtml = `<style>\n${stylesCss}</style>\n`;
  const gasHelpersHtml = `<script>\n${helpersJs}</script>\n`;
  const gasAlpineHtml = buildVendorAlpineHtml(alpineBuf);

  const previewHtml = previewTpl
    .replace('<!-- __FW_CSS__ -->', () => `<style>\n${stylesCss}</style>`)
    .replace('<!-- __FW_JS__ -->', () => `<script>\n${helpersJs}</script>`);

  const previewScripts = syntaxCheckHtmlScripts(previewHtml, 'examples/preview.html');

  const drifted = [];
  // GAS flavor
  writeOrCheck(path.join(GAS_OUT, 'DriveJsonEngine.js'), engineJs, drifted);
  writeOrCheck(path.join(GAS_OUT, 'UiStyles.html'), gasStylesHtml, drifted);
  writeOrCheck(path.join(GAS_OUT, 'UiHelpers.html'), gasHelpersHtml, drifted);
  writeOrCheck(path.join(GAS_OUT, 'VendorAlpine.html'), gasAlpineHtml, drifted);

  // Standalone Web (non-GAS) flavor
  writeOrCheck(path.join(WEB_OUT, 'ui-styles.css'), stylesCss, drifted);
  writeOrCheck(path.join(WEB_OUT, 'ui-helpers.js'), helpersJs, drifted);
  writeOrCheck(path.join(WEB_OUT, 'alpine.min.js'), alpineBuf, drifted);

  // Interactive preview synced with src/
  writeOrCheck(path.join(ROOT, 'examples', 'preview.html'), previewHtml, drifted);

  if (CHECK_ONLY) {
    if (drifted.length > 0) {
      console.error('Build check failed — run `node scripts/build.js` to regenerate:');
      drifted.forEach((d) => console.error('  -', d));
      process.exit(1);
    }
    console.log(`Build check passed: gas/, web/, and examples/preview.html match src/ (${previewScripts} preview scripts syntax-checked).`);
    return;
  }

  console.log('Built gas-app-framework outputs:');
  console.log('  GAS flavor:     gas/DriveJsonEngine.js, gas/UiStyles.html, gas/UiHelpers.html, gas/VendorAlpine.html');
  console.log('  Web flavor:     web/ui-styles.css, web/ui-helpers.js, web/alpine.min.js');
  console.log(`  Preview HTML:   examples/preview.html (${previewScripts} <script> block(s) syntax-checked)`);
}

main();
