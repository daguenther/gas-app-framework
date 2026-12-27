/**
 * ==============================================================================
 * BenchFrameworkEngine.js — Service-Call & Latency Benchmark for DriveJsonEngine
 * ==============================================================================
 *
 * Counts real Google Apps Script service calls (`PropertiesService`, `CacheService`,
 * `DriveApp`, `LockService`, `Session`) and elapsed time across common workloads:
 *   1. Cold read (no L1, no exec cache)
 *   2. Warm L1 cache read (small single-chunk & multi-chunk >100 KB)
 *   3. Read with pending deltas (large domain + 40 ops)
 *   4. warmDomainsFromL1() across 8 domains (without external props snapshot)
 *   5. appendDomainDelta() / upsert()
 *   6. writeDomainSnapshot() (small & ~300 KB)
 *   7. View cache set + get (multi-chunk)
 *   8. getVersions() polling tick
 *
 * Run in Apps Script editor: select `benchDriveJsonEngine` and click Run.
 * Run locally (call-count check): `node test/BenchFrameworkEngine.js`
 */

function createServiceCallCounter_() {
  const counts = {};
  function bump(name) {
    counts[name] = (counts[name] || 0) + 1;
  }
  function reset() {
    Object.keys(counts).forEach(k => delete counts[k]);
  }
  function total() {
    return Object.keys(counts).reduce((sum, k) => sum + counts[k], 0);
  }
  function summary() {
    const keys = Object.keys(counts).sort();
    return keys.map(k => `${k}=${counts[k]}`).join(', ');
  }
  return { counts: counts, bump: bump, reset: reset, total: total, summary: summary };
}

function wrapGasServicesForBench_(counter) {
  const origProps = (typeof PropertiesService !== 'undefined') ? PropertiesService : null;
  const origCache = (typeof CacheService !== 'undefined') ? CacheService : null;
  const origDrive = (typeof DriveApp !== 'undefined') ? DriveApp : null;
  const origLock = (typeof LockService !== 'undefined') ? LockService : null;
  const origSession = (typeof Session !== 'undefined') ? Session : null;

  function wrapFile(file) {
    if (!file || file.__benchWrapped) return file;
    return {
      __benchWrapped: true,
      getId: () => file.getId(),
      getName: () => file.getName(),
      getSize: () => (typeof file.getSize === 'function' ? file.getSize() : 0),
      getBlob: () => { counter.bump('drive.getBlob'); return file.getBlob(); },
      setContent: (c) => { counter.bump('drive.setContent'); return file.setContent(c); },
      isTrashed: () => { counter.bump('drive.isTrashed'); return file.isTrashed(); },
      setTrashed: (t) => { counter.bump('drive.setTrashed'); return file.setTrashed(t); }
    };
  }

  function wrapFileIterator(it) {
    return {
      hasNext: () => it.hasNext(),
      next: () => wrapFile(it.next())
    };
  }

  function wrapFolder(folder) {
    if (!folder || folder.__benchWrapped) return folder;
    return {
      __benchWrapped: true,
      getId: () => folder.getId(),
      getName: () => folder.getName(),
      getUrl: () => folder.getUrl(),
      getFiles: () => { counter.bump('drive.getFiles'); return wrapFileIterator(folder.getFiles()); },
      getFilesByName: (n) => { counter.bump('drive.getFilesByName'); return wrapFileIterator(folder.getFilesByName(n)); },
      getFolders: () => { counter.bump('drive.getFolders'); return wrapFolderIterator(folder.getFolders()); },
      getFoldersByName: (n) => { counter.bump('drive.getFoldersByName'); return wrapFolderIterator(folder.getFoldersByName(n)); },
      createFolder: (n) => { counter.bump('drive.createFolder'); return wrapFolder(folder.createFolder(n)); },
      createFile: function () { counter.bump('drive.createFile'); return wrapFile(folder.createFile.apply(folder, arguments)); },
      isTrashed: () => { counter.bump('drive.isTrashed'); return folder.isTrashed(); }
    };
  }

  function wrapFolderIterator(it) {
    return {
      hasNext: () => it.hasNext(),
      next: () => wrapFolder(it.next())
    };
  }

  const rootObj = (typeof globalThis !== 'undefined') ? globalThis : this;

  if (origProps && typeof origProps.getScriptProperties === 'function') {
    const wrappedProps = {
      getProperty: (k) => { counter.bump('props.getProperty'); return origProps.getScriptProperties().getProperty(k); },
      getProperties: () => { counter.bump('props.getProperties'); return origProps.getScriptProperties().getProperties(); },
      setProperty: (k, v) => { counter.bump('props.setProperty'); return origProps.getScriptProperties().setProperty(k, v); },
      setProperties: (m, d) => { counter.bump('props.setProperties'); return origProps.getScriptProperties().setProperties(m, d); },
      deleteProperty: (k) => { counter.bump('props.deleteProperty'); return origProps.getScriptProperties().deleteProperty(k); }
    };
    rootObj.PropertiesService = {
      getScriptProperties: () => wrappedProps,
      getUserProperties: () => origProps.getUserProperties && origProps.getUserProperties(),
      getDocumentProperties: () => origProps.getDocumentProperties && origProps.getDocumentProperties()
    };
  }

  if (origCache && typeof origCache.getScriptCache === 'function') {
    const wrappedCache = {
      get: (k) => { counter.bump('cache.get'); return origCache.getScriptCache().get(k); },
      getAll: (keys) => { counter.bump('cache.getAll'); return origCache.getScriptCache().getAll(keys); },
      put: (k, v, ttl) => { counter.bump('cache.put'); return origCache.getScriptCache().put(k, v, ttl); },
      putAll: (m, ttl) => { counter.bump('cache.putAll'); return origCache.getScriptCache().putAll(m, ttl); },
      remove: (k) => { counter.bump('cache.remove'); return origCache.getScriptCache().remove(k); },
      removeAll: (keys) => { counter.bump('cache.removeAll'); return origCache.getScriptCache().removeAll(keys); }
    };
    rootObj.CacheService = {
      getScriptCache: () => wrappedCache,
      getUserCache: () => origCache.getUserCache && origCache.getUserCache(),
      getDocumentCache: () => origCache.getDocumentCache && origCache.getDocumentCache()
    };
  }

  if (origDrive) {
    rootObj.DriveApp = {
      getRootFolder: () => { counter.bump('drive.getRootFolder'); return wrapFolder(origDrive.getRootFolder()); },
      getFolderById: (id) => { counter.bump('drive.getFolderById'); return wrapFolder(origDrive.getFolderById(id)); },
      getFileById: (id) => { counter.bump('drive.getFileById'); return wrapFile(origDrive.getFileById(id)); }
    };
  }

  if (origLock && typeof origLock.getScriptLock === 'function') {
    let held = false;
    const realLock = origLock.getScriptLock();
    const wrappedLock = {
      tryLock: (ms) => {
        counter.bump('lock.tryLock');
        const ok = realLock.tryLock(ms);
        if (ok) held = true;
        return ok;
      },
      hasLock: () => (typeof realLock.hasLock === 'function' ? realLock.hasLock() : held),
      releaseLock: () => {
        counter.bump('lock.releaseLock');
        held = false;
        return realLock.releaseLock();
      }
    };
    rootObj.LockService = {
      getScriptLock: () => wrappedLock
    };
  }

  if (origSession && typeof origSession.getActiveUser === 'function') {
    rootObj.Session = {
      getScriptTimeZone: () => origSession.getScriptTimeZone(),
      getActiveUser: () => {
        counter.bump('session.getActiveUser');
        return origSession.getActiveUser();
      }
    };
  }

  return function restore() {
    if (origProps) rootObj.PropertiesService = origProps;
    if (origCache) rootObj.CacheService = origCache;
    if (origDrive) rootObj.DriveApp = origDrive;
    if (origLock) rootObj.LockService = origLock;
    if (origSession) rootObj.Session = origSession;
  };
}

/**
 * Runs the DriveJsonEngine service-call benchmark and logs a table of
 * RPC counts and timings. Uses a temporary isolated folder prefix so it
 * never touches production data.
 */
function benchDriveJsonEngine() {
  if (typeof DriveJsonEngine === 'undefined') {
    throw new Error('DriveJsonEngine is not loaded.');
  }

  const runId = 'BENCH_' + Date.now();
  const partition = 'bench';
  const counter = createServiceCallCounter_();
  const restore = wrapGasServicesForBench_(counter);
  const results = [];

  const db = DriveJsonEngine.create({
    folderName: '_' + runId,
    defaultPartition: partition,
    retentionCount: 2,
    registryPropKey: runId + '_REG',
    deltaPropPrefix: runId + '_DLT_',
    cachePrefix: runId + '_V1_',
    viewPrefix: runId + '_VIEW_',
    viewIdxPrefix: runId + '_VIDX_',
    versionPrefix: runId + '_VER_',
    refreshLeasePrefix: runId + '_REFR_',
    compactLeasePrefix: runId + '_CMP_',
    seqPropPrefix: runId + '_SEQ_',
    defaultActor: 'bench@example.com'
  });

  function measure(label, fn) {
    counter.reset();
    const t0 = Date.now();
    fn();
    const ms = Date.now() - t0;
    const row = { label: label, ms: ms, calls: counter.total(), detail: counter.summary() };
    results.push(row);
    console.log(`[BENCH] ${label.padEnd(36)} | ${String(row.calls).padStart(3)} calls | ${String(ms).padStart(4)} ms | ${row.detail}`);
  }

  function makeRows(n, padLen) {
    const pad = 'x'.repeat(padLen || 80);
    const out = [];
    for (let i = 0; i < n; i++) {
      out.push({ id: 'R' + i, name: 'Item ' + i, status: (i % 2 === 0 ? 'open' : 'closed'), note: pad });
    }
    return out;
  }

  try {
    // Seed domains
    const smallPayload = { items: makeRows(20, 40) }; // ~3 KB
    const multiChunkPayload = { items: makeRows(1200, 80) }; // ~160 KB (2 L1 chunks)
    const bigDeltaDomain = { items: makeRows(2500, 100) }; // ~400 KB

    measure('writeDomainSnapshot (small ~3KB)', () => {
      db.writeDomainSnapshot('small', smallPayload, { partition: partition });
    });

    measure('writeDomainSnapshot (large ~160KB)', () => {
      db.writeDomainSnapshot('large', multiChunkPayload, { partition: partition });
    });

    db.writeDomainSnapshot('delta_dom', bigDeltaDomain, { partition: partition });
    // Seed 40 small pending deltas without compacting
    for (let i = 0; i < 40; i++) {
      db.upsert('delta_dom', 'items', { id: 'R' + (i * 50), name: 'Upd ' + i, status: 'done', note: 'y' }, {
        partition: partition,
        autoCompact: false,
        skipVersionBump: true
      });
    }

    // Seed 8 small domains for warmDomainsFromL1
    const warmKeys = [];
    for (let d = 0; d < 8; d++) {
      const dk = 'w' + d;
      warmKeys.push(dk);
      db.writeDomainSnapshot(dk, { items: makeRows(10, 20) }, { partition: partition, skipVersionBump: true });
    }

    // 1. Cold read (no exec cache, bypass L1)
    db.clearExecutionCache();
    measure('readDomainData (cold Drive read)', () => {
      db.readDomainData('large', { partition: partition, bypassCache: true });
    });

    // 2. Warm L1 cache read (multi-chunk)
    db.clearExecutionCache();
    measure('readDomainData (L1 multi-chunk)', () => {
      db.readDomainData('large', { partition: partition });
    });

    // 3. Read with 40 pending deltas (big domain)
    db.clearExecutionCache();
    measure('readDomainData (40 deltas, ~400KB)', () => {
      db.readDomainData('delta_dom', { partition: partition });
    });

    // 4. warmDomainsFromL1 (8 domains, no props memo cfg)
    db.clearExecutionCache();
    measure('warmDomainsFromL1 (8 domains)', () => {
      db.warmDomainsFromL1(warmKeys, partition);
    });

    // 5. Single upsert delta
    db.clearExecutionCache();
    measure('upsert (single delta, no compact)', () => {
      db.upsert('small', 'items', { id: 'R999', name: 'New', status: 'open', note: 'z' }, {
        partition: partition,
        autoCompact: false
      });
    });

    // 6. View cache set + get (multi-chunk ~150 KB)
    const bigView = { rows: makeRows(1000, 80) };
    db.clearExecutionCache();
    measure('setViewCacheValue (~150KB)', () => {
      db.setViewCacheValue('v_big', 'TEST', bigView, 600, partition);
    });
    measure('getViewCacheValue (~150KB L1 hit)', () => {
      db.getViewCacheValue('v_big', partition);
    });

    // 7. Poller version tick
    db.clearExecutionCache();
    measure('getVersions (poller tick)', () => {
      db.getVersions(partition);
    });

    return results;
  } finally {
    // Best-effort cleanup of bench files & properties
    try {
      ['small', 'large', 'delta_dom'].concat(warmKeys || []).forEach(k => {
        try { db.deleteDomain(k, partition); } catch (e) {}
      });
      const folder = db.getFolder(partition, false);
      if (folder && typeof DriveApp !== 'undefined') {
        try {
          const manifestIt = folder.getFilesByName('manifest.json');
          while (manifestIt.hasNext()) manifestIt.next().setTrashed(true);
        } catch (e) {}
        if (typeof folder.setTrashed === 'function') folder.setTrashed(true);
      }
      const props = PropertiesService.getScriptProperties();
      const all = props.getProperties() || {};
      Object.keys(all).forEach(k => {
        if (k.indexOf(runId) === 0) props.deleteProperty(k);
      });
    } catch (e) {}
    restore();
  }
}

// Local Node execution entrypoint (ignored in Apps Script runtime)
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const engineCode = fs.readFileSync(path.join(__dirname, '..', 'gas', 'DriveJsonEngine.js'), 'utf8');
  const testCode = fs.readFileSync(path.join(__dirname, 'TestFrameworkEngine.js'), 'utf8');
  // Reuse the mock builder from TestFrameworkEngine.js
  const ctx = {
    console: console,
    Date: Date,
    Math: Math,
    JSON: JSON,
    Set: Set,
    Map: Map,
    Object: Object,
    Array: Array,
    Number: Number,
    String: String,
    Boolean: Boolean,
    Error: Error,
    RegExp: RegExp,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isNaN: isNaN,
    Buffer: Buffer,
    globalThis: null
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(testCode, ctx);
  const mocks = ctx.createMinimalGasMocks_();
  ctx.DriveApp = mocks.DriveApp;
  ctx.PropertiesService = mocks.PropertiesService;
  ctx.CacheService = mocks.CacheService;
  ctx.LockService = mocks.LockService;
  ctx.Utilities = mocks.Utilities;
  ctx.Session = mocks.Session;
  vm.runInContext(engineCode, ctx);
  vm.runInContext(fs.readFileSync(__filename, 'utf8'), ctx);
  console.log('\n=== DriveJsonEngine Service-Call Benchmark (Local Mock) ===');
  ctx.benchDriveJsonEngine();
}
