/**
 * Zero-dependency build script for gas-app-framework.
 * Generates both distribution flavors from the single source in `src/`:
 *   - `gas/`  -> Drop-in Google Apps Script / clasp files
 *   - `web/`  -> Standalone plain CSS & JS files (no GAS required)
 *   - `examples/preview.html` -> Self-contained interactive demo synced to `src/`
 *
 * Note: Third-party libraries (such as Alpine.js) are NOT vendored in this repo.
 * Run `npm run fetch:alpine` if you want to download Alpine.js locally from the
 * official jsDelivr release for offline or GAS HtmlService use.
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
  const previewTpl = toLF(fs.readFileSync(path.join(ROOT, 'examples', 'preview.template.html'), 'utf8'));

  // Syntax check source JS files before emitting outputs
  syntaxCheckJs(engineJs, 'src/DriveJsonEngine.js');
  syntaxCheckJs(helpersJs, 'src/ui-helpers.js');

  const gasStylesHtml = `<style>\n${stylesCss}</style>\n`;
  const gasHelpersHtml = `<script>\n${helpersJs}</script>\n`;

  const previewHtml = previewTpl
    .replace('<!-- __FW_CSS__ -->', () => `<style>\n${stylesCss}</style>`)
    .replace('<!-- __FW_JS__ -->', () => `<script>\n${helpersJs}</script>`);

  const previewScripts = syntaxCheckHtmlScripts(previewHtml, 'examples/preview.html');

  const drifted = [];
  // GAS flavor
  writeOrCheck(path.join(GAS_OUT, 'DriveJsonEngine.js'), engineJs, drifted);
  writeOrCheck(path.join(GAS_OUT, 'UiStyles.html'), gasStylesHtml, drifted);
  writeOrCheck(path.join(GAS_OUT, 'UiHelpers.html'), gasHelpersHtml, drifted);

  // Standalone Web (non-GAS) flavor
  writeOrCheck(path.join(WEB_OUT, 'ui-styles.css'), stylesCss, drifted);
  writeOrCheck(path.join(WEB_OUT, 'ui-helpers.js'), helpersJs, drifted);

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
  console.log('  GAS flavor:     gas/DriveJsonEngine.js, gas/UiStyles.html, gas/UiHelpers.html');
  console.log('  Web flavor:     web/ui-styles.css, web/ui-helpers.js');
  console.log(`  Preview HTML:   examples/preview.html (${previewScripts} <script> block(s) syntax-checked)`);
}

main();
