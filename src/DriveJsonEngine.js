/**
 * ==============================================================================
 * DriveJsonEngine.js — Reusable Google Apps Script JSON Database Engine
 * Version: 2.0.1 (see VERSION & CHANGELOG.md)
 * ==============================================================================
 *
 * A zero-dependency, multi-partition JSON document store for Google Apps Script
 * built on lessons learned from high-concurrency GAS Web Apps & scheduled syncs:
 *
 *   1. Drive JSON Base Snapshots (`<partition>/<folderName>/*.json`)
 *      - Write-once immutable timestamped files coordinated by `manifest.json`.
 *      - `LockService.getScriptLock()` is held ONLY during the brief manifest swap,
 *        never during slow Drive serialization or network/API fetches.
 *      - Automatic retention cleanup moves expired snapshots to Google Drive Trash.
 *
 *   2. L1 `CacheService` (`ScriptCache`) Acceleration (450 KB Ceiling)
 *      - Automatically chunks payloads <= `maxL1Bytes` (default 450 KB, 90 KB x 5)
 *        into `ScriptCache` for fast Web App reads; larger payloads bypass L1
 *        cleanly and purge stale L1 keys.
 *      - `warmDomainsFromL1()` batch-warms multiple domains in <= 2 `getAll()` calls.
 *
 *   3. Sharded `ScriptProperties` Delta Overlay & Auto-Compaction
 *      - Small, frequent mutations (form submissions, user edits, audit logs)
 *        append to sharded `ScriptProperties` delta slots (`<deltaPropPrefix>...`)
 *        with immediate read visibility on top of the Drive JSON base snapshot.
 *      - Automatically compacts deltas into a new immutable Drive snapshot when
 *        slot size or op count crosses thresholds, using a non-blocking `ScriptCache`
 *        lease so concurrent sessions don't duplicate compaction work.
 *
 *   4. View Cache (L1 `ScriptCache` + >450 KB Drive Overflow)
 *      - Caches computed UI/API view payloads in `ScriptCache`, overflowing to
 *        `_viewcache_*.json` in Drive only when >450 KB, with scope invalidation.
 *
 *   5. Cross-Session Versioning & Coalesced Single-Flight Refresh
 *      - Lightweight shared version vector (`ScriptCache` + `ScriptProperties`).
 *      - `runCoalescedRefresh()` claims a `ScriptCache` lease + cooldown under a
 *        brief `ScriptLock`, releases the lock BEFORE running slow `refreshFn()`,
 *        and coalesces concurrent user refreshes cleanly.
 *
 * Usage:
 *   const db = DriveJsonEngine.create({
 *     folderName: 'APP_JSON_DB',
 *     defaultPartition: 'default'
 *   });
 *   db.writeDomainSnapshot('users', { items: [...] });
 *   const users = db.readDomainData('users');
 */

var DriveJsonEngine = (typeof DriveJsonEngine !== 'undefined' && DriveJsonEngine) ? DriveJsonEngine : {};

(function (ns) {
  const DEFAULT_FOLDER_NAME = 'APP_JSON_DB';
  const DEFAULT_REGISTRY_PROP_KEY = 'DRIVE_JSON_REGISTRY';
  const DEFAULT_RETENTION_COUNT = 3;
  const DEFAULT_MAX_L1_BYTES = 450000;
  const L1_CHUNK_SIZE = 90000;
  const L1_SINGLE_CHUNK_MAX_BYTES = 95000;
  const MAX_L1_CHUNKS = 5;
  const DEFAULT_DRIVE_GZIP_THRESHOLD_BYTES = 100000;
  const DEFAULT_L1_GZIP_THRESHOLD_BYTES = 300000;
  const L1_GZIP_PREFIX = 'GZ:';

  function canUseGzip_() {
    return (
      typeof Utilities !== 'undefined' &&
      typeof Utilities.gzip === 'function' &&
      typeof Utilities.ungzip === 'function' &&
      typeof Utilities.newBlob === 'function' &&
      typeof Utilities.base64Encode === 'function' &&
      typeof Utilities.base64Decode === 'function'
    );
  }

  function encodeL1Payload_(str, optThresholdBytes, optRawBytes) {
    if (typeof str !== 'string') return str;
    const threshold = (Number(optThresholdBytes) > 0) ? Number(optThresholdBytes) : DEFAULT_L1_GZIP_THRESHOLD_BYTES;
    const rawBytes = (optRawBytes !== undefined && optRawBytes !== null) ? Number(optRawBytes) : computeByteSize_(str);
    if (rawBytes < threshold || !canUseGzip_()) return str;
    try {
      const gzBlob = Utilities.gzip(Utilities.newBlob(str, 'application/json'));
      const b64 = L1_GZIP_PREFIX + Utilities.base64Encode(gzBlob.getBytes());
      return b64.length < str.length ? b64 : str;
    } catch (e) {
      return str;
    }
  }

  function buildL1Batch_(metaKey, payloadStr, maxBytes, optPayloadBytes) {
    const payloadBytes = (optPayloadBytes !== undefined && optPayloadBytes !== null)
      ? Number(optPayloadBytes)
      : computeByteSize_(payloadStr);
    if (payloadBytes > maxBytes) return null;

    let chunks = chunkString_(payloadStr, L1_CHUNK_SIZE);
    if (chunks.length > MAX_L1_CHUNKS) return null;

    const batch = {};
    if (chunks.length === 1) {
      const inlineVal = JSON.stringify({ c: 1, d: chunks[0] });
      if (computeByteSize_(inlineVal) <= L1_SINGLE_CHUNK_MAX_BYTES) {
        batch[metaKey] = inlineVal;
        return { batch: batch, chunkCount: 1, payloadBytes: payloadBytes };
      }
      // Inline JSON-escaping pushed the single chunk over CacheService's 100 KB per-key limit;
      // split into 2 raw part keys so no JSON-escaping overhead is added.
      const half = Math.ceil(payloadStr.length / 2);
      chunks = [payloadStr.slice(0, half), payloadStr.slice(half)];
    }

    if (chunks.length > MAX_L1_CHUNKS) return null;
    batch[metaKey] = JSON.stringify({ c: chunks.length });
    for (let i = 0; i < chunks.length; i++) {
      batch[`${metaKey}_p${i}`] = chunks[i];
    }
    return { batch: batch, chunkCount: chunks.length, payloadBytes: payloadBytes };
  }

  function buildL1ReadKeys_(metaKey) {
    const keys = [metaKey];
    for (let i = 0; i < MAX_L1_CHUNKS; i++) {
      keys.push(`${metaKey}_p${i}`);
    }
    return keys;
  }

  function decodeL1FromMap_(cacheMap, metaKey) {
    if (!cacheMap) return null;
    const rawMeta = cacheMap[metaKey];
    if (!rawMeta) return null;
    const meta = parseJsonSafe_(rawMeta, null);
    if (!meta || !meta.c) return null;
    if (meta.c === 1 && typeof meta.d === 'string') {
      return {
        parsed: decodeL1Payload_(meta.d),
        chunks: 1,
        isGz: meta.d.indexOf(L1_GZIP_PREFIX) === 0
      };
    }
    let joined = '';
    for (let i = 0; i < meta.c; i++) {
      const chunk = cacheMap[`${metaKey}_p${i}`];
      if (typeof chunk !== 'string') return null;
      joined += chunk;
    }
    return {
      parsed: decodeL1Payload_(joined),
      chunks: meta.c,
      isGz: joined.indexOf(L1_GZIP_PREFIX) === 0
    };
  }

  function decodeL1Payload_(rawStr) {
    if (typeof rawStr !== 'string') return null;
    if (rawStr.indexOf(L1_GZIP_PREFIX) === 0) {
      if (!canUseGzip_()) return null;
      try {
        const bytes = Utilities.base64Decode(rawStr.slice(L1_GZIP_PREFIX.length));
        const text = Utilities.ungzip(Utilities.newBlob(bytes, 'application/x-gzip')).getDataAsString();
        return parseJsonSafe_(text, null);
      } catch (e) {
        return null;
      }
    }
    return parseJsonSafe_(rawStr, null);
  }

  function readDriveFileTextSafe_(file, entry) {
    const blob = file.getBlob();
    const fname = String((entry && entry.fileName) || (typeof file.getName === 'function' ? file.getName() : '') || '');
    const ctype = (typeof blob.getContentType === 'function' ? String(blob.getContentType() || '') : '').toLowerCase();
    const isGz = Boolean((entry && entry.encoding === 'gzip') || /\.gz$/i.test(fname) || ctype.indexOf('gzip') !== -1);
    if (isGz && canUseGzip_()) {
      return Utilities.ungzip(blob).getDataAsString();
    }
    return blob.getDataAsString();
  }
  const DEFAULT_DELTA_PROP_PREFIX = 'DJSON_DLT_';
  const DEFAULT_CACHE_PREFIX = 'DJSON_V1_';
  const DEFAULT_VIEW_PREFIX = 'DJSON_VIEW_';
  const DEFAULT_VIEW_IDX_PREFIX = 'DJSON_VIDX_';
  const DEFAULT_VERSION_PREFIX = 'DJSON_VER_';
  const DEFAULT_REFRESH_LEASE_PREFIX = 'DJSON_REFR_LEASE_';
  const DEFAULT_COMPACT_LEASE_PREFIX = 'DJSON_CMP_LEASE_';
  const DEFAULT_SEQ_PROP_PREFIX = 'DJSON_SEQ_';
  const DEFAULT_DELTA_SLOT_SOFT_LIMIT_BYTES = 5500;
  const DEFAULT_DELTA_SLOT_HARD_LIMIT_BYTES = 8200;
  const DEFAULT_DOMAIN_DELTA_OP_THRESHOLD = 40;
  const MANIFEST_FILE_NAME = 'manifest.json';

  let globalOpSeq_ = 0;

  // ─── GENERIC UTILITIES ─────────────────────────────────────────────────────

  function nowIso_() {
    return new Date().toISOString();
  }

  function nowTimestampCompact_() {
    try {
      return Utilities.formatDate(new Date(), 'UTC', "yyyyMMdd'T'HHmmss'Z'");
    } catch (e) {
      return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    }
  }

  function nowLocalTimestamp_() {
    try {
      const tz = (typeof Session !== 'undefined' && Session.getScriptTimeZone)
        ? Session.getScriptTimeZone()
        : 'UTC';
      return Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss');
    } catch (e) {
      return nowIso_();
    }
  }

  function normalizeStr_(val) {
    return (val === null || val === undefined) ? '' : String(val).trim();
  }

  function parseJsonSafe_(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function computeByteSize_(str) {
    if (!str) return 0;
    const s = String(str);
    let bytes = 0;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code <= 0x7f) {
        bytes += 1;
      } else if (code <= 0x7ff) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function computeDigest_(str) {
    try {
      if (typeof Utilities !== 'undefined' && typeof Utilities.computeDigest === 'function') {
        const rawBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(str || ''));
        return rawBytes.map(b => {
          const v = (b < 0) ? b + 256 : b;
          return (v < 16 ? '0' : '') + v.toString(16);
        }).join('');
      }
    } catch (e) {}
    let hash = 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      hash = ((hash << 5) - hash) + s.charCodeAt(i);
      hash |= 0;
    }
    return 'h' + Math.abs(hash).toString(16);
  }

  function formatBytes_(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function sanitizeKey_(key) {
    return String(key || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function chunkString_(str, size) {
    const chunks = [];
    for (let i = 0; i < str.length; i += size) {
      chunks.push(str.slice(i, i + size));
    }
    return chunks;
  }

  function getSafeActiveEmail_() {
    try {
      if (typeof Session !== 'undefined' && typeof Session.getActiveUser === 'function') {
        const u = Session.getActiveUser();
        return u && typeof u.getEmail === 'function' ? normalizeStr_(u.getEmail()) : '';
      }
    } catch (e) {}
    return '';
  }

  function withScriptLock_(fn, timeoutMs, skipLock) {
    if (skipLock) return fn();
    let lock = null;
    let acquired = false;
    if (typeof LockService !== 'undefined' && typeof LockService.getScriptLock === 'function') {
      lock = LockService.getScriptLock();
      // If this execution already holds the script lock, run without re-acquiring or prematurely releasing it.
      if (typeof lock.hasLock === 'function' && lock.hasLock()) {
        return fn();
      }
      acquired = Boolean(lock.tryLock(Number(timeoutMs) || 15000));
      if (!acquired) {
        const err = new Error('Another user is currently saving. Please retry in a moment.');
        err.code = 'LOCK_TIMEOUT';
        throw err;
      }
    }
    try {
      return fn();
    } finally {
      if (acquired && lock && typeof lock.releaseLock === 'function') {
        try { lock.releaseLock(); } catch (e) {}
      }
    }
  }

  function getScriptCacheSafe_() {
    try {
      if (typeof CacheService !== 'undefined' && typeof CacheService.getScriptCache === 'function') {
        return CacheService.getScriptCache();
      }
    } catch (e) {}
    return null;
  }

  function getScriptPropsSafe_() {
    try {
      if (typeof PropertiesService !== 'undefined' && typeof PropertiesService.getScriptProperties === 'function') {
        return PropertiesService.getScriptProperties();
      }
    } catch (e) {}
    return null;
  }

  /**
   * Lists child items inside a parent folder or Shared Drive root via Drive API v3
   * with `supportsAllDrives=true` and `includeItemsFromAllDrives=true`.
   */
  function listDriveV3Children_(parentId, optMimeCondition, optExactName) {
    const token = ScriptApp.getOAuthToken();
    const cleanParent = String(parentId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `'${cleanParent}' in parents and trashed = false`;
    if (optMimeCondition) q += ` and (${optMimeCondition})`;
    if (optExactName !== undefined && optExactName !== null) {
      const cleanName = String(optExactName).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      q += ` and name = '${cleanName}'`;
    }

    const items = [];
    let pageToken = '';
    do {
      let url = 'https://www.googleapis.com/drive/v3/files' +
        '?supportsAllDrives=true' +
        '&includeItemsFromAllDrives=true' +
        '&corpora=allDrives' +
        '&pageSize=1000' +
        '&fields=nextPageToken,files(id,name,mimeType)' +
        '&q=' + encodeURIComponent(q);
      if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);

      const res = UrlFetchApp.fetch(url, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true
      });
      if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
        throw new Error(`Drive API v3 list failed (${res.getResponseCode()}): ${res.getContentText()}`);
      }
      const data = parseJsonSafe_(res.getContentText(), {});
      if (data && Array.isArray(data.files)) {
        for (let i = 0; i < data.files.length; i++) items.push(data.files[i]);
      }
      pageToken = (data && data.nextPageToken) ? String(data.nextPageToken) : '';
    } while (pageToken);

    return items;
  }

  /**
   * Creates a DriveApp.Folder-compatible adapter for a Google Shared Drive root ID (`0A...`),
   * because `DriveApp.getFolderById()` cannot open a Shared Drive root container directly.
   * Created subfolders are returned as real `DriveApp.Folder` handles.
   */
  function createSharedDriveRootAdapter_(driveId, optName) {
    const cleanDriveId = String(driveId || '').trim();
    const makeFolderIterator = (items) => {
      let idx = 0;
      return {
        hasNext: function () { return idx < items.length; },
        next: function () { return DriveApp.getFolderById(items[idx++].id); }
      };
    };
    const makeFileIterator = (items) => {
      let idx = 0;
      return {
        hasNext: function () { return idx < items.length; },
        next: function () { return DriveApp.getFileById(items[idx++].id); }
      };
    };

    return {
      isSharedDriveRoot: true,
      getId: function () { return cleanDriveId; },
      getName: function () { return optName ? String(optName) : `Shared Drive (${cleanDriveId})`; },
      getUrl: function () { return `https://drive.google.com/drive/folders/${cleanDriveId}`; },
      getFoldersByName: function (name) {
        const items = listDriveV3Children_(cleanDriveId, "mimeType = 'application/vnd.google-apps.folder'", name);
        return makeFolderIterator(items);
      },
      getFolders: function () {
        const items = listDriveV3Children_(cleanDriveId, "mimeType = 'application/vnd.google-apps.folder'");
        return makeFolderIterator(items);
      },
      createFolder: function (name) {
        const token = ScriptApp.getOAuthToken();
        const res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
          method: 'POST',
          contentType: 'application/json; charset=UTF-8',
          headers: { Authorization: 'Bearer ' + token },
          payload: JSON.stringify({
            name: String(name || ''),
            mimeType: 'application/vnd.google-apps.folder',
            parents: [cleanDriveId]
          }),
          muteHttpExceptions: true
        });
        if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
          throw new Error(`Drive API v3 folder creation failed (${res.getResponseCode()}): ${res.getContentText()}`);
        }
        const created = parseJsonSafe_(res.getContentText(), {});
        return DriveApp.getFolderById(created.id);
      },
      getFilesByName: function (name) {
        const items = listDriveV3Children_(cleanDriveId, "mimeType != 'application/vnd.google-apps.folder'", name);
        return makeFileIterator(items);
      },
      getFiles: function () {
        const items = listDriveV3Children_(cleanDriveId, "mimeType != 'application/vnd.google-apps.folder'");
        return makeFileIterator(items);
      }
    };
  }

  /**
   * Generic fallback delta reducer for apps that don't supply a custom reducer.
   * Supports:
   *   - `{ op: 'set_field', field, value }`
   *   - `{ op: 'upsert_item', table, pkField, record }`
   *   - `{ op: 'patch_item', table, pkField, pk, patch }`
   *   - `{ op: 'patch_many', table, pkField, pks, patch }` or `{ op: 'patch_many', table, pkField, items: [{ pk, patch }] }`
   *   - `{ op: 'delete_item', table, pkField, pk }`
   *   - `{ op: 'append_entry', table, record, maxEntries }`
   *   - `{ op: 'increment_fields', table, pkField, pk, increments, set, roundFields, createIfMissing, addToSet }`
   *   - `{ op: 'replace_table', table, records }`
   */
  function defaultApplyDeltas_(partition, domainKey, baseData, sortedOps) {
    // Copy-on-write: shallow-clone root and clone only tables/rows touched by ops.
    const state = (baseData && typeof baseData === 'object')
      ? Object.assign({}, baseData)
      : { partition: partition, updatedAt: nowIso_() };
    const clonedTables = {};
    const indexCaches = {};

    function ensureTableCloned(table) {
      if (!Array.isArray(state[table])) return null;
      if (!clonedTables[table]) {
        state[table] = state[table].slice();
        clonedTables[table] = true;
      }
      return state[table];
    }

    function getOrBuildIndex(table, pkField) {
      const cached = indexCaches[table];
      if (cached && cached.pkField === pkField) return cached.map;
      const arr = state[table];
      const map = new Map();
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (!item) continue;
          const k = String(item[pkField] || '');
          if (k && !map.has(k)) map.set(k, i);
        }
      }
      indexCaches[table] = { pkField: pkField, map: map };
      return map;
    }

    function invalidateIndex(table) {
      delete indexCaches[table];
    }

    sortedOps.forEach(op => {
      const opType = String(op.op || '').trim();
      const table = op.table ? String(op.table).trim() : '';

      if (opType === 'set_field' && op.field) {
        state[String(op.field)] = op.value;
        return;
      }

      if (opType === 'upsert_item' && table && op.record && typeof op.record === 'object') {
        if (!Array.isArray(state[table])) {
          state[table] = [];
          clonedTables[table] = true;
          invalidateIndex(table);
        }
        const arr = ensureTableCloned(table);
        const pkField = String(op.pkField || 'id');
        const pkVal = op.pk !== undefined ? String(op.pk) : String(op.record[pkField] || '');
        if (!pkVal) return;
        const idxMap = getOrBuildIndex(table, pkField);
        const idx = idxMap.has(pkVal) ? idxMap.get(pkVal) : -1;
        if (idx !== -1) {
          arr[idx] = Object.assign({}, arr[idx], op.record);
        } else {
          idxMap.set(pkVal, arr.length);
          arr.push(Object.assign({}, op.record));
        }
        return;
      }

      if (opType === 'patch_item' && table && op.patch && typeof op.patch === 'object') {
        const arr = ensureTableCloned(table);
        if (!arr) return;
        const pkField = String(op.pkField || 'id');
        const pkVal = String(op.pk || '');
        if (!pkVal) return;
        const idxMap = getOrBuildIndex(table, pkField);
        const idx = idxMap.has(pkVal) ? idxMap.get(pkVal) : -1;
        if (idx !== -1) {
          arr[idx] = Object.assign({}, arr[idx], op.patch);
        }
        return;
      }

      if (opType === 'patch_many' && table) {
        const arr = ensureTableCloned(table);
        if (!arr) return;
        const pkField = String(op.pkField || 'id');
        if (Array.isArray(op.items)) {
          const patchByPk = {};
          op.items.forEach(entry => {
            if (!entry || typeof entry !== 'object' || !entry.patch || typeof entry.patch !== 'object') return;
            const key = entry.pk !== undefined ? String(entry.pk) : String(entry[pkField] || '');
            if (key) patchByPk[key] = Object.assign(patchByPk[key] || {}, entry.patch);
          });
          for (let i = 0; i < arr.length; i++) {
            const row = arr[i];
            if (!row) continue;
            const rKey = String(row[pkField] || '');
            if (rKey && Object.prototype.hasOwnProperty.call(patchByPk, rKey)) {
              arr[i] = Object.assign({}, row, patchByPk[rKey]);
            }
          }
        } else if (Array.isArray(op.pks) && op.patch && typeof op.patch === 'object') {
          const pkSet = new Set(op.pks.map(k => String(k || '')).filter(Boolean));
          if (pkSet.size === 0) return;
          for (let i = 0; i < arr.length; i++) {
            const row = arr[i];
            if (!row) continue;
            const rKey = String(row[pkField] || '');
            if (rKey && pkSet.has(rKey)) {
              arr[i] = Object.assign({}, row, op.patch);
            }
          }
        }
        return;
      }

      if (opType === 'delete_item' && table) {
        if (!Array.isArray(state[table])) return;
        const pkField = String(op.pkField || 'id');
        const pkVal = String(op.pk || '');
        if (!pkVal) return;
        state[table] = state[table].filter(item => !item || String(item[pkField] || '') !== pkVal);
        clonedTables[table] = true;
        invalidateIndex(table);
        return;
      }

      if (opType === 'append_entry' && table && op.record !== undefined) {
        if (!Array.isArray(state[table])) {
          state[table] = [];
          clonedTables[table] = true;
        }
        const arr = ensureTableCloned(table);
        arr.push(op.record);
        const maxEntries = Number(op.maxEntries) || 5000;
        if (arr.length > maxEntries) {
          state[table] = arr.slice(arr.length - maxEntries);
          invalidateIndex(table);
        }
        return;
      }

      if (opType === 'increment_fields') {
        let target = null;
        if (!table) {
          if (op.createIfMissing && typeof op.createIfMissing === 'object') {
            Object.keys(op.createIfMissing).forEach(k => {
              if (state[k] === undefined) state[k] = JSON.parse(JSON.stringify(op.createIfMissing[k]));
            });
          }
          target = state;
        } else {
          if (!Array.isArray(state[table])) {
            if (!op.createIfMissing) return;
            state[table] = [];
            clonedTables[table] = true;
            invalidateIndex(table);
          }
          const arr = ensureTableCloned(table);
          const pkField = String(op.pkField || 'id');
          const pkVal = String(op.pk || '');
          if (!pkVal) return;
          const idxMap = getOrBuildIndex(table, pkField);
          let idx = idxMap.has(pkVal) ? idxMap.get(pkVal) : -1;
          if (idx === -1) {
            if (!op.createIfMissing || typeof op.createIfMissing !== 'object') return;
            const newRec = JSON.parse(JSON.stringify(op.createIfMissing));
            if (newRec[pkField] === undefined || newRec[pkField] === '') {
              newRec[pkField] = op.pk;
            }
            idx = arr.length;
            idxMap.set(pkVal, idx);
            arr.push(newRec);
          } else {
            // Copy row before mutating fields/arrays so baseData stays untouched.
            arr[idx] = JSON.parse(JSON.stringify(arr[idx]));
          }
          target = arr[idx];
        }

        const roundSet = new Set(Array.isArray(op.roundFields) ? op.roundFields.map(String) : []);
        if (op.increments && typeof op.increments === 'object') {
          Object.keys(op.increments).forEach(field => {
            const delta = Number(op.increments[field]);
            if (isNaN(delta)) return;
            let next = (Number(target[field]) || 0) + delta;
            if (roundSet.has(field)) {
              next = Math.round(next * 100) / 100;
            }
            target[field] = next;
          });
        }
        if (op.set && typeof op.set === 'object') {
          Object.assign(target, op.set);
        }
        if (op.addToSet && typeof op.addToSet === 'object') {
          Object.keys(op.addToSet).forEach(field => {
            const rawVal = op.addToSet[field];
            if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') return;
            if (!Array.isArray(target[field])) target[field] = [];
            if (!target[field].includes(rawVal)) {
              target[field].push(rawVal);
            }
          });
        }
        return;
      }

      if (opType === 'replace_table' && table) {
        state[table] = Array.isArray(op.records) ? JSON.parse(JSON.stringify(op.records)) : [];
        clonedTables[table] = true;
        invalidateIndex(table);
      }
    });

    state.updatedAt = nowIso_();
    return state;
  }

  // ─── 3-WAY JSON DIFF & MERGE ──────────────────────────────────────────────

  function isPlainObject_(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  }

  function deepClone_(val) {
    if (val === undefined) return undefined;
    return JSON.parse(JSON.stringify(val));
  }

  function deepEqual_(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a === undefined || b === undefined) return a === b;
    if (typeof a !== typeof b) return false;
    if (typeof a !== 'object') return false;
    const isArrA = Array.isArray(a);
    const isArrB = Array.isArray(b);
    if (isArrA !== isArrB) return false;
    if (isArrA) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!deepEqual_(a[i], b[i])) return false;
      }
      return true;
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      const k = keysA[i];
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual_(a[k], b[k])) return false;
    }
    return true;
  }

  function matchesPathRule_(pathStr, ruleKey) {
    if (!ruleKey) return false;
    if (ruleKey === pathStr) return true;
    if (String(ruleKey).indexOf('*') === -1) return false;
    const pSegs = String(pathStr || '').split('.');
    const rSegs = String(ruleKey).split('.');
    if (pSegs.length !== rSegs.length) return false;
    for (let i = 0; i < rSegs.length; i++) {
      if (rSegs[i] !== '*' && rSegs[i] !== pSegs[i]) return false;
    }
    return true;
  }

  function matchesPathList_(pathStr, list) {
    if (!Array.isArray(list) || list.length === 0) return false;
    for (let i = 0; i < list.length; i++) {
      if (matchesPathRule_(pathStr, list[i])) return true;
    }
    return false;
  }

  function resolveArrayKeyFn_(pathStr, arrayKeyFields) {
    if (!arrayKeyFields || typeof arrayKeyFields !== 'object') return null;
    const rules = Object.keys(arrayKeyFields);
    let matchedSpec = null;
    for (let i = 0; i < rules.length; i++) {
      if (matchesPathRule_(pathStr, rules[i])) {
        matchedSpec = arrayKeyFields[rules[i]];
        break;
      }
    }
    if (!matchedSpec) return null;
    if (typeof matchedSpec === 'function') return matchedSpec;
    const fieldName = String(matchedSpec);
    return (item) => (item && typeof item === 'object' && item[fieldName] !== undefined && item[fieldName] !== null)
      ? String(item[fieldName])
      : '';
  }

  function isPrimitiveArray_(arr) {
    if (!Array.isArray(arr)) return false;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      const t = typeof v;
      if (v !== null && t !== 'string' && t !== 'number' && t !== 'boolean') return false;
    }
    return true;
  }

  function shouldMergeAsSet_(pathStr, arrA, arrB, arrC, setArrays) {
    if (!setArrays) return false;
    if (setArrays !== true && (!Array.isArray(setArrays) || !matchesPathList_(pathStr, setArrays))) {
      return false;
    }
    return isPrimitiveArray_(arrA) && isPrimitiveArray_(arrB) && isPrimitiveArray_(arrC);
  }

  function mergeKeyedArray_(pathStr, baseArr, currentArr, incomingArr, keyFn, opts, ctx) {
    const indexList = (arr) => {
      const map = new Map();
      const order = [];
      (arr || []).forEach(item => {
        const k = String(keyFn(item) || '');
        if (!k) return;
        if (!map.has(k)) order.push(k);
        map.set(k, item);
      });
      return { map, order };
    };

    const bIdx = indexList(baseArr);
    const cIdx = indexList(currentArr);
    const iIdx = indexList(incomingArr);

    // Preserve current order first, then any newly added incoming keys in order
    const orderedKeys = [];
    const seenKeys = new Set();
    cIdx.order.forEach(k => {
      if (!seenKeys.has(k)) { seenKeys.add(k); orderedKeys.push(k); }
    });
    iIdx.order.forEach(k => {
      if (!seenKeys.has(k)) { seenKeys.add(k); orderedKeys.push(k); }
    });

    const out = [];
    orderedKeys.forEach(k => {
      const inB = bIdx.map.has(k);
      const inC = cIdx.map.has(k);
      const inI = iIdx.map.has(k);
      const bVal = bIdx.map.get(k);
      const cVal = cIdx.map.get(k);
      const iVal = iIdx.map.get(k);
      const itemPath = `${pathStr}[${k}]`;

      if (inB && !inI && inC) {
        if (deepEqual_(bVal, cVal)) {
          ctx.changedByClient.push(itemPath);
          return;
        }
        ctx.conflicts.push({
          path: itemPath,
          kind: 'delete_vs_modify',
          baseValue: deepClone_(bVal),
          serverValue: deepClone_(cVal),
          clientValue: undefined
        });
        out.push(deepClone_(cVal));
        return;
      }

      if (inB && !inC && inI) {
        if (deepEqual_(bVal, iVal)) {
          ctx.changedByServer.push(itemPath);
          return;
        }
        ctx.conflicts.push({
          path: itemPath,
          kind: 'modify_vs_delete',
          baseValue: deepClone_(bVal),
          serverValue: undefined,
          clientValue: deepClone_(iVal)
        });
        return;
      }

      if (inB && !inC && !inI) return;

      if (!inB && !inC && inI) {
        ctx.changedByClient.push(itemPath);
        out.push(deepClone_(iVal));
        return;
      }

      if (!inB && inC && !inI) {
        ctx.changedByServer.push(itemPath);
        out.push(deepClone_(cVal));
        return;
      }

      if (!inB && inC && inI) {
        if (deepEqual_(cVal, iVal)) {
          ctx.changedByClient.push(itemPath);
          ctx.changedByServer.push(itemPath);
          out.push(deepClone_(cVal));
        } else if (isPlainObject_(cVal) && isPlainObject_(iVal)) {
          out.push(mergeNode_(itemPath, {}, cVal, iVal, opts, ctx));
        } else {
          ctx.conflicts.push({
            path: itemPath,
            kind: 'add_vs_add',
            baseValue: undefined,
            serverValue: deepClone_(cVal),
            clientValue: deepClone_(iVal)
          });
          out.push(deepClone_(cVal));
        }
        return;
      }

      out.push(mergeNode_(itemPath, bVal, cVal, iVal, opts, ctx));
    });

    return out;
  }

  function mergeSetArray_(pathStr, baseArr, currentArr, incomingArr, ctx) {
    const baseSet = new Set(baseArr);
    const incomingSet = new Set(incomingArr);
    const removedByClient = new Set();
    baseArr.forEach(item => {
      if (!incomingSet.has(item)) removedByClient.add(item);
    });
    const addedByClient = incomingArr.filter(item => !baseSet.has(item));

    const out = [];
    const seen = new Set();
    currentArr.forEach(item => {
      if (removedByClient.has(item)) return;
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    });
    addedByClient.forEach(item => {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    });

    if (!deepEqual_(baseArr, currentArr)) ctx.changedByServer.push(pathStr);
    if (!deepEqual_(baseArr, incomingArr)) ctx.changedByClient.push(pathStr);
    return out;
  }

  function mergeNode_(pathStr, base, current, incoming, opts, ctx) {
    if (pathStr && matchesPathList_(pathStr, opts.ignorePaths)) {
      return deepClone_(incoming !== undefined ? incoming : current);
    }

    if (deepEqual_(base, incoming)) {
      if (!deepEqual_(base, current) && pathStr) ctx.changedByServer.push(pathStr);
      return deepClone_(current);
    }

    if (deepEqual_(base, current)) {
      if (pathStr) ctx.changedByClient.push(pathStr);
      return deepClone_(incoming);
    }

    if (deepEqual_(current, incoming)) {
      if (pathStr) {
        ctx.changedByClient.push(pathStr);
        ctx.changedByServer.push(pathStr);
      }
      return deepClone_(current);
    }

    if ((isPlainObject_(base) || base === undefined) && isPlainObject_(current) && isPlainObject_(incoming)) {
      const bObj = base || {};
      const out = {};
      const keySet = new Set([...Object.keys(bObj), ...Object.keys(current), ...Object.keys(incoming)]);

      keySet.forEach(k => {
        const childPath = pathStr ? `${pathStr}.${k}` : k;
        if (matchesPathList_(childPath, opts.ignorePaths)) {
          if (Object.prototype.hasOwnProperty.call(incoming, k)) {
            out[k] = deepClone_(incoming[k]);
          } else if (Object.prototype.hasOwnProperty.call(current, k)) {
            out[k] = deepClone_(current[k]);
          }
          return;
        }

        const inB = Object.prototype.hasOwnProperty.call(bObj, k);
        const inC = Object.prototype.hasOwnProperty.call(current, k);
        const inI = Object.prototype.hasOwnProperty.call(incoming, k);

        if (inB && !inI && inC) {
          if (deepEqual_(bObj[k], current[k])) {
            ctx.changedByClient.push(childPath);
            return;
          }
          ctx.conflicts.push({
            path: childPath,
            kind: 'delete_vs_modify',
            baseValue: deepClone_(bObj[k]),
            serverValue: deepClone_(current[k]),
            clientValue: undefined
          });
          out[k] = deepClone_(current[k]);
          return;
        }

        if (inB && !inC && inI) {
          if (deepEqual_(bObj[k], incoming[k])) {
            ctx.changedByServer.push(childPath);
            return;
          }
          ctx.conflicts.push({
            path: childPath,
            kind: 'modify_vs_delete',
            baseValue: deepClone_(bObj[k]),
            serverValue: undefined,
            clientValue: deepClone_(incoming[k])
          });
          return;
        }

        if (inB && !inC && !inI) return;

        if (!inB && !inC && inI) {
          ctx.changedByClient.push(childPath);
          out[k] = deepClone_(incoming[k]);
          return;
        }

        if (!inB && inC && !inI) {
          ctx.changedByServer.push(childPath);
          out[k] = deepClone_(current[k]);
          return;
        }

        if (!inB && inC && inI) {
          if (deepEqual_(current[k], incoming[k])) {
            ctx.changedByClient.push(childPath);
            ctx.changedByServer.push(childPath);
            out[k] = deepClone_(current[k]);
          } else if (isPlainObject_(current[k]) && isPlainObject_(incoming[k])) {
            out[k] = mergeNode_(childPath, {}, current[k], incoming[k], opts, ctx);
          } else {
            ctx.conflicts.push({
              path: childPath,
              kind: 'add_vs_add',
              baseValue: undefined,
              serverValue: deepClone_(current[k]),
              clientValue: deepClone_(incoming[k])
            });
            out[k] = deepClone_(current[k]);
          }
          return;
        }

        out[k] = mergeNode_(childPath, bObj[k], current[k], incoming[k], opts, ctx);
      });

      return out;
    }

    if ((Array.isArray(base) || base === undefined) && Array.isArray(current) && Array.isArray(incoming)) {
      const bArr = base || [];
      const keyFn = resolveArrayKeyFn_(pathStr, opts.arrayKeyFields);
      if (keyFn) {
        return mergeKeyedArray_(pathStr, bArr, current, incoming, keyFn, opts, ctx);
      }
      if (shouldMergeAsSet_(pathStr, bArr, current, incoming, opts.setArrays)) {
        return mergeSetArray_(pathStr, bArr, current, incoming, ctx);
      }
      ctx.conflicts.push({
        path: pathStr || '(root)',
        kind: 'array_conflict',
        baseValue: deepClone_(base),
        serverValue: deepClone_(current),
        clientValue: deepClone_(incoming)
      });
      return deepClone_(current);
    }

    ctx.conflicts.push({
      path: pathStr || '(root)',
      kind: 'value_conflict',
      baseValue: deepClone_(base),
      serverValue: deepClone_(current),
      clientValue: deepClone_(incoming)
    });
    return deepClone_(current);
  }

  /**
   * Performs a structural 3-way diff and merge between `base` (common ancestor),
   * `current` (latest server state), and `incoming` (user's edited state).
   *
   * @param {*} base
   * @param {*} current
   * @param {*} incoming
   * @param {Object} [options]
   * @returns {{ merged: *, hasConflicts: boolean, conflicts: Array<Object>, changedByClient: Array<string>, changedByServer: Array<string>, autoMerged: boolean }}
   */
  function threeWayMerge_(base, current, incoming, options) {
    const opts = options || {};
    const ctx = {
      conflicts: [],
      changedByClient: [],
      changedByServer: []
    };
    const merged = mergeNode_('', base, current, incoming, opts, ctx);
    return {
      merged: merged,
      hasConflicts: ctx.conflicts.length > 0,
      conflicts: ctx.conflicts,
      changedByClient: ctx.changedByClient,
      changedByServer: ctx.changedByServer,
      autoMerged: ctx.conflicts.length === 0 && ctx.changedByClient.length > 0 && ctx.changedByServer.length > 0
    };
  }

  // ─── ENGINE FACTORY ────────────────────────────────────────────────────────

  /**
   * Creates an isolated DriveJsonEngine store instance.
   *
   * @param {Object} [config]
   * @returns {Object} Store instance API
   */
  function create(config) {
    const cfg = config || {};
    const folderName_ = normalizeStr_(cfg.folderName) || DEFAULT_FOLDER_NAME;
    const registryPropKey_ = normalizeStr_(cfg.registryPropKey) || DEFAULT_REGISTRY_PROP_KEY;
    const deltaPropPrefix_ = normalizeStr_(cfg.deltaPropPrefix) || DEFAULT_DELTA_PROP_PREFIX;
    const cachePrefix_ = normalizeStr_(cfg.cachePrefix) || DEFAULT_CACHE_PREFIX;
    const viewPrefix_ = normalizeStr_(cfg.viewPrefix) || DEFAULT_VIEW_PREFIX;
    const viewIdxPrefix_ = normalizeStr_(cfg.viewIdxPrefix) || DEFAULT_VIEW_IDX_PREFIX;
    const versionPrefix_ = normalizeStr_(cfg.versionPrefix) || DEFAULT_VERSION_PREFIX;
    const refreshLeasePrefix_ = normalizeStr_(cfg.refreshLeasePrefix) || DEFAULT_REFRESH_LEASE_PREFIX;
    const compactLeasePrefix_ = normalizeStr_(cfg.compactLeasePrefix) || DEFAULT_COMPACT_LEASE_PREFIX;
    const seqPropPrefix_ = normalizeStr_(cfg.seqPropPrefix) || DEFAULT_SEQ_PROP_PREFIX;
    const defaultPartition_ = normalizeStr_(cfg.defaultPartition) || 'default';
    const partitionField_ = normalizeStr_(cfg.partitionField) || 'partition';
    const partitionLayout_ = normalizeStr_(cfg.partitionLayout) === 'under_db' ? 'under_db' : 'nested';
    const rootFolderId_ = normalizeStr_(cfg.rootFolderId);
    const rootFolderName_ = normalizeStr_(cfg.rootFolderName);
    const defaultActor_ = normalizeStr_(cfg.defaultActor) || 'system';
    const deltaSlotSoftLimitBytes_ = Number(cfg.deltaSlotSoftLimitBytes) || DEFAULT_DELTA_SLOT_SOFT_LIMIT_BYTES;
    const domainDeltaOpThreshold_ = Number(cfg.domainDeltaOpThreshold) || DEFAULT_DOMAIN_DELTA_OP_THRESHOLD;
    const enableCacheLogs_ = (cfg.enableCacheLogs !== undefined) ? Boolean(cfg.enableCacheLogs) : false;
    const driveGzipThresholdBytes_ = (Number(cfg.gzipThresholdBytes) > 0)
      ? Number(cfg.gzipThresholdBytes)
      : DEFAULT_DRIVE_GZIP_THRESHOLD_BYTES;
    const l1GzipThresholdBytes_ = (Number(cfg.l1GzipThresholdBytes) > 0)
      ? Number(cfg.l1GzipThresholdBytes)
      : DEFAULT_L1_GZIP_THRESHOLD_BYTES;

    function logCache_(msg) {
      if (enableCacheLogs_) console.log(msg);
    }

    function getL1AttemptLimit_() {
      const maxL1 = getMaxL1Bytes_();
      return canUseGzip_() ? (maxL1 * 12) : maxL1;
    }

    function shouldAttemptL1_(rawBytes, optStoredBytes, optEncoding) {
      if (rawBytes <= getL1AttemptLimit_()) return true;
      if (canUseGzip_() && optEncoding === 'gzip' && Number(optStoredBytes) > 0) {
        return Math.ceil(Number(optStoredBytes) * 1.4) <= getMaxL1Bytes_();
      }
      return false;
    }

    // Execution-scoped memory caches
    const execFolderCache_ = {};
    const execManifestCache_ = {};
    const execDomainCache_ = {};
    let execPropsMap_ = null;
    const execDeltaSlotsCache_ = {};
    let execActiveEmail_ = undefined;

    function isEnabled() {
      if (typeof cfg.isEnabled === 'function') {
        try { return Boolean(cfg.isEnabled()); } catch (e) { return true; }
      }
      return true;
    }

    function getRetentionCount_() {
      const raw = (typeof cfg.getRetentionCount === 'function') ? cfg.getRetentionCount() : cfg.retentionCount;
      const val = Number(raw);
      return (!isNaN(val) && val >= 1) ? Math.floor(val) : DEFAULT_RETENTION_COUNT;
    }

    function getMaxL1Bytes_() {
      const raw = (typeof cfg.getMaxL1Bytes === 'function') ? cfg.getMaxL1Bytes() : cfg.maxL1Bytes;
      const val = Number(raw);
      return (!isNaN(val) && val > 0) ? val : DEFAULT_MAX_L1_BYTES;
    }

    function resolvePartition_(optPartition) {
      if (typeof cfg.resolvePartition === 'function') {
        return cfg.resolvePartition(optPartition);
      }
      const p = normalizeStr_(optPartition);
      return p || defaultPartition_;
    }

    function resolvePartitionFromOpts_(opts) {
      if (!opts || typeof opts !== 'object') return resolvePartition_(undefined);
      const val = opts.partition !== undefined ? opts.partition : opts[partitionField_];
      return resolvePartition_(val);
    }

    function resolvePartitionPrefix_(partition) {
      if (typeof cfg.resolvePartitionPrefix === 'function') {
        return cfg.resolvePartitionPrefix(partition);
      }
      return sanitizeKey_(partition);
    }

    function clearExecutionCache() {
      Object.keys(execFolderCache_).forEach(k => delete execFolderCache_[k]);
      Object.keys(execManifestCache_).forEach(k => delete execManifestCache_[k]);
      Object.keys(execDomainCache_).forEach(k => delete execDomainCache_[k]);
      Object.keys(execDeltaSlotsCache_).forEach(k => delete execDeltaSlotsCache_[k]);
      execPropsMap_ = null;
      execActiveEmail_ = undefined;
    }

    // ─── REGISTRY & FOLDER MANAGEMENT ────────────────────────────────────────

    function getAllPropsMap_(forceFresh) {
      if (!forceFresh && typeof cfg.getPropsSnapshot === 'function') {
        try {
          const snap = cfg.getPropsSnapshot();
          if (snap && typeof snap === 'object') return snap;
        } catch (e) {}
      }
      if (!forceFresh && execPropsMap_) {
        return execPropsMap_;
      }
      const props = getScriptPropsSafe_();
      const fresh = props ? (props.getProperties() || {}) : {};
      execPropsMap_ = fresh;
      return fresh;
    }

    function setExecProp_(key, val) {
      if (execPropsMap_) execPropsMap_[key] = val;
    }

    function deleteExecProp_(key) {
      if (execPropsMap_ && Object.prototype.hasOwnProperty.call(execPropsMap_, key)) {
        delete execPropsMap_[key];
      }
    }

    function getCachedActiveEmail_() {
      if (execActiveEmail_ === undefined) {
        execActiveEmail_ = getSafeActiveEmail_();
      }
      return execActiveEmail_;
    }

    function getRegistry() {
      try {
        const props = getAllPropsMap_(false);
        const raw = props && props[registryPropKey_];
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') return parsed;
        }
      } catch (e) {}
      return {};
    }

    function updateRegistry_(partition, updates) {
      if (!partition || !updates || typeof updates !== 'object') return;
      try {
        const reg = getRegistry();
        if (!reg[partition] || typeof reg[partition] !== 'object') {
          reg[partition] = {};
        }
        let changed = false;
        Object.keys(updates).forEach(k => {
          if (updates[k] && reg[partition][k] !== updates[k]) {
            reg[partition][k] = updates[k];
            changed = true;
          }
        });
        if (!changed) return;

        const serialized = JSON.stringify(reg);
        const props = getScriptPropsSafe_();
        if (props) props.setProperty(registryPropKey_, serialized);
        setExecProp_(registryPropKey_, serialized);
        if (typeof cfg.updatePropsSnapshot === 'function') {
          cfg.updatePropsSnapshot({ [registryPropKey_]: serialized });
        }
      } catch (e) {
        console.warn(`DriveJsonEngine: could not update ${registryPropKey_}:`, e.message);
      }
    }

    function getFolder(optPartition, createIfMissing) {
      const partition = resolvePartition_(optPartition);
      const shouldCreate = (createIfMissing !== false);

      if (typeof cfg.getPartitionFolder === 'function') {
        const custom = cfg.getPartitionFolder(partition, shouldCreate, {
          execFolderCache: execFolderCache_,
          getRegistry: getRegistry,
          updateRegistry: updateRegistry_,
          folderName: folderName_
        });
        if (custom) return custom;
      }

      if (execFolderCache_[partition]) return execFolderCache_[partition];

      const reg = getRegistry();
      const partReg = reg[partition] || {};
      if (partReg.folderId) {
        try {
          const folder = DriveApp.getFolderById(partReg.folderId);
          if (folder && (!folder.isTrashed || !folder.isTrashed())) {
            execFolderCache_[partition] = folder;
            return folder;
          }
        } catch (e) {}
      }

      if (typeof DriveApp === 'undefined') return null;

      let rootFolder = null;
      if (typeof cfg.getRootFolder === 'function') {
        rootFolder = cfg.getRootFolder(partition, shouldCreate);
      } else if (rootFolderId_) {
        if (/^0A[a-zA-Z0-9_-]+$/.test(rootFolderId_)) {
          rootFolder = createSharedDriveRootAdapter_(rootFolderId_, rootFolderName_);
        } else {
          try {
            rootFolder = DriveApp.getFolderById(rootFolderId_);
          } catch (e) {
            rootFolder = null;
          }
          if (!rootFolder) {
            rootFolder = createSharedDriveRootAdapter_(rootFolderId_, rootFolderName_);
          }
        }
      } else {
        rootFolder = DriveApp.getRootFolder();
      }
      if (!rootFolder) return null;

      let targetFolder = null;
      if (partitionLayout_ === 'under_db') {
        let dbParent = null;
        const dbRootIt = rootFolder.getFoldersByName(folderName_);
        if (dbRootIt.hasNext()) {
          dbParent = dbRootIt.next();
        } else if (shouldCreate) {
          dbParent = rootFolder.createFolder(folderName_);
        } else {
          return null;
        }
        const partIt = dbParent.getFoldersByName(partition);
        if (partIt.hasNext()) {
          targetFolder = partIt.next();
        } else if (shouldCreate) {
          targetFolder = dbParent.createFolder(partition);
        }
      } else {
        let partParent = rootFolder;
        if (partition !== 'default') {
          const pIt = rootFolder.getFoldersByName(partition);
          if (pIt.hasNext()) {
            partParent = pIt.next();
          } else if (shouldCreate) {
            partParent = rootFolder.createFolder(partition);
          } else {
            return null;
          }
        }

        const dbIt = partParent.getFoldersByName(folderName_);
        if (dbIt.hasNext()) {
          targetFolder = dbIt.next();
        } else if (shouldCreate) {
          targetFolder = partParent.createFolder(folderName_);
        }
      }

      if (targetFolder) {
        execFolderCache_[partition] = targetFolder;
        updateRegistry_(partition, { folderId: targetFolder.getId() });
      }
      return targetFolder;
    }

    function getFolderUrl(optPartition, createIfMissing) {
      try {
        const folder = getFolder(optPartition, Boolean(createIfMissing));
        return folder ? folder.getUrl() : '';
      } catch (e) {
        return '';
      }
    }

    // ─── MANIFEST MANAGEMENT ─────────────────────────────────────────────────

    function createEmptyManifest_(partition) {
      const m = {
        schemaVersion: 1,
        updatedAt: nowIso_(),
        domains: {},
        viewCache: {}
      };
      m[partitionField_] = partition;
      return m;
    }

    function getL1ManifestKey_(partition) {
      return `${cachePrefix_}MANIFEST_${resolvePartitionPrefix_(partition)}`;
    }

    function readManifest(optPartition, createIfMissing, bypassExecCache) {
      const partition = resolvePartition_(optPartition);
      if (!bypassExecCache && execManifestCache_[partition]) {
        return execManifestCache_[partition];
      }

      if (!bypassExecCache) {
        try {
          const cache = getScriptCacheSafe_();
          if (cache) {
            const rawCached = cache.get(getL1ManifestKey_(partition));
            if (rawCached) {
              const parsedCached = parseJsonSafe_(rawCached, null);
              if (parsedCached && typeof parsedCached === 'object') {
                if (!parsedCached.domains || typeof parsedCached.domains !== 'object') parsedCached.domains = {};
                if (!parsedCached.viewCache || typeof parsedCached.viewCache !== 'object') parsedCached.viewCache = {};
                execManifestCache_[partition] = parsedCached;
                return parsedCached;
              }
            }
          }
        } catch (e) {}
      }

      const reg = getRegistry();
      const partReg = reg[partition] || {};
      let manifestFile = null;

      if (partReg.manifestFileId) {
        try {
          const f = DriveApp.getFileById(partReg.manifestFileId);
          if (f && (!f.isTrashed || !f.isTrashed())) manifestFile = f;
        } catch (e) {
          manifestFile = null;
        }
      }

      if (!manifestFile) {
        const folder = getFolder(partition, Boolean(createIfMissing));
        if (!folder) return createIfMissing ? createEmptyManifest_(partition) : null;

        const existing = folder.getFilesByName(MANIFEST_FILE_NAME);
        if (existing.hasNext()) {
          manifestFile = existing.next();
        } else if (createIfMissing) {
          const empty = createEmptyManifest_(partition);
          manifestFile = folder.createFile(MANIFEST_FILE_NAME, JSON.stringify(empty), 'application/json');
        } else {
          return null;
        }
        updateRegistry_(partition, {
          folderId: folder.getId(),
          manifestFileId: manifestFile.getId()
        });
      }

      try {
        const raw = manifestFile.getBlob().getDataAsString();
        const parsed = parseJsonSafe_(raw, null);
        if (parsed && typeof parsed === 'object') {
          if (!parsed.domains || typeof parsed.domains !== 'object') parsed.domains = {};
          if (!parsed.viewCache || typeof parsed.viewCache !== 'object') parsed.viewCache = {};
          execManifestCache_[partition] = parsed;
          try {
            const cache = getScriptCacheSafe_();
            if (cache && raw.length < 95000) cache.put(getL1ManifestKey_(partition), raw, 21600);
          } catch (e) {}
          return parsed;
        }
      } catch (e) {
        console.warn('DriveJsonEngine: failed to parse manifest.json:', e.message);
      }

      const fallback = createEmptyManifest_(partition);
      execManifestCache_[partition] = fallback;
      return fallback;
    }

    function writeManifest(optPartition, manifest) {
      const partition = resolvePartition_(optPartition);
      const folder = getFolder(partition, true);
      if (!folder) {
        throw new Error(`DriveJsonEngine: unable to resolve folder for partition ${partition}`);
      }

      const cleanManifest = Object.assign({}, manifest || createEmptyManifest_(partition));
      cleanManifest.schemaVersion = cleanManifest.schemaVersion || 1;
      cleanManifest[partitionField_] = cleanManifest[partitionField_] || partition;
      cleanManifest.updatedAt = nowIso_();
      if (!cleanManifest.domains) cleanManifest.domains = {};
      if (!cleanManifest.viewCache) cleanManifest.viewCache = {};

      const serialized = JSON.stringify(cleanManifest);
      const reg = getRegistry();
      const partReg = reg[partition] || {};
      let manifestFile = null;

      if (partReg.manifestFileId) {
        try {
          const f = DriveApp.getFileById(partReg.manifestFileId);
          if (f && (!f.isTrashed || !f.isTrashed())) {
            f.setContent(serialized);
            manifestFile = f;
          }
        } catch (e) {
          manifestFile = null;
        }
      }

      if (!manifestFile) {
        const existing = folder.getFilesByName(MANIFEST_FILE_NAME);
        if (existing.hasNext()) {
          manifestFile = existing.next();
          manifestFile.setContent(serialized);
        } else {
          manifestFile = folder.createFile(MANIFEST_FILE_NAME, serialized, 'application/json');
        }
      }

      updateRegistry_(partition, {
        folderId: folder.getId(),
        manifestFileId: manifestFile.getId()
      });
      execManifestCache_[partition] = cleanManifest;
      try {
        const cache = getScriptCacheSafe_();
        if (cache) {
          const mKey = getL1ManifestKey_(partition);
          if (serialized.length < 95000) cache.put(mKey, serialized, 21600);
          else cache.remove(mKey);
        }
      } catch (e) {}
      return cleanManifest;
    }

    // ─── L1 CACHESERVICE ACCELERATION ────────────────────────────────────────

    function getL1DomainMetaKey_(partition, domainKey) {
      return `${cachePrefix_}${resolvePartitionPrefix_(partition)}_${sanitizeKey_(domainKey)}`;
    }

    function writeL1DomainCache_(partition, domainKey, envelopeStr, optEnvelopeBytes) {
      try {
        const cache = getScriptCacheSafe_();
        if (!cache) return false;
        const maxBytes = getMaxL1Bytes_();
        const payloadStr = encodeL1Payload_(envelopeStr, l1GzipThresholdBytes_, optEnvelopeBytes);
        const precomputedBytes = (payloadStr === envelopeStr) ? optEnvelopeBytes : undefined;
        const metaKey = getL1DomainMetaKey_(partition, domainKey);
        const built = buildL1Batch_(metaKey, payloadStr, maxBytes, precomputedBytes);
        if (!built) {
          removeL1DomainCache_(partition, domainKey);
          return false;
        }
        cache.putAll(built.batch, 21600);
        return true;
      } catch (e) {
        return false;
      }
    }

    function readL1DomainCache_(partition, domainKey) {
      try {
        const cache = getScriptCacheSafe_();
        if (!cache) return null;
        const metaKey = getL1DomainMetaKey_(partition, domainKey);
        const cacheMap = cache.getAll(buildL1ReadKeys_(metaKey));
        const decoded = decodeL1FromMap_(cacheMap, metaKey);
        return decoded ? decoded.parsed : null;
      } catch (e) {
        return null;
      }
    }

    function removeL1DomainCache_(partition, domainKey) {
      try {
        const cache = getScriptCacheSafe_();
        if (!cache) return;
        const metaKey = getL1DomainMetaKey_(partition, domainKey);
        const keys = [metaKey];
        for (let i = 0; i < MAX_L1_CHUNKS; i++) {
          keys.push(`${metaKey}_p${i}`);
        }
        cache.removeAll(keys);
      } catch (e) {}
    }

    function warmDomainsFromL1(domainKeys, optPartition) {
      const t0 = Date.now();
      const warmed = {};
      if (!isEnabled() || !Array.isArray(domainKeys) || domainKeys.length === 0) return warmed;
      const cache = getScriptCacheSafe_();
      if (!cache) return warmed;

      const partition = resolvePartition_(optPartition);
      if (!execDomainCache_[partition]) execDomainCache_[partition] = {};

      const pendingDomains = [];
      const seen = new Set();
      domainKeys.forEach(dk => {
        const clean = sanitizeKey_(dk);
        if (!clean || seen.has(clean) || execDomainCache_[partition][clean]) return;
        seen.add(clean);
        pendingDomains.push(clean);
      });
      if (pendingDomains.length === 0) return warmed;

      try {
        const metaKeysByDomain = {};
        const allReadKeys = [];
        pendingDomains.forEach(d => {
          const mk = getL1DomainMetaKey_(partition, d);
          metaKeysByDomain[d] = mk;
          const keys = buildL1ReadKeys_(mk);
          for (let i = 0; i < keys.length; i++) allReadKeys.push(keys[i]);
        });

        const cacheMap = cache.getAll(allReadKeys) || {};
        const envelopesByDomain = {};

        pendingDomains.forEach(d => {
          const decoded = decodeL1FromMap_(cacheMap, metaKeysByDomain[d]);
          if (decoded && decoded.parsed && decoded.parsed.data !== undefined && decoded.parsed.meta) {
            envelopesByDomain[d] = decoded.parsed;
          }
        });

        const warmKeys = Object.keys(envelopesByDomain);
        if (warmKeys.length > 0) {
          // Single properties scan to satisfy delta checks for all warmed domains.
          getAllPropsMap_(false);
          warmKeys.forEach(d => {
            const env = envelopesByDomain[d];
            const deltaSlots = listDomainDeltaSlots_(partition, d, false);
            if (deltaSlots.length === 0) {
              execDomainCache_[partition][d] = { meta: env.meta, data: env.data, fromL1Cache: true };
            } else {
              const applied = applyDomainDeltas_(partition, d, env.data, deltaSlots);
              execDomainCache_[partition][d] = {
                meta: env.meta,
                data: applied.data,
                fromL1Cache: true,
                hasPendingDeltas: true,
                pendingDeltaOps: applied.pendingOpsCount
              };
            }
            warmed[d] = true;
          });
        }
      } catch (e) {}

      const requested = Array.isArray(domainKeys) ? domainKeys.map(k => sanitizeKey_(k)).filter(Boolean) : [];
      if (requested.length > 0) {
        const hitList = requested.filter(d => warmed[d]);
        const missList = requested.filter(d => !warmed[d]);
        logCache_(`[DriveJson] L1 WARM   | partition=${resolvePartition_(optPartition)} | hits(${hitList.length})=[${hitList.join(', ')}] | misses(${missList.length})=[${missList.join(', ')}] | ${Date.now() - t0}ms`);
      }

      return warmed;
    }

    // ─── VIEW CACHE (L1 CACHESERVICE + DRIVE OVERFLOW > 450 KB) ────────────────

    function getL1ViewMetaKey_(partition, cacheKey) {
      return `${viewPrefix_}${resolvePartitionPrefix_(partition)}_${sanitizeKey_(cacheKey)}`;
    }

    function getL1ViewScopeIdxKey_(partition, scope) {
      return `${viewIdxPrefix_}${resolvePartitionPrefix_(partition)}_${sanitizeKey_(scope)}`;
    }

    function trackViewL1KeyInScope_(cache, partition, scope, metaKey) {
      try {
        const idxKey = getL1ViewScopeIdxKey_(partition, scope);
        const raw = cache.get(idxKey);
        const list = parseJsonSafe_(raw, []);
        if (!list.includes(metaKey)) {
          list.push(metaKey);
          cache.put(idxKey, JSON.stringify(list.slice(-100)), 21600);
        }
      } catch (e) {}
    }

    function removeL1ViewCache_(partition, cleanKey) {
      try {
        const cache = getScriptCacheSafe_();
        if (!cache) return;
        const metaKey = getL1ViewMetaKey_(partition, cleanKey);
        const keys = [metaKey];
        for (let i = 0; i < MAX_L1_CHUNKS; i++) {
          keys.push(`${metaKey}_p${i}`);
        }
        cache.removeAll(keys);
      } catch (e) {}
    }

    function getViewCacheValue(cacheKey, optPartition) {
      if (!isEnabled() || !cacheKey) return null;
      const t0 = Date.now();
      const partition = resolvePartition_(optPartition);
      const cleanKey = String(cacheKey).trim();

      try {
        const cache = getScriptCacheSafe_();
        if (cache) {
          const metaKey = getL1ViewMetaKey_(partition, cleanKey);
          const cacheMap = cache.getAll(buildL1ReadKeys_(metaKey));
          const decoded = decodeL1FromMap_(cacheMap, metaKey);
          if (decoded && decoded.parsed !== null) {
            logCache_(`[DriveJson] L1 HIT    | view=${cleanKey} | partition=${partition} | chunks=${decoded.chunks} | gz=${decoded.isGz} | ${Date.now() - t0}ms`);
            return decoded.parsed;
          }
        }
      } catch (e) {}

      try {
        const manifest = readManifest(partition, false);
        const entry = manifest && manifest.viewCache && manifest.viewCache[cleanKey];
        if (!entry || !entry.fileId) return null;
        if (entry.expiresAtMs && Date.now() > Number(entry.expiresAtMs)) return null;

        const file = DriveApp.getFileById(entry.fileId);
        if (!file || (file.isTrashed && file.isTrashed())) return null;
        const parsed = parseJsonSafe_(readDriveFileTextSafe_(file, entry), null);
        if (!parsed || parsed.payload === undefined) return null;
        if (parsed.expiresAtMs && Date.now() > Number(parsed.expiresAtMs)) return null;
        logCache_(`[DriveJson] COLD READ | view=${cleanKey} | partition=${partition} | gz=${entry.encoding === 'gzip'} | ${Date.now() - t0}ms`);
        return parsed.payload;
      } catch (e) {
        return null;
      }
    }

    function setViewCacheValue(cacheKey, scope, payloadObj, ttlSeconds, optPartition) {
      if (!isEnabled() || !cacheKey || payloadObj === undefined) return false;
      const partition = resolvePartition_(optPartition);
      const cleanKey = String(cacheKey).trim();
      const cleanScope = String(scope || 'DEFAULT').trim().toUpperCase();
      const ttl = Math.max(parseInt(ttlSeconds, 10) || 600, 30);

      try {
        const jsonStr = JSON.stringify(payloadObj);
        const jsonBytes = computeByteSize_(jsonStr);
        const encodedStr = encodeL1Payload_(jsonStr, l1GzipThresholdBytes_, jsonBytes);
        const encodedBytes = (encodedStr === jsonStr) ? jsonBytes : undefined;
        const cache = getScriptCacheSafe_();
        const metaKey = getL1ViewMetaKey_(partition, cleanKey);
        const built = cache ? buildL1Batch_(metaKey, encodedStr, getMaxL1Bytes_(), encodedBytes) : null;

        if (built && cache) {
          const l1Ttl = Math.min(ttl, 21600);
          cache.putAll(built.batch, l1Ttl);
          trackViewL1KeyInScope_(cache, partition, cleanScope, metaKey);
          return true;
        }

        // Payload exceeded L1 ceiling; clear any stale L1 keys before writing Drive overflow
        removeL1ViewCache_(partition, cleanKey);

        const folder = getFolder(partition, true);
        if (!folder) return false;
        const wrapperObj = {
          key: cleanKey,
          scope: cleanScope,
          expiresAtMs: Date.now() + (ttl * 1000),
          payload: payloadObj
        };
        wrapperObj[partitionField_] = partition;
        const wrapper = JSON.stringify(wrapperObj);
        const rawBytes = computeByteSize_(wrapper);
        let fileName = `_viewcache_${sanitizeKey_(cleanKey)}.json`;
        let encoding = '';
        let file = null;

        if (rawBytes >= driveGzipThresholdBytes_ && canUseGzip_()) {
          try {
            const gzBlob = Utilities.gzip(Utilities.newBlob(wrapper, 'application/json', fileName));
            fileName = `_viewcache_${sanitizeKey_(cleanKey)}.json.gz`;
            gzBlob.setName(fileName);
            const existingGz = folder.getFilesByName(fileName);
            while (existingGz.hasNext()) {
              try { existingGz.next().setTrashed(true); } catch (e) {}
            }
            file = folder.createFile(gzBlob);
            encoding = 'gzip';
          } catch (gzErr) {
            fileName = `_viewcache_${sanitizeKey_(cleanKey)}.json`;
            encoding = '';
          }
        }

        if (!file) {
          const existing = folder.getFilesByName(fileName);
          if (existing.hasNext()) {
            file = existing.next();
            file.setContent(wrapper);
          } else {
            file = folder.createFile(fileName, wrapper, 'application/json');
          }
        }

        withScriptLock_(() => {
          const manifest = readManifest(partition, true, true);
          manifest.viewCache[cleanKey] = {
            fileId: file.getId(),
            fileName: fileName,
            encoding: encoding,
            scope: cleanScope,
            expiresAtMs: Date.now() + (ttl * 1000)
          };
          writeManifest(partition, manifest);
        }, 15000, false);
        return true;
      } catch (e) {
        console.warn(`DriveJsonEngine.setViewCacheValue error for "${cacheKey}":`, e.message);
        return false;
      }
    }

    function invalidateViewCacheScopes(scopes, optPartition, optOptions) {
      const partition = resolvePartition_(optPartition);
      const opts = optOptions || {};
      const scopeSet = new Set((Array.isArray(scopes) ? scopes : [scopes])
        .map(s => String(s || '').trim().toUpperCase())
        .filter(Boolean));
      if (scopeSet.size === 0) return;

      try {
        const cache = getScriptCacheSafe_();
        if (cache) {
          const keysToRemove = [];
          scopeSet.forEach(sc => {
            const idxKey = getL1ViewScopeIdxKey_(partition, sc);
            keysToRemove.push(idxKey);
            const raw = cache.get(idxKey);
            const metaKeys = parseJsonSafe_(raw, []);
            metaKeys.forEach(mk => {
              keysToRemove.push(mk);
              for (let i = 0; i < MAX_L1_CHUNKS; i++) {
                keysToRemove.push(`${mk}_p${i}`);
              }
            });
          });
          if (keysToRemove.length > 0) cache.removeAll(keysToRemove);
        }
      } catch (e) {}

      try {
        const manifest = readManifest(partition, false);
        if (!manifest || !manifest.viewCache) return;
        const matchingKeys = Object.keys(manifest.viewCache).filter(k => {
          const entry = manifest.viewCache[k];
          return entry && scopeSet.has(String(entry.scope || '').toUpperCase());
        });
        if (matchingKeys.length === 0) return;

        withScriptLock_(() => {
          const fresh = readManifest(partition, false, !opts.skipLock);
          if (!fresh || !fresh.viewCache) return;
          let changed = false;
          Object.keys(fresh.viewCache).forEach(k => {
            const entry = fresh.viewCache[k];
            if (entry && scopeSet.has(String(entry.scope || '').toUpperCase())) {
              if (entry.fileId) {
                try { DriveApp.getFileById(entry.fileId).setTrashed(true); } catch (e) {}
              }
              delete fresh.viewCache[k];
              changed = true;
            }
          });
          if (changed) writeManifest(partition, fresh);
        }, 15000, Boolean(opts.skipLock));
      } catch (e) {}
    }

    /**
     * Removes expired Drive view-cache overflow entries from the manifest and trashes their Drive files.
     *
     * @param {string} [optPartition]
     * @param {Object} [optOptions]
     * @returns {{ partition: string, prunedCount: number }}
     */
    function pruneExpiredViewCache(optPartition, optOptions) {
      const partition = resolvePartition_(optPartition);
      if (!isEnabled()) return { partition: partition, prunedCount: 0 };
      const opts = optOptions || {};
      const nowMs = Date.now();
      let prunedCount = 0;

      try {
        const manifest = readManifest(partition, false);
        if (!manifest || !manifest.viewCache) return { partition: partition, prunedCount: 0 };
        const hasExpired = Object.keys(manifest.viewCache).some(k => {
          const entry = manifest.viewCache[k];
          return entry && entry.expiresAtMs && nowMs > Number(entry.expiresAtMs);
        });
        if (!hasExpired) return { partition: partition, prunedCount: 0 };

        withScriptLock_(() => {
          const fresh = readManifest(partition, false, !opts.skipLock);
          if (!fresh || !fresh.viewCache) return;
          let changed = false;
          Object.keys(fresh.viewCache).forEach(k => {
            const entry = fresh.viewCache[k];
            if (entry && entry.expiresAtMs && nowMs > Number(entry.expiresAtMs)) {
              if (entry.fileId) {
                try {
                  const f = DriveApp.getFileById(entry.fileId);
                  if (f && (!f.isTrashed || !f.isTrashed())) f.setTrashed(true);
                } catch (e) {}
              }
              delete fresh.viewCache[k];
              prunedCount++;
              changed = true;
            }
          });
          if (changed) writeManifest(partition, fresh);
        }, 15000, Boolean(opts.skipLock));
      } catch (e) {}

      return { partition: partition, prunedCount: prunedCount };
    }

    // ─── DOMAIN SNAPSHOT WRITE / ROLLBACK / READ ─────────────────────────────

    function writeDomainSnapshot(domainKey, dataObj, options) {
      if (!domainKey || dataObj === undefined || dataObj === null) {
        throw new Error('DriveJsonEngine.writeDomainSnapshot requires domainKey and dataObj.');
      }
      const opts = options || {};
      const partition = resolvePartitionFromOpts_(opts);
      const cleanDomain = sanitizeKey_(domainKey);
      const retention = (opts.retentionCount !== undefined)
        ? Math.max(parseInt(opts.retentionCount, 10) || 1, 1)
        : getRetentionCount_();

      const folder = getFolder(partition, true);
      if (!folder) {
        throw new Error(`DriveJsonEngine: unable to resolve folder for ${partition}`);
      }

      const writeStartMs = Date.now();
      const serialized = JSON.stringify(dataObj);
      const rawByteSize = computeByteSize_(serialized);
      const checksum = computeDigest_(serialized);
      const stamp = nowTimestampCompact_();
      let fileName = `${cleanDomain}_${stamp}.json`;
      let createdFile = null;
      let storedByteSize = rawByteSize;
      let encoding = '';

      if (rawByteSize >= driveGzipThresholdBytes_ && !opts.disableGzip && canUseGzip_()) {
        try {
          const gzBlob = Utilities.gzip(Utilities.newBlob(serialized, 'application/json', fileName));
          fileName = `${cleanDomain}_${stamp}.json.gz`;
          gzBlob.setName(fileName);
          createdFile = folder.createFile(gzBlob);
          storedByteSize = gzBlob.getBytes().length;
          encoding = 'gzip';
        } catch (gzErr) {
          fileName = `${cleanDomain}_${stamp}.json`;
          createdFile = folder.createFile(fileName, serialized, 'application/json');
          storedByteSize = rawByteSize;
          encoding = '';
        }
      } else {
        createdFile = folder.createFile(fileName, serialized, 'application/json');
      }
      const newFileId = createdFile.getId();

      const newEntry = {
        domainKey: cleanDomain,
        fileId: newFileId,
        fileName: fileName,
        updatedAt: nowIso_(),
        localUpdatedAt: nowLocalTimestamp_(),
        byteSize: storedByteSize,
        rawByteSize: rawByteSize,
        encoding: encoding,
        checksum: checksum,
        recordCount: (opts.recordCount !== undefined) ? Number(opts.recordCount) : null,
        history: []
      };

      let filesToTrash = [];
      let conflictErrMsg = '';
      const expectedUpdatedAt = (opts.expectedUpdatedAt !== undefined && opts.expectedUpdatedAt !== null)
        ? String(opts.expectedUpdatedAt).trim()
        : '';
      withScriptLock_(() => {
        const manifest = readManifest(partition, true, true);
        const prevEntry = manifest.domains[cleanDomain];
        if (expectedUpdatedAt && !opts.forceOverwrite && prevEntry && prevEntry.updatedAt && String(prevEntry.updatedAt) !== expectedUpdatedAt) {
          conflictErrMsg = `DriveJsonEngine conflict on "${cleanDomain}": expected updatedAt=${expectedUpdatedAt}, actual=${prevEntry.updatedAt}`;
          return;
        }
        const prevHistory = [];

        if (prevEntry && prevEntry.fileId) {
          prevHistory.push({
            fileId: prevEntry.fileId,
            fileName: prevEntry.fileName || '',
            updatedAt: prevEntry.updatedAt || '',
            byteSize: prevEntry.byteSize || 0,
            checksum: prevEntry.checksum || ''
          });
          if (Array.isArray(prevEntry.history)) {
            prevEntry.history.forEach(h => {
              if (h && h.fileId && h.fileId !== prevEntry.fileId) prevHistory.push(h);
            });
          }
        }

        const keepHistoryCount = Math.max(retention - 1, 0);
        newEntry.history = prevHistory.slice(0, keepHistoryCount);
        filesToTrash = prevHistory.slice(keepHistoryCount);
        manifest.domains[cleanDomain] = newEntry;
        writeManifest(partition, manifest);

        if (!execDomainCache_[partition]) execDomainCache_[partition] = {};
        execDomainCache_[partition][cleanDomain] = {
          meta: newEntry,
          data: dataObj,
          fromL1Cache: false
        };

        if (opts.pruneDeltas !== false) {
          if (opts.compactedOpIds || opts.keepDeltasAfterTs !== undefined) {
            pruneDomainDeltas_(partition, cleanDomain, opts.keepDeltasAfterTs, opts.compactedOpIds, true);
          } else if (opts.pruneAllDeltas === true) {
            pruneDomainDeltas_(partition, cleanDomain, null, null, true);
          } else {
            const cutoffTs = (opts.snapshotReadTs !== undefined)
              ? Number(opts.snapshotReadTs)
              : writeStartMs;
            pruneDomainDeltas_(partition, cleanDomain, cutoffTs, null, true);
          }
        }

        // Fold version bump into the same ScriptLock acquisition as the manifest swap.
        if (!opts.skipVersionBump) {
          bumpVersion(opts.versionKind || 'driveJson', partition, opts.actorEmail || '', {
            skipLock: true,
            skipLeaseCheck: true,
            markRefresh: Boolean(opts.markRefresh)
          });
        }
      }, 15000, Boolean(opts.skipLock));

      if (conflictErrMsg) {
        try {
          if (createdFile && (!createdFile.isTrashed || !createdFile.isTrashed())) createdFile.setTrashed(true);
        } catch (e) {}
        const err = new Error(conflictErrMsg);
        err.code = 'CONFLICT';
        throw err;
      }

      // Warm L1 cache outside ScriptLock so Gzip + Base64 + CacheService.putAll never block concurrent writers.
      // Reuse `serialized` and `rawByteSize` directly to avoid a second JSON.stringify / byte scan.
      const shouldWarmL1 = (opts.warmL1 !== false) && shouldAttemptL1_(rawByteSize, newEntry.byteSize, newEntry.encoding);
      if (shouldWarmL1) {
        const metaJson = JSON.stringify(newEntry);
        const envelope = `{"meta":${metaJson},"data":${serialized}}`;
        writeL1DomainCache_(partition, cleanDomain, envelope, rawByteSize + computeByteSize_(metaJson) + 18);
      } else {
        removeL1DomainCache_(partition, cleanDomain);
      }

      filesToTrash.forEach(old => {
        if (!old || !old.fileId || old.fileId === newFileId) return;
        try {
          const f = DriveApp.getFileById(old.fileId);
          if (f && (!f.isTrashed || !f.isTrashed())) f.setTrashed(true);
        } catch (e) {}
      });

      return newEntry;
    }

    function mergeDomainSnapshot(domainKey, baseObj, incomingObj, options) {
      if (!domainKey || incomingObj === undefined || incomingObj === null) {
        throw new Error('DriveJsonEngine.mergeDomainSnapshot requires domainKey and incomingObj.');
      }
      const opts = options || {};
      const partition = resolvePartitionFromOpts_(opts);
      const cleanDomain = sanitizeKey_(domainKey);

      return withScriptLock_(() => {
        const readStartMs = Date.now();
        const currentSnap = readDomainSnapshot(cleanDomain, {
          partition: partition,
          bypassCache: true
        });
        const currentData = currentSnap ? currentSnap.data : null;
        const mergeRes = threeWayMerge_(baseObj, currentData, incomingObj, opts.mergeOptions || {});

        if (mergeRes.hasConflicts && !opts.forceOverwrite) {
          return {
            ok: false,
            conflict: true,
            conflicts: mergeRes.conflicts,
            serverData: currentData,
            serverMeta: currentSnap ? currentSnap.meta : null,
            mergeResult: mergeRes
          };
        }

        const dataToWrite = (mergeRes.hasConflicts && opts.forceOverwrite)
          ? incomingObj
          : mergeRes.merged;
        const writeOpts = Object.assign({}, opts, {
          partition: partition,
          skipLock: true,
          snapshotReadTs: readStartMs
        });
        const entry = writeDomainSnapshot(cleanDomain, dataToWrite, writeOpts);
        return {
          ok: true,
          conflict: false,
          merged: mergeRes.autoMerged,
          data: dataToWrite,
          meta: entry,
          mergeResult: mergeRes
        };
      }, 15000, Boolean(opts.skipLock));
    }

    function rollbackDomainSnapshot(domainKey, targetFileId, optPartition) {
      if (!domainKey || !targetFileId) {
        throw new Error('DriveJsonEngine.rollbackDomainSnapshot requires domainKey and targetFileId.');
      }
      const partition = resolvePartition_(optPartition);
      const cleanDomain = sanitizeKey_(domainKey);

      const file = DriveApp.getFileById(targetFileId);
      if (!file || (file.isTrashed && file.isTrashed())) {
        throw new Error(`Target snapshot file ${targetFileId} is missing or trashed.`);
      }
      const raw = readDriveFileTextSafe_(file);
      const parsed = parseJsonSafe_(raw, null);
      if (parsed === null) {
        throw new Error(`Target snapshot file ${targetFileId} contains invalid JSON.`);
      }

      const byteSize = computeByteSize_(raw);
      const checksum = computeDigest_(raw);
      let restoredMeta = null;

      withScriptLock_(() => {
        const manifest = readManifest(partition, true, true);
        const current = manifest.domains[cleanDomain];
        const history = [];
        if (current && current.fileId && current.fileId !== targetFileId) {
          history.push({
            fileId: current.fileId,
            fileName: current.fileName || '',
            updatedAt: current.updatedAt || '',
            byteSize: current.byteSize || 0,
            checksum: current.checksum || ''
          });
        }
        if (current && Array.isArray(current.history)) {
          current.history.forEach(h => {
            if (h && h.fileId && h.fileId !== targetFileId && h.fileId !== (current && current.fileId)) {
              history.push(h);
            }
          });
        }

        const targetFileName = file.getName();
        const isGzTarget = /\.gz$/i.test(String(targetFileName || ''));
        restoredMeta = {
          domainKey: cleanDomain,
          fileId: targetFileId,
          fileName: targetFileName,
          updatedAt: nowIso_(),
          localUpdatedAt: nowLocalTimestamp_(),
          byteSize: (typeof file.getSize === 'function' && file.getSize() > 0) ? file.getSize() : byteSize,
          rawByteSize: byteSize,
          encoding: isGzTarget ? 'gzip' : '',
          checksum: checksum,
          recordCount: (current && current.recordCount !== undefined) ? current.recordCount : null,
          history: history.slice(0, Math.max(getRetentionCount_() - 1, 0))
        };
        manifest.domains[cleanDomain] = restoredMeta;
        writeManifest(partition, manifest);
      }, 15000, false);

      if (!execDomainCache_[partition]) execDomainCache_[partition] = {};
      execDomainCache_[partition][cleanDomain] = {
        meta: restoredMeta,
        data: parsed,
        fromL1Cache: false
      };

      removeL1DomainCache_(partition, cleanDomain);
      if (shouldAttemptL1_(byteSize, restoredMeta.byteSize, restoredMeta.encoding)) {
        writeL1DomainCache_(partition, cleanDomain, `{"meta":${JSON.stringify(restoredMeta)},"data":${raw}}`);
      }
      pruneDomainDeltas_(partition, cleanDomain, null, null, false);
      bumpVersion('driveJson', partition, '', { markRefresh: true });
      return restoredMeta;
    }

    function readDomainSnapshot(domainKey, options) {
      if (!domainKey) return null;
      const opts = options || {};
      const partition = resolvePartitionFromOpts_(opts);
      const cleanDomain = sanitizeKey_(domainKey);

      if (!opts.bypassCache && !opts.rawBaseOnly && execDomainCache_[partition] && execDomainCache_[partition][cleanDomain]) {
        return execDomainCache_[partition][cleanDomain];
      }

      let baseSnap = null;
      const t0 = Date.now();
      if (!opts.bypassCache) {
        const l1 = readL1DomainCache_(partition, cleanDomain);
        if (l1 && l1.data !== undefined && l1.meta) {
          baseSnap = { meta: l1.meta, data: l1.data, fromL1Cache: true };
          logCache_(`[DriveJson] L1 HIT    | domain=${cleanDomain} | partition=${partition} | ${Date.now() - t0}ms`);
        }
      }

      if (!baseSnap) {
        const manifest = readManifest(partition, false, Boolean(opts.bypassCache));
        const entry = manifest && manifest.domains && manifest.domains[cleanDomain];
        if (entry && entry.fileId) {
          try {
            const file = DriveApp.getFileById(entry.fileId);
            if (file && (!file.isTrashed || !file.isTrashed())) {
              const raw = readDriveFileTextSafe_(file, entry);
              const parsed = parseJsonSafe_(raw, null);
              if (parsed !== null) {
                baseSnap = { meta: entry, data: parsed, fromL1Cache: false };
                const rawBytes = Number(entry.rawByteSize) || computeByteSize_(raw);
                let rewarmedL1 = false;
                if (shouldAttemptL1_(rawBytes, entry.byteSize, entry.encoding)) {
                  const metaJson = JSON.stringify(entry);
                  const envelope = `{"meta":${metaJson},"data":${raw}}`;
                  rewarmedL1 = writeL1DomainCache_(partition, cleanDomain, envelope, rawBytes + computeByteSize_(metaJson) + 18);
                }
                const storedKb = Math.round((Number(entry.byteSize) || rawBytes) / 1024);
                const rawKb = Math.round(rawBytes / 1024);
                const sizeTag = (entry.encoding === 'gzip') ? `${rawKb}KB->${storedKb}KB(gz)` : `${rawKb}KB`;
                logCache_(`[DriveJson] COLD READ | domain=${cleanDomain} | partition=${partition} | ${sizeTag} | rewarmedL1=${rewarmedL1} | ${Date.now() - t0}ms`);
              }
            }
          } catch (e) {
            console.warn(`DriveJsonEngine.readDomainSnapshot(${cleanDomain}) failed:`, e.message);
            return null;
          }
        }
      }

      if (opts.rawBaseOnly) return baseSnap;

      const deltaSlots = listDomainDeltaSlots_(partition, cleanDomain, Boolean(opts.bypassCache));
      if (deltaSlots.length === 0) {
        if (!baseSnap) return null;
        if (!execDomainCache_[partition]) execDomainCache_[partition] = {};
        execDomainCache_[partition][cleanDomain] = baseSnap;
        return baseSnap;
      }

      const applied = applyDomainDeltas_(partition, cleanDomain, baseSnap ? baseSnap.data : null, deltaSlots);
      const result = {
        meta: (baseSnap && baseSnap.meta) || {
          domainKey: cleanDomain,
          fileId: '',
          fileName: '',
          updatedAt: nowIso_()
        },
        data: applied.data,
        fromL1Cache: Boolean(baseSnap && baseSnap.fromL1Cache),
        hasPendingDeltas: true,
        pendingDeltaOps: applied.pendingOpsCount
      };
      if (!execDomainCache_[partition]) execDomainCache_[partition] = {};
      execDomainCache_[partition][cleanDomain] = result;
      return result;
    }

    function readDomainData(domainKey, options) {
      const snap = readDomainSnapshot(domainKey, options);
      return snap ? snap.data : null;
    }

    // ─── SHARDED SCRIPTPROPERTIES DELTA LOG + COMPACTION ─────────────────────

    function readRawDeltaProp_(props, key, allProps) {
      if (allProps && typeof allProps === 'object') {
        return Object.prototype.hasOwnProperty.call(allProps, key) ? allProps[key] : null;
      }
      return props ? props.getProperty(key) : null;
    }

    function isPropertyQuotaError_(err) {
      const msg = String((err && err.message) || err || '').toLowerCase();
      return msg.includes('property storage quota') || (msg.includes('property') && msg.includes('quota'));
    }

    function writeRawDeltaProp_(props, key, valStr) {
      if (!props) return;
      props.setProperty(key, valStr);
      setExecProp_(key, valStr);
      if (typeof cfg.updatePropsSnapshot === 'function') {
        cfg.updatePropsSnapshot({ [key]: valStr });
      }
    }

    function deleteRawDeltaProp_(props, key, allProps) {
      if (!props) return;
      try { props.deleteProperty(key); } catch (e) {}
      deleteExecProp_(key);
      if (allProps && Object.prototype.hasOwnProperty.call(allProps, key)) {
        delete allProps[key];
      }
      if (typeof cfg.updatePropsSnapshot === 'function') {
        try {
          const snap = cfg.getPropsSnapshot ? cfg.getPropsSnapshot() : null;
          if (snap && Object.prototype.hasOwnProperty.call(snap, key)) delete snap[key];
        } catch (e) {}
      }
    }

    function hashDeltaShard_(str, bucketCount) {
      const s = String(str || '').trim().toLowerCase();
      let hash = 2166136261;
      for (let i = 0; i < s.length; i++) {
        hash ^= s.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return (hash >>> 0) % Math.max(Number(bucketCount) || 16, 1);
    }

    function getDeltaDomainPrefix_(partition, domainKey) {
      return `${deltaPropPrefix_}${sanitizeKey_(resolvePartitionPrefix_(partition))}_${sanitizeKey_(domainKey)}_`;
    }

    function resolveActor_(optActorEmail) {
      const explicit = normalizeStr_(optActorEmail);
      if (explicit) return explicit;
      if (typeof cfg.resolveActor === 'function') {
        try {
          const custom = normalizeStr_(cfg.resolveActor());
          if (custom) return custom;
        } catch (e) {}
      }
      return getCachedActiveEmail_() || defaultActor_;
    }

    function resolveDeltaSlotKey_(partition, domainKey, options) {
      const opts = options || {};
      const prefix = getDeltaDomainPrefix_(partition, domainKey);
      if (opts.shardKey) {
        const shardCount = Math.max(Number(opts.shardCount || opts.shardBuckets) || 16, 1);
        const bucket = hashDeltaShard_(opts.shardKey, shardCount);
        return `${prefix}s${bucket}`;
      }
      const actor = resolveActor_(opts.actorEmail).toLowerCase();
      return `${prefix}u_${computeDigest_(actor).slice(0, 10)}`;
    }

    function getDeltaCacheKey_(partition, domainKey) {
      return `${partition}\0${sanitizeKey_(domainKey)}`;
    }

    function invalidateDeltaSlotsCache_(partition, domainKey) {
      delete execDeltaSlotsCache_[getDeltaCacheKey_(partition, domainKey)];
    }

    function listDomainDeltaSlots_(partition, domainKey, forceFreshProps) {
      const ck = getDeltaCacheKey_(partition, domainKey);
      if (!forceFreshProps && execDeltaSlotsCache_[ck]) {
        return execDeltaSlotsCache_[ck];
      }
      const prefix = getDeltaDomainPrefix_(partition, domainKey);
      const allProps = getAllPropsMap_(Boolean(forceFreshProps));
      const slots = [];

      Object.keys(allProps).forEach(k => {
        if (!k.startsWith(prefix)) return;
        const raw = allProps[k];
        if (!raw) return;
        const parsed = parseJsonSafe_(raw, null);
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.ops)) return;
        slots.push({
          slotKey: k,
          byteSize: computeByteSize_(raw),
          data: parsed
        });
      });

      slots.sort((a, b) => String(a.slotKey).localeCompare(String(b.slotKey)));
      execDeltaSlotsCache_[ck] = slots;
      return slots;
    }

    function createDefaultDomainBase_(partition, domainKey) {
      if (typeof cfg.createDomainBase === 'function') {
        return cfg.createDomainBase(partition, domainKey);
      }
      const base = { updatedAt: nowIso_() };
      base[partitionField_] = partition;
      return base;
    }

    function applyDomainDeltas_(partition, domainKey, baseData, optSlots) {
      const slots = Array.isArray(optSlots) ? optSlots : listDomainDeltaSlots_(partition, domainKey, false);
      if (!slots || slots.length === 0) {
        return {
          data: baseData,
          hasPendingDeltas: false,
          pendingOpsCount: 0,
          pendingSlotsCount: 0,
          pendingBytes: 0
        };
      }

      const allOps = [];
      let pendingBytes = 0;
      slots.forEach(slot => {
        pendingBytes += Number(slot.byteSize) || 0;
        const ops = (slot.data && Array.isArray(slot.data.ops)) ? slot.data.ops : [];
        ops.forEach(op => {
          if (op && typeof op === 'object') allOps.push(op);
        });
      });

      if (allOps.length === 0) {
        return {
          data: baseData,
          hasPendingDeltas: false,
          pendingOpsCount: 0,
          pendingSlotsCount: slots.length,
          pendingBytes: pendingBytes
        };
      }

      allOps.sort((a, b) => {
        const tsCmp = (Number(a.ts) || 0) - (Number(b.ts) || 0);
        if (tsCmp !== 0) return tsCmp;
        return String(a.id || '').localeCompare(String(b.id || ''));
      });

      const startingBase = (baseData && typeof baseData === 'object')
        ? baseData
        : createDefaultDomainBase_(partition, domainKey);

      const nextState = (typeof cfg.applyDomainDeltas === 'function')
        ? cfg.applyDomainDeltas(partition, domainKey, startingBase, allOps, {
          nowIso: nowIso_,
          nowLocalTimestamp: nowLocalTimestamp_,
          normalizeStr: normalizeStr_
        })
        : defaultApplyDeltas_(partition, domainKey, startingBase, allOps);

      return {
        data: nextState,
        hasPendingDeltas: true,
        pendingOpsCount: allOps.length,
        pendingSlotsCount: slots.length,
        pendingBytes: pendingBytes
      };
    }

    function pruneDomainDeltas_(partition, domainKey, keepDeltasAfterTs, compactedOpIds, skipLock) {
      const hasFilter = (keepDeltasAfterTs !== undefined && keepDeltasAfterTs !== null) || Boolean(compactedOpIds && compactedOpIds.size > 0);
      const props = getScriptPropsSafe_();
      if (!props) return 0;

      return withScriptLock_(() => {
        const slots = listDomainDeltaSlots_(partition, domainKey, true);
        if (slots.length === 0) return 0;
        const allProps = execPropsMap_ || getAllPropsMap_(false);
        let remainingOps = 0;

        slots.forEach(slot => {
          if (!hasFilter) {
            deleteRawDeltaProp_(props, slot.slotKey, allProps);
            return;
          }
          const ops = (slot.data && Array.isArray(slot.data.ops)) ? slot.data.ops : [];
          const kept = ops.filter(op => {
            if (!op) return false;
            if (compactedOpIds && compactedOpIds.size > 0) {
              return !compactedOpIds.has(op.id);
            }
            return Number(op.ts) > Number(keepDeltasAfterTs);
          });
          if (kept.length === 0) {
            deleteRawDeltaProp_(props, slot.slotKey, allProps);
          } else {
            remainingOps += kept.length;
            if (kept.length !== ops.length) {
              const nextDoc = Object.assign({}, slot.data, {
                updatedAtMs: Date.now(),
                ops: kept
              });
              writeRawDeltaProp_(props, slot.slotKey, JSON.stringify(nextDoc));
            }
          }
        });
        invalidateDeltaSlotsCache_(partition, domainKey);
        return remainingOps;
      }, 15000, Boolean(skipLock));
    }

    function appendDomainDelta(domainKey, opsInput, options) {
      if (!domainKey) {
        throw new Error('DriveJsonEngine.appendDomainDelta requires domainKey.');
      }
      const opts = options || {};
      const partition = resolvePartitionFromOpts_(opts);
      const cleanDomain = sanitizeKey_(domainKey);
      const rawOps = Array.isArray(opsInput) ? opsInput : (opsInput ? [opsInput] : []);
      if (rawOps.length === 0) {
        return { appendedCount: 0, slotKey: '', slotBytes: 0, domainPendingOps: 0 };
      }

      const baseNow = Date.now();
      const stampedOps = rawOps.map(op => {
        const copy = Object.assign({}, op || {});
        if (!copy.id) copy.id = `dop_${baseNow}_${++globalOpSeq_}`;
        if (!copy.ts) copy.ts = baseNow;
        return copy;
      });

      const slotKey = resolveDeltaSlotKey_(partition, cleanDomain, opts);
      const props = getScriptPropsSafe_();
      if (!props) {
        throw new Error('PropertiesService is unavailable for DriveJsonEngine.appendDomainDelta.');
      }

      const actorStr = normalizeStr_(opts.actorEmail || (opts.shardKey ? `shard:${opts.shardKey}` : resolveActor_('')));
      const hardLimitBytes = Number(cfg.deltaSlotHardLimitBytes) || DEFAULT_DELTA_SLOT_HARD_LIMIT_BYTES;
      const makeSlotDoc = (targetKey, opsArr) => {
        const doc = {
          v: 1,
          slotKey: targetKey,
          domainKey: cleanDomain,
          actor: actorStr,
          updatedAtMs: Date.now(),
          ops: opsArr
        };
        doc[partitionField_] = partition;
        return doc;
      };

      let writtenSlotKey = slotKey;
      let slotBytes = 0;
      let domainPendingOps = 0;
      let forceCompact = false;
      let needsDirectSnapshot = false;

      withScriptLock_(() => {
        const allProps = getAllPropsMap_(true);
        const existingRaw = readRawDeltaProp_(props, slotKey, allProps);
        const existingDoc = existingRaw ? parseJsonSafe_(existingRaw, null) : null;
        const existingOps = (existingDoc && Array.isArray(existingDoc.ops)) ? existingDoc.ops.slice() : [];
        const mergedOps = existingOps.concat(stampedOps);

        const mergedSerialized = JSON.stringify(makeSlotDoc(slotKey, mergedOps));
        const mergedBytes = computeByteSize_(mergedSerialized);

        try {
          if (mergedBytes <= hardLimitBytes) {
            writtenSlotKey = slotKey;
            slotBytes = mergedBytes;
            writeRawDeltaProp_(props, slotKey, mergedSerialized);
          } else {
            const overflowKey = existingOps.length > 0
              ? `${slotKey}_ov_${baseNow}_${++globalOpSeq_}`
              : slotKey;
            const soloSerialized = JSON.stringify(makeSlotDoc(overflowKey, stampedOps));
            const soloBytes = computeByteSize_(soloSerialized);

            if (soloBytes <= hardLimitBytes && existingOps.length > 0) {
              writtenSlotKey = overflowKey;
              slotBytes = soloBytes;
              forceCompact = true;
              writeRawDeltaProp_(props, overflowKey, soloSerialized);
            } else {
              needsDirectSnapshot = true;
            }
          }
        } catch (propErr) {
          if (isPropertyQuotaError_(propErr)) {
            console.warn(`DriveJsonEngine: ScriptProperties quota exceeded while appending "${cleanDomain}"; falling back to direct Drive snapshot.`);
            needsDirectSnapshot = true;
          } else {
            throw propErr;
          }
        }

        if (!needsDirectSnapshot) {
          allProps[writtenSlotKey] = (writtenSlotKey === slotKey) ? mergedSerialized : JSON.stringify(makeSlotDoc(writtenSlotKey, stampedOps));
          const prefix = getDeltaDomainPrefix_(partition, cleanDomain);
          Object.keys(allProps).forEach(k => {
            if (!k.startsWith(prefix)) return;
            const raw = allProps[k];
            if (!raw) return;
            const parsed = parseJsonSafe_(raw, null);
            if (parsed && Array.isArray(parsed.ops)) {
              domainPendingOps += parsed.ops.length;
            }
          });
          // Fold version bump into the same ScriptLock acquisition when appending normally.
          if (!opts.skipVersionBump) {
            bumpVersion(opts.versionKind || 'customizations', partition, opts.actorEmail || '', {
              skipLock: true,
              skipLeaseCheck: true
            });
          }
        }
      }, 15000, Boolean(opts.skipLock));

      invalidateDeltaSlotsCache_(partition, cleanDomain);
      if (execDomainCache_[partition]) {
        delete execDomainCache_[partition][cleanDomain];
      }

      if (Array.isArray(opts.cacheScopes) && opts.cacheScopes.length > 0) {
        invalidateViewCacheScopes(opts.cacheScopes, partition, { skipLock: Boolean(opts.skipLock) });
      }

      if (needsDirectSnapshot) {
        const baseSnap = readDomainSnapshot(cleanDomain, {
          partition: partition,
          bypassCache: true,
          rawBaseOnly: true
        });
        const slots = listDomainDeltaSlots_(partition, cleanDomain, true);
        const compactedOpIds = new Set();
        slots.forEach(s => {
          const ops = (s.data && Array.isArray(s.data.ops)) ? s.data.ops : [];
          ops.forEach(op => { if (op && op.id) compactedOpIds.add(op.id); });
        });
        const syntheticSlot = { slotKey: '__direct__', byteSize: 0, data: { ops: stampedOps } };
        const applied = applyDomainDeltas_(partition, cleanDomain, baseSnap ? baseSnap.data : null, slots.concat([syntheticSlot]));
        const entry = writeDomainSnapshot(cleanDomain, applied.data, {
          partition: partition,
          skipLock: Boolean(opts.skipLock),
          pruneDeltas: compactedOpIds.size > 0,
          compactedOpIds: compactedOpIds.size > 0 ? compactedOpIds : undefined,
          skipVersionBump: Boolean(opts.skipVersionBump),
          versionKind: opts.versionKind || 'customizations',
          actorEmail: opts.actorEmail || ''
        });
        return {
          appendedCount: stampedOps.length,
          slotKey: '',
          slotBytes: 0,
          domainPendingOps: 0,
          compactedDirectSnapshot: true,
          fileId: entry.fileId,
          byteSize: entry.byteSize
        };
      }

      let compactionResult = null;
      if (opts.autoCompact !== false && (forceCompact || slotBytes >= deltaSlotSoftLimitBytes_ || domainPendingOps >= domainDeltaOpThreshold_)) {
        try {
          compactionResult = compactDomainDeltas(cleanDomain, {
            partition: partition,
            skipLock: Boolean(opts.skipLock),
            nonBlockingLease: true,
            skipVersionBump: true
          });
        } catch (e) {
          console.warn(`DriveJsonEngine auto-compaction warning for "${cleanDomain}":`, e.message);
        }
      }

      return {
        appendedCount: stampedOps.length,
        slotKey: writtenSlotKey,
        slotBytes: slotBytes,
        domainPendingOps: domainPendingOps,
        compaction: compactionResult
      };
    }

    function compactDomainDeltas(domainKey, options) {
      if (!domainKey) return { compacted: false, reason: 'missing_domain' };
      const opts = options || {};
      const partition = resolvePartitionFromOpts_(opts);
      const cleanDomain = sanitizeKey_(domainKey);
      const leaseKey = `${compactLeasePrefix_}${sanitizeKey_(resolvePartitionPrefix_(partition))}_${cleanDomain}`;

      const cache = opts.nonBlockingLease ? getScriptCacheSafe_() : null;
      if (cache) {
        try {
          if (cache.get(leaseKey)) {
            return { compacted: false, domainKey: cleanDomain, reason: 'lease_active' };
          }
          cache.put(leaseKey, nowIso_(), 120);
        } catch (e) {}
      }

      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const slots = listDomainDeltaSlots_(partition, cleanDomain, true);
          if (slots.length === 0) {
            return { compacted: false, domainKey: cleanDomain, reason: 'no_pending_deltas', opsCompacted: 0 };
          }

          const baseSnap = readDomainSnapshot(cleanDomain, {
            partition: partition,
            bypassCache: true,
            rawBaseOnly: true
          });
          const applied = applyDomainDeltas_(partition, cleanDomain, baseSnap ? baseSnap.data : null, slots);
          if (!applied.hasPendingDeltas || !applied.data) {
            return { compacted: false, domainKey: cleanDomain, reason: 'no_ops', opsCompacted: 0 };
          }

          const compactedOpIds = new Set();
          slots.forEach(s => {
            const ops = (s.data && Array.isArray(s.data.ops)) ? s.data.ops : [];
            ops.forEach(op => {
              if (op && op.id) compactedOpIds.add(op.id);
            });
          });

          try {
            const entry = writeDomainSnapshot(cleanDomain, applied.data, {
              partition: partition,
              skipLock: Boolean(opts.skipLock),
              expectedUpdatedAt: (baseSnap && baseSnap.meta && baseSnap.meta.updatedAt) ? baseSnap.meta.updatedAt : undefined,
              compactedOpIds: compactedOpIds,
              skipVersionBump: Boolean(opts.skipVersionBump),
              versionKind: opts.versionKind || 'customizations',
              actorEmail: opts.actorEmail || ''
            });

            return {
              compacted: true,
              domainKey: cleanDomain,
              opsCompacted: applied.pendingOpsCount,
              slotsCleared: slots.length,
              fileId: entry.fileId,
              byteSize: entry.byteSize
            };
          } catch (err) {
            if (err && err.code === 'CONFLICT' && attempt === 0) {
              continue;
            }
            throw err;
          }
        }
      } finally {
        if (cache) {
          try { cache.remove(leaseKey); } catch (e) {}
        }
      }
    }

    function getPendingDeltaSummary(optPartition) {
      const partition = resolvePartition_(optPartition);
      const shortPrefix = sanitizeKey_(resolvePartitionPrefix_(partition));
      const partPrefix = `${deltaPropPrefix_}${shortPrefix}_`;
      const allProps = getAllPropsMap_(true);
      const byDomain = {};
      let totalSlots = 0;
      let totalOps = 0;
      let totalBytes = 0;

      Object.keys(allProps).forEach(k => {
        if (!k.startsWith(partPrefix)) return;
        const raw = allProps[k];
        if (!raw) return;
        const parsed = parseJsonSafe_(raw, null);
        if (!parsed || typeof parsed !== 'object') return;
        const domainKey = sanitizeKey_(parsed.domainKey || 'unknown');
        const opsCount = Array.isArray(parsed.ops) ? parsed.ops.length : 0;
        const b = computeByteSize_(raw);
        if (!byDomain[domainKey]) {
          byDomain[domainKey] = { domainKey: domainKey, slots: 0, ops: 0, bytes: 0 };
        }
        byDomain[domainKey].slots += 1;
        byDomain[domainKey].ops += opsCount;
        byDomain[domainKey].bytes += b;
        totalSlots += 1;
        totalOps += opsCount;
        totalBytes += b;
      });

      return {
        partition: partition,
        totalSlots: totalSlots,
        totalOps: totalOps,
        totalBytes: totalBytes,
        formattedTotalSize: formatBytes_(totalBytes),
        byDomain: byDomain
      };
    }

    function compactAllPendingDeltas(optPartition, options) {
      const partition = resolvePartition_(optPartition);
      const opts = options || {};
      const summary = getPendingDeltaSummary(partition);
      const domainKeys = Object.keys(summary.byDomain);
      const results = [];
      let compactedCount = 0;
      let opsCompacted = 0;

      domainKeys.forEach(dk => {
        const res = compactDomainDeltas(dk, Object.assign({}, opts, { partition: partition }));
        results.push(res);
        if (res && res.compacted) {
          compactedCount += 1;
          opsCompacted += (res.opsCompacted || 0);
        }
      });

      if (compactedCount > 0 && !opts.skipVersionBump) {
        bumpVersion('customizations', partition, opts.actorEmail || '', {
          skipLock: Boolean(opts.skipLock)
        });
      }

      return {
        partition: partition,
        domainsCompacted: compactedCount,
        opsCompacted: opsCompacted,
        results: results
      };
    }

    // ─── VERSIONING & COALESCED SINGLE-FLIGHT REFRESH ────────────────────────

    function getVersionKey_(partition) {
      return `${versionPrefix_}${sanitizeKey_(resolvePartitionPrefix_(partition))}`;
    }

    function getRefreshLeaseKey_(partition) {
      return `${refreshLeasePrefix_}${sanitizeKey_(resolvePartitionPrefix_(partition))}`;
    }

    function normalizeVersionDoc_(partition, rawObj) {
      const obj = (rawObj && typeof rawObj === 'object') ? rawObj : {};
      const domainSeqs = {};
      if (obj.domainSeqs && typeof obj.domainSeqs === 'object' && !Array.isArray(obj.domainSeqs)) {
        Object.keys(obj.domainSeqs).forEach((d) => {
          const cleanD = String(d || '').trim();
          const n = Number(obj.domainSeqs[d]);
          if (cleanD && Number.isFinite(n) && n >= 0) {
            domainSeqs[cleanD] = Math.floor(n);
          }
        });
      }
      const doc = {
        driveJsonSeq: Number(obj.driveJsonSeq) || 0,
        driveJsonAt: obj.driveJsonAt ? String(obj.driveJsonAt) : '',
        customizationsSeq: Number(obj.customizationsSeq) || 0,
        customizationsAt: obj.customizationsAt ? String(obj.customizationsAt) : '',
        domainSeqs: domainSeqs,
        lastRefreshAt: obj.lastRefreshAt ? String(obj.lastRefreshAt) : '',
        lastRefreshBy: obj.lastRefreshBy ? String(obj.lastRefreshBy) : '',
        refreshInFlight: false,
        refreshStartedBy: '',
        refreshStartedAt: ''
      };
      doc[partitionField_] = partition;
      return doc;
    }

    function getVersions(optPartition) {
      const partition = resolvePartition_(optPartition);
      const key = getVersionKey_(partition);
      const leaseKey = getRefreshLeaseKey_(partition);
      let doc = null;
      let leaseRaw = null;

      const cache = getScriptCacheSafe_();
      if (cache) {
        try {
          const batch = cache.getAll([key, leaseKey]) || {};
          if (batch[key]) doc = normalizeVersionDoc_(partition, parseJsonSafe_(batch[key], {}));
          if (batch[leaseKey]) leaseRaw = batch[leaseKey];
        } catch (e) {}
      }

      if (!doc) {
        try {
          const props = getScriptPropsSafe_();
          if (props) {
            const rawProp = props.getProperty(key);
            if (rawProp) {
              doc = normalizeVersionDoc_(partition, parseJsonSafe_(rawProp, {}));
              if (cache) {
                try { cache.put(key, rawProp, 21600); } catch (e) {}
              }
            }
          }
        } catch (e) {}
      }

      if (!doc) doc = normalizeVersionDoc_(partition, {});

      if (leaseRaw) {
        const lease = parseJsonSafe_(leaseRaw, null);
        if (lease) {
          doc.refreshInFlight = true;
          doc.refreshStartedBy = normalizeStr_(lease.startedBy);
          doc.refreshStartedAt = normalizeStr_(lease.startedAt);
        }
      }

      return doc;
    }

    function bumpVersion(kind, optPartition, optActorEmail, optOptions) {
      const partition = resolvePartition_(optPartition);
      const opts = optOptions || {};
      const resolvedKind = String(kind || 'customizations').trim();
      const key = getVersionKey_(partition);
      const leaseKey = getRefreshLeaseKey_(partition);

      const applyBump = () => {
        let current = null;
        try {
          const props = getScriptPropsSafe_();
          if (props) {
            const rawProp = props.getProperty(key);
            if (rawProp) current = parseJsonSafe_(rawProp, null);
          }
        } catch (e) {}

        const doc = normalizeVersionDoc_(partition, current || {});
        const now = nowIso_();

        if (resolvedKind === 'driveJson' || resolvedKind === 'all') {
          doc.driveJsonSeq += 1;
          doc.driveJsonAt = now;
        }
        if (resolvedKind === 'customizations' || resolvedKind === 'all') {
          doc.customizationsSeq += 1;
          doc.customizationsAt = now;
        }
        if (resolvedKind === 'refreshMeta' || opts.markRefresh) {
          doc.lastRefreshAt = now;
          const actor = normalizeStr_(optActorEmail) || getCachedActiveEmail_();
          if (actor) doc.lastRefreshBy = actor;
        }
        const domainName = normalizeStr_(opts.domain);
        if (domainName) {
          doc.domainSeqs[domainName] = (Number(doc.domainSeqs[domainName]) || 0) + 1;
        }

        const persistedObj = {
          driveJsonSeq: doc.driveJsonSeq,
          driveJsonAt: doc.driveJsonAt,
          customizationsSeq: doc.customizationsSeq,
          customizationsAt: doc.customizationsAt,
          domainSeqs: doc.domainSeqs,
          lastRefreshAt: doc.lastRefreshAt,
          lastRefreshBy: doc.lastRefreshBy
        };
        persistedObj[partitionField_] = partition;
        const persisted = JSON.stringify(persistedObj);

        try {
          const props = getScriptPropsSafe_();
          if (props) {
            props.setProperty(key, persisted);
            setExecProp_(key, persisted);
          }
        } catch (e) {
          console.warn('DriveJsonEngine.bumpVersion property write warning:', e.message);
        }
        try {
          const cache = getScriptCacheSafe_();
          if (cache) {
            cache.put(key, persisted, 21600);
            if (!opts.skipLeaseCheck) {
              const leaseRaw = cache.get(leaseKey);
              if (leaseRaw) {
                const lease = parseJsonSafe_(leaseRaw, null);
                if (lease) {
                  doc.refreshInFlight = true;
                  doc.refreshStartedBy = normalizeStr_(lease.startedBy);
                  doc.refreshStartedAt = normalizeStr_(lease.startedAt);
                }
              }
            }
          }
        } catch (e) {}

        return doc;
      };

      return withScriptLock_(applyBump, 3000, Boolean(opts.skipLock));
    }

    function runCoalescedRefresh(optPartition, options) {
      const partition = resolvePartition_(optPartition);
      const opts = options || {};
      const cooldownSeconds = (opts.cooldownSeconds !== undefined && opts.cooldownSeconds !== null)
        ? Math.max(Number(opts.cooldownSeconds) || 0, 0)
        : 60;
      const force = Boolean(opts.force);
      const actorEmail = normalizeStr_(opts.actorEmail) || getSafeActiveEmail_() || defaultActor_;
      const refreshFn = (typeof opts.refreshFn === 'function') ? opts.refreshFn : null;
      const leaseKey = getRefreshLeaseKey_(partition);
      const cache = getScriptCacheSafe_();

      let lock = null;
      let lockAcquired = false;
      if (typeof LockService !== 'undefined' && typeof LockService.getScriptLock === 'function') {
        try {
          lock = LockService.getScriptLock();
          lockAcquired = Boolean(lock.tryLock(5000));
        } catch (e) {
          lock = null;
          lockAcquired = false;
        }
      } else {
        lockAcquired = true;
      }

      if (!lockAcquired) {
        return {
          status: 'in_progress',
          skippedSync: true,
          message: 'A refresh is currently starting. Please wait a moment.',
          versions: getVersions(partition)
        };
      }

      let claimedLease = false;
      try {
        if (cache) {
          const activeLeaseRaw = cache.get(leaseKey);
          if (activeLeaseRaw) {
            const activeLease = parseJsonSafe_(activeLeaseRaw, {});
            return {
              status: 'in_progress',
              skippedSync: true,
              startedBy: activeLease.startedBy || '',
              startedAt: activeLease.startedAt || '',
              message: activeLease.startedBy
                ? `Refresh already in progress (started by ${activeLease.startedBy}).`
                : 'Refresh already in progress.',
              versions: getVersions(partition)
            };
          }
        }

        const currentVersions = getVersions(partition);
        if (!force && cooldownSeconds > 0 && currentVersions.lastRefreshAt) {
          const elapsedMs = Date.now() - Date.parse(currentVersions.lastRefreshAt);
          if (!isNaN(elapsedMs) && elapsedMs >= 0 && elapsedMs < (cooldownSeconds * 1000)) {
            return {
              status: 'already_fresh',
              skippedSync: true,
              ageSeconds: Math.round(elapsedMs / 1000),
              cooldownSeconds: cooldownSeconds,
              message: 'Data was refreshed just moments ago.',
              versions: currentVersions
            };
          }
        }

        if (cache) {
          cache.put(leaseKey, JSON.stringify({
            startedBy: actorEmail,
            startedAt: nowIso_()
          }), 210);
          claimedLease = true;
        }
      } finally {
        if (lock && typeof lock.releaseLock === 'function') {
          try { lock.releaseLock(); } catch (e) {}
        }
      }

      try {
        const refreshResult = refreshFn ? refreshFn(partition) : null;
        const updatedVersions = bumpVersion('driveJson', partition, actorEmail, { markRefresh: true });
        return {
          status: 'refreshed',
          skippedSync: false,
          result: refreshResult,
          versions: updatedVersions
        };
      } finally {
        if (claimedLease && cache) {
          try { cache.remove(leaseKey); } catch (e) {}
        }
      }
    }

    // ─── HEALTH DIAGNOSTICS ──────────────────────────────────────────────────

    function getSnapshotHealth(optPartition) {
      const partition = resolvePartition_(optPartition);
      const enabled = isEnabled();
      const reg = getRegistry();
      const partReg = reg[partition] || {};
      const manifest = readManifest(partition, false);
      const folderUrl = getFolderUrl(partition, false);
      const deltaSummary = getPendingDeltaSummary(partition);

      const domains = [];
      let totalBytes = 0;
      const seenDomains = new Set();

      if (manifest && manifest.domains) {
        Object.keys(manifest.domains).sort().forEach(k => {
          seenDomains.add(k);
          const d = manifest.domains[k];
          const b = Number(d.byteSize) || 0;
          totalBytes += b;
          const dlt = deltaSummary.byDomain[k] || { slots: 0, ops: 0, bytes: 0 };
          domains.push({
            domainKey: k,
            fileId: d.fileId || '',
            fileName: d.fileName || '',
            updatedAt: d.updatedAt || '',
            localUpdatedAt: d.localUpdatedAt || '',
            recordCount: d.recordCount,
            byteSize: b,
            rawByteSize: Number(d.rawByteSize) || b,
            encoding: d.encoding || '',
            formattedSize: formatBytes_(b),
            inL1Range: b <= getMaxL1Bytes_(),
            historyCount: Array.isArray(d.history) ? d.history.length : 0,
            pendingDeltaSlots: dlt.slots,
            pendingDeltaOps: dlt.ops,
            pendingDeltaBytes: dlt.bytes
          });
        });
      }

      Object.keys(deltaSummary.byDomain).sort().forEach(k => {
        if (seenDomains.has(k)) return;
        const dlt = deltaSummary.byDomain[k];
        domains.push({
          domainKey: k,
          fileId: '',
          fileName: '(pending compaction)',
          updatedAt: '',
          localUpdatedAt: '',
          recordCount: 0,
          byteSize: 0,
          formattedSize: '0 B',
          inL1Range: true,
          historyCount: 0,
          pendingDeltaSlots: dlt.slots,
          pendingDeltaOps: dlt.ops,
          pendingDeltaBytes: dlt.bytes
        });
      });

      const health = {
        enabled: enabled,
        folderId: partReg.folderId || '',
        folderUrl: folderUrl,
        manifestUpdatedAt: manifest ? (manifest.updatedAt || '') : '',
        domainCount: domains.length,
        totalBytes: totalBytes,
        formattedTotalSize: formatBytes_(totalBytes),
        retentionCount: getRetentionCount_(),
        maxL1Bytes: getMaxL1Bytes_(),
        totalPendingDeltaSlots: deltaSummary.totalSlots,
        totalPendingDeltaOps: deltaSummary.totalOps,
        totalPendingDeltaBytes: deltaSummary.totalBytes,
        formattedPendingDeltaSize: deltaSummary.formattedTotalSize,
        versions: getVersions(partition),
        domains: domains
      };
      health[partitionField_] = partition;
      return health;
    }

    // ─── COMMON CRUD, QUERY & LIFECYCLE COMMANDS ──────────────────────────────

    function findAll(domainKey, table, options) {
      const opts = options || {};
      const data = readDomainData(domainKey, opts);
      if (!data || typeof data !== 'object') return [];
      const arr = table ? data[table] : data;
      return Array.isArray(arr) ? arr.slice() : [];
    }

    function findById(domainKey, table, pk, options) {
      const opts = options || {};
      const pkField = String(opts.pkField || 'id');
      const targetPk = String(pk === undefined || pk === null ? '' : pk);
      if (!targetPk) return null;
      const rows = findAll(domainKey, table, opts);
      return rows.find(r => r && String(r[pkField] || '') === targetPk) || null;
    }

    function query(domainKey, table, queryOpts) {
      const opts = queryOpts || {};
      let rows = findAll(domainKey, table, opts);

      if (typeof opts.where === 'function') {
        rows = rows.filter(opts.where);
      } else if (opts.where && typeof opts.where === 'object') {
        const keys = Object.keys(opts.where);
        rows = rows.filter(r => r && keys.every(k => r[k] === opts.where[k]));
      }

      if (opts.sortBy) {
        const field = String(opts.sortBy);
        const dir = opts.desc ? -1 : 1;
        rows.sort((a, b) => {
          const av = a ? a[field] : undefined;
          const bv = b ? b[field] : undefined;
          if (av === bv) return 0;
          if (av === undefined || av === null) return 1;
          if (bv === undefined || bv === null) return -1;
          if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
          return String(av).localeCompare(String(bv)) * dir;
        });
      }

      const offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
      const limit = (opts.limit !== undefined && opts.limit !== null) ? Math.max(parseInt(opts.limit, 10) || 0, 0) : null;
      if (offset > 0 || limit !== null) {
        rows = limit !== null ? rows.slice(offset, offset + limit) : rows.slice(offset);
      }
      return rows;
    }

    function upsert(domainKey, table, record, options) {
      if (!record || typeof record !== 'object') {
        throw new Error('DriveJsonEngine.upsert requires a record object.');
      }
      const opts = Object.assign({}, options || {});
      const pkField = String(opts.pkField || 'id');
      const pkVal = opts.pk !== undefined ? String(opts.pk) : String(record[pkField] || '');
      if (!opts.shardKey && pkVal) opts.shardKey = pkVal;
      return appendDomainDelta(domainKey, {
        op: 'upsert_item',
        table: table,
        pkField: pkField,
        pk: pkVal,
        record: record
      }, opts);
    }

    function upsertMany(domainKey, table, records, options) {
      const list = Array.isArray(records) ? records : [];
      if (list.length === 0) return { appendedCount: 0 };
      const opts = Object.assign({}, options || {});
      const pkField = String(opts.pkField || 'id');
      const ops = list.map(rec => ({
        op: 'upsert_item',
        table: table,
        pkField: pkField,
        pk: String((rec && rec[pkField]) || ''),
        record: rec
      }));
      return appendDomainDelta(domainKey, ops, opts);
    }

    function patch(domainKey, table, pk, partialObj, options) {
      if (!pk || !partialObj || typeof partialObj !== 'object') {
        throw new Error('DriveJsonEngine.patch requires pk and partialObj.');
      }
      const opts = Object.assign({}, options || {});
      const pkField = String(opts.pkField || 'id');
      if (!opts.shardKey) opts.shardKey = String(pk);
      return appendDomainDelta(domainKey, {
        op: 'patch_item',
        table: table,
        pkField: pkField,
        pk: String(pk),
        patch: partialObj
      }, opts);
    }

    function patchMany(domainKey, table, pksOrItems, patchOrOpts, optOptions) {
      const list = Array.isArray(pksOrItems) ? pksOrItems : [];
      if (list.length === 0) return { appendedCount: 0 };

      const isItemsMode = list.every(it => it && typeof it === 'object' && it.patch !== undefined);
      let opts;
      let op;

      if (isItemsMode) {
        opts = Object.assign({}, (patchOrOpts && typeof patchOrOpts === 'object') ? patchOrOpts : (optOptions || {}));
        const pkField = String(opts.pkField || 'id');
        op = {
          op: 'patch_many',
          table: table,
          pkField: pkField,
          items: list.map(it => ({
            pk: it.pk !== undefined ? String(it.pk) : String(it[pkField] || ''),
            patch: it.patch
          }))
        };
      } else {
        if (!patchOrOpts || typeof patchOrOpts !== 'object') {
          throw new Error('DriveJsonEngine.patchMany requires a patch object or items array.');
        }
        opts = Object.assign({}, optOptions || {});
        const pkField = String(opts.pkField || 'id');
        op = {
          op: 'patch_many',
          table: table,
          pkField: pkField,
          pks: list.map(k => String(k === undefined || k === null ? '' : k)).filter(Boolean),
          patch: patchOrOpts
        };
      }

      return appendDomainDelta(domainKey, op, opts);
    }

    function increment(domainKey, table, pk, increments, options) {
      const opts = Object.assign({}, options || {});
      const pkField = String(opts.pkField || 'id');
      const pkVal = (pk !== undefined && pk !== null) ? String(pk) : '';
      if (!opts.shardKey && pkVal) opts.shardKey = pkVal;
      return appendDomainDelta(domainKey, {
        op: 'increment_fields',
        table: table ? String(table) : '',
        pkField: pkField,
        pk: pkVal,
        increments: (increments && typeof increments === 'object') ? increments : {},
        set: opts.set,
        roundFields: opts.roundFields,
        createIfMissing: opts.createIfMissing,
        addToSet: opts.addToSet
      }, opts);
    }

    function replaceTable(domainKey, table, records, options) {
      if (!table) throw new Error('DriveJsonEngine.replaceTable requires table.');
      const opts = Object.assign({}, options || {});
      return appendDomainDelta(domainKey, {
        op: 'replace_table',
        table: String(table),
        records: Array.isArray(records) ? records : []
      }, opts);
    }

    function nextSequence(counterKey, options) {
      if (!counterKey) {
        throw new Error('DriveJsonEngine.nextSequence requires counterKey.');
      }
      const opts = options || {};
      const props = getScriptPropsSafe_();
      if (!props) {
        throw new Error('PropertiesService is unavailable for DriveJsonEngine.nextSequence.');
      }
      const propKey = `${seqPropPrefix_}${sanitizeKey_(counterKey)}`;
      const scopeProvided = opts.scope !== undefined && opts.scope !== null && String(opts.scope) !== '';
      const targetScope = scopeProvided ? String(opts.scope) : '';
      const startAt = (opts.startAt !== undefined && opts.startAt !== null && !isNaN(Number(opts.startAt)))
        ? Math.floor(Number(opts.startAt))
        : 1;

      return withScriptLock_(() => {
        const raw = props.getProperty(propKey);
        const current = raw ? parseJsonSafe_(raw, null) : null;
        let nextVal = startAt;

        if (current && typeof current === 'object' && typeof current.value === 'number' && !isNaN(current.value)) {
          const currentScope = current.scope ? String(current.scope) : '';
          if (scopeProvided && currentScope !== targetScope) {
            nextVal = startAt;
          } else {
            nextVal = current.value + 1;
          }
        }

        const nextDoc = {
          scope: scopeProvided ? targetScope : ((current && current.scope) ? String(current.scope) : ''),
          value: nextVal,
          updatedAtMs: Date.now()
        };
        const serialized = JSON.stringify(nextDoc);
        props.setProperty(propKey, serialized);
        setExecProp_(propKey, serialized);
        if (typeof cfg.updatePropsSnapshot === 'function') {
          try { cfg.updatePropsSnapshot({ [propKey]: serialized }); } catch (e) {}
        }

        const prefix = opts.prefix ? String(opts.prefix) : '';
        const padLen = Number(opts.padLength) || 0;
        const numStr = padLen > 0 ? String(nextVal).padStart(padLen, '0') : String(nextVal);
        return {
          value: nextVal,
          scope: nextDoc.scope,
          formatted: prefix + numStr
        };
      }, 10000, Boolean(opts.skipLock));
    }

    function remove(domainKey, table, pk, options) {
      if (!pk) throw new Error('DriveJsonEngine.remove requires pk.');
      const opts = Object.assign({}, options || {});
      const pkField = String(opts.pkField || 'id');
      if (!opts.shardKey) opts.shardKey = String(pk);
      return appendDomainDelta(domainKey, {
        op: 'delete_item',
        table: table,
        pkField: pkField,
        pk: String(pk)
      }, opts);
    }

    function appendLog(domainKey, table, entry, options) {
      const opts = Object.assign({}, options || {});
      return appendDomainDelta(domainKey, {
        op: 'append_entry',
        table: table,
        record: entry,
        maxEntries: opts.maxEntries || 5000
      }, opts);
    }

    function setField(domainKey, field, value, options) {
      if (!field) throw new Error('DriveJsonEngine.setField requires field.');
      return appendDomainDelta(domainKey, {
        op: 'set_field',
        field: String(field),
        value: value
      }, options || {});
    }

    function listDomains(optPartition) {
      const partition = resolvePartition_(optPartition);
      const manifest = readManifest(partition, false);
      return (manifest && manifest.domains) ? Object.keys(manifest.domains).sort() : [];
    }

    function deleteDomain(domainKey, optPartition) {
      if (!domainKey) return false;
      const partition = resolvePartition_(optPartition);
      const cleanDomain = sanitizeKey_(domainKey);
      const filesToTrash = [];

      withScriptLock_(() => {
        const manifest = readManifest(partition, false, true);
        if (manifest && manifest.domains && manifest.domains[cleanDomain]) {
          const entry = manifest.domains[cleanDomain];
          if (entry.fileId) filesToTrash.push(entry.fileId);
          if (Array.isArray(entry.history)) {
            entry.history.forEach(h => { if (h && h.fileId) filesToTrash.push(h.fileId); });
          }
          delete manifest.domains[cleanDomain];
          writeManifest(partition, manifest);
        }
      }, 15000, false);

      filesToTrash.forEach(fid => {
        try {
          const f = DriveApp.getFileById(fid);
          if (f && (!f.isTrashed || !f.isTrashed())) f.setTrashed(true);
        } catch (e) {}
      });

      if (execDomainCache_[partition]) delete execDomainCache_[partition][cleanDomain];
      removeL1DomainCache_(partition, cleanDomain);
      pruneDomainDeltas_(partition, cleanDomain, null, null, false);
      bumpVersion('driveJson', partition, '', { markRefresh: false });
      return true;
    }

    function collection(domainKey, table, colOpts) {
      const baseOpts = Object.assign({}, colOpts || {});
      const merge = (opts) => Object.assign({}, baseOpts, opts || {});
      return {
        findAll: (opts) => findAll(domainKey, table, merge(opts)),
        findById: (pk, opts) => findById(domainKey, table, pk, merge(opts)),
        query: (opts) => query(domainKey, table, merge(opts)),
        upsert: (record, opts) => upsert(domainKey, table, record, merge(opts)),
        upsertMany: (records, opts) => upsertMany(domainKey, table, records, merge(opts)),
        patch: (pk, partialObj, opts) => patch(domainKey, table, pk, partialObj, merge(opts)),
        patchMany: (pksOrItems, patchOrOpts, opts) => {
          const list = Array.isArray(pksOrItems) ? pksOrItems : [];
          const isItemsMode = list.length > 0 && list.every(it => it && typeof it === 'object' && it.patch !== undefined);
          if (isItemsMode) return patchMany(domainKey, table, pksOrItems, merge(patchOrOpts));
          return patchMany(domainKey, table, pksOrItems, patchOrOpts, merge(opts));
        },
        increment: (pk, increments, opts) => increment(domainKey, table, pk, increments, merge(opts)),
        replaceTable: (records, opts) => replaceTable(domainKey, table, records, merge(opts)),
        remove: (pk, opts) => remove(domainKey, table, pk, merge(opts)),
        appendLog: (entry, opts) => appendLog(domainKey, table, entry, merge(opts))
      };
    }

    function getDomainDeltaCount(domainKey, options) {
      if (!domainKey) return 0;
      const opts = options || {};
      const targetPartition = (typeof options === 'string')
        ? options
        : (opts.partition || opts.schoolYear);
      const summary = getPendingDeltaSummary(targetPartition);
      const cleanKey = sanitizeKey_(domainKey);
      const entry = summary && summary.byDomain && summary.byDomain[cleanKey];
      return entry ? (Number(entry.ops) || 0) : 0;
    }

    return {
      isEnabled: isEnabled,
      clearExecutionCache: clearExecutionCache,
      getRegistry: getRegistry,
      getFolder: getFolder,
      getFolderUrl: getFolderUrl,
      readManifest: readManifest,
      writeManifest: writeManifest,
      writeDomainSnapshot: writeDomainSnapshot,
      mergeDomainSnapshot: mergeDomainSnapshot,
      rollbackDomainSnapshot: rollbackDomainSnapshot,
      readDomainSnapshot: readDomainSnapshot,
      readDomainData: readDomainData,
      warmDomainsFromL1: warmDomainsFromL1,
      appendDomainDelta: appendDomainDelta,
      compactDomainDeltas: compactDomainDeltas,
      compactAllPendingDeltas: compactAllPendingDeltas,
      getPendingDeltaSummary: getPendingDeltaSummary,
      getDomainDeltaCount: getDomainDeltaCount,
      getViewCacheValue: getViewCacheValue,
      setViewCacheValue: setViewCacheValue,
      invalidateViewCacheScopes: invalidateViewCacheScopes,
      pruneExpiredViewCache: pruneExpiredViewCache,
      getVersions: getVersions,
      bumpVersion: bumpVersion,
      runCoalescedRefresh: runCoalescedRefresh,
      getSnapshotHealth: getSnapshotHealth,
      findAll: findAll,
      findById: findById,
      query: query,
      upsert: upsert,
      upsertMany: upsertMany,
      patch: patch,
      patchMany: patchMany,
      increment: increment,
      replaceTable: replaceTable,
      nextSequence: nextSequence,
      remove: remove,
      appendLog: appendLog,
      setField: setField,
      listDomains: listDomains,
      deleteDomain: deleteDomain,
      collection: collection
    };
  }

  /**
   * Serializes a payload to a JSON string in a single pass, converting Date,
   * Map, Set, and undefined cleanly so large RPCs bypass GAS's slower
   * object-tree serializer. Pair with `parseGasJsonPayload()` on the client.
   */
  function toClientJson_(payload) {
    let tz = '';
    try {
      if (typeof Session !== 'undefined' && typeof Session.getScriptTimeZone === 'function') {
        tz = Session.getScriptTimeZone();
      }
    } catch (e) {}
    return JSON.stringify(payload, function (k, v) {
      const raw = (this && typeof this === 'object') ? this[k] : v;
      if (raw instanceof Date || Object.prototype.toString.call(raw) === '[object Date]') {
        try {
          if (tz && typeof Utilities !== 'undefined' && typeof Utilities.formatDate === 'function') {
            return Utilities.formatDate(raw, tz, 'yyyy-MM-dd');
          }
          return raw.toISOString().split('T')[0];
        } catch (e) {
          return raw.toISOString().split('T')[0];
        }
      }
      if (v instanceof Set || Object.prototype.toString.call(v) === '[object Set]') return Array.from(v);
      if (v instanceof Map || Object.prototype.toString.call(v) === '[object Map]') {
        const obj = {};
        v.forEach((mv, mk) => { obj[String(mk)] = mv; });
        return obj;
      }
      if (v === undefined) return null;
      return v;
    });
  }

  ns.VERSION = '2.0.1';
  ns.create = create;
  ns.threeWayMerge = threeWayMerge_;
  ns.toClientJson = toClientJson_;
  ns.utils = {
    nowIso: nowIso_,
    nowTimestampCompact: nowTimestampCompact_,
    nowLocalTimestamp: nowLocalTimestamp_,
    normalizeStr: normalizeStr_,
    parseJsonSafe: parseJsonSafe_,
    computeByteSize: computeByteSize_,
    computeDigest: computeDigest_,
    formatBytes: formatBytes_,
    sanitizeKey: sanitizeKey_,
    chunkString: chunkString_,
    withScriptLock: withScriptLock_,
    threeWayMerge: threeWayMerge_,
    toClientJson: toClientJson_,
    createSharedDriveRootAdapter: createSharedDriveRootAdapter_
  };
})(DriveJsonEngine);
