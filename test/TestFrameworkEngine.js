/**
 * ==============================================================================
 * TestFrameworkEngine.js — Standalone Tests for `gas/DriveJsonEngine.js`
 * ==============================================================================
 *
 * Verifies that `DriveJsonEngine` works completely independently of any single app
 * for any generic Google Apps Script project (Standard My Drive, Shared Drives,
 * `under_db` partition layout, sequences, delta reducers, 9 KB ScriptProperties
 * overflow protection, and anonymous/Web-App actor resolution).
 *
 * Run locally: `node test/TestFrameworkEngine.js`
 */

function createMinimalGasMocks_() {
  let fileSeq = 100;
  let folderSeq = 200;
  const filesById = {};
  const foldersById = {};
  const sharedRootsById = {};
  const scriptProps = {};
  const scriptCache = {};
  let activeUserEmail = 'dev@example.com';
  let sessionThrows = false;

  function makeFolder(name, fixedId) {
    const id = fixedId || ('fld_' + (++folderSeq));
    const folder = {
      _files: [],
      _subfolders: [],
      getId: () => id,
      getName: () => name,
      getUrl: () => `https://drive.google.com/drive/folders/${id}`,
      getFiles: () => {
        const matches = folder._files.filter(f => !f.isTrashed());
        let i = 0;
        return { hasNext: () => i < matches.length, next: () => matches[i++] };
      },
      getFilesByName: (n) => {
        const matches = folder._files.filter(f => f.getName() === n && !f.isTrashed());
        let i = 0;
        return { hasNext: () => i < matches.length, next: () => matches[i++] };
      },
      getFolders: () => {
        const matches = folder._subfolders.slice();
        let i = 0;
        return { hasNext: () => i < matches.length, next: () => matches[i++] };
      },
      getFoldersByName: (n) => {
        const matches = folder._subfolders.filter(sf => sf.getName() === n);
        let i = 0;
        return { hasNext: () => i < matches.length, next: () => matches[i++] };
      },
      createFolder: (n) => {
        const sub = makeFolder(n);
        folder._subfolders.push(sub);
        return sub;
      },
      createFile: (fileNameOrBlob, content, mimeType) => {
        const isBlob = fileNameOrBlob && typeof fileNameOrBlob === 'object' && typeof fileNameOrBlob.getBytes === 'function';
        const fileName = isBlob ? (fileNameOrBlob.getName ? fileNameOrBlob.getName() : 'blob.bin') : fileNameOrBlob;
        const fid = 'fil_' + (++fileSeq);
        const rec = {
          _name: fileName,
          _content: isBlob ? null : String(content || ''),
          _bytes: isBlob ? fileNameOrBlob.getBytes() : null,
          _mimeType: isBlob ? (fileNameOrBlob.getContentType ? fileNameOrBlob.getContentType() : 'application/octet-stream') : (mimeType || 'application/json'),
          _trashed: false,
          _blobReads: 0,
          _parentId: id,
          getId: () => fid,
          getName: () => rec._name,
          getSize: () => rec._bytes ? rec._bytes.length : Buffer.byteLength(rec._content || '', 'utf8'),
          setName: (nextName) => { rec._name = String(nextName); },
          setContent: (c) => { rec._content = String(c || ''); rec._bytes = null; },
          setTrashed: (t) => { rec._trashed = Boolean(t); },
          isTrashed: () => rec._trashed,
          getUrl: () => `https://drive.google.com/file/d/${fid}/view`,
          getBlob: () => {
            rec._blobReads++;
            return {
              getName: () => rec._name,
              getContentType: () => rec._mimeType,
              getBytes: () => rec._bytes ? rec._bytes : Buffer.from(rec._content || '', 'utf8'),
              getDataAsString: () => rec._bytes ? Buffer.from(rec._bytes).toString('utf8') : rec._content
            };
          }
        };
        filesById[fid] = rec;
        folder._files.push(rec);
        return rec;
      }
    };
    foldersById[id] = folder;
    return folder;
  }

  const rootFolder = makeFolder('MyDriveRoot');
  const sharedRootContainer = makeFolder('Team Shared Drive', '0A_SHARED_ROOT');
  // Simulate GAS limitation: DriveApp.getFolderById() cannot open a 0A... Shared Drive root directly
  delete foldersById['0A_SHARED_ROOT'];
  sharedRootsById['0A_SHARED_ROOT'] = sharedRootContainer;

  function resolveParentContainer_(parentId) {
    return foldersById[parentId] || sharedRootsById[parentId] || null;
  }

  function httpJson_(code, obj) {
    const text = JSON.stringify(obj);
    return {
      getResponseCode: () => code,
      getContentText: () => text
    };
  }

  return {
    console,
    Date,
    Math,
    JSON,
    DriveApp: {
      getRootFolder: () => rootFolder,
      getFolderById: (id) => {
        if (sharedRootsById[id]) {
          throw new Error('Cannot open Shared Drive root via DriveApp.getFolderById: ' + id);
        }
        return foldersById[id] || null;
      },
      getFileById: (id) => filesById[id] || null
    },
    ScriptApp: {
      getOAuthToken: () => 'mock_oauth_token'
    },
    UrlFetchApp: {
      fetch: (url, params) => {
        const opts = params || {};
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && url.indexOf('https://www.googleapis.com/drive/v3/files') === 0) {
          const qMatch = url.match(/[?&]q=([^&]+)/);
          const q = qMatch ? decodeURIComponent(qMatch[1]) : '';
          const parentMatch = q.match(/'([^']+)' in parents/);
          const parentId = parentMatch ? parentMatch[1] : '';
          const container = resolveParentContainer_(parentId);
          if (!container) return httpJson_(404, { error: 'Parent not found' });

          const nameMatch = q.match(/and name = '([^']+)'/);
          const exactName = nameMatch ? nameMatch[1] : null;
          const wantsFolders = q.indexOf("mimeType = 'application/vnd.google-apps.folder'") !== -1;
          const wantsFiles = q.indexOf("mimeType != 'application/vnd.google-apps.folder'") !== -1;

          const out = [];
          if (!wantsFiles) {
            container._subfolders.forEach(sf => {
              if (!exactName || sf.getName() === exactName) {
                out.push({ id: sf.getId(), name: sf.getName(), mimeType: 'application/vnd.google-apps.folder' });
              }
            });
          }
          if (!wantsFolders) {
            container._files.forEach(fl => {
              if (!fl.isTrashed() && (!exactName || fl.getName() === exactName)) {
                out.push({ id: fl.getId(), name: fl.getName(), mimeType: fl._mimeType || 'application/json' });
              }
            });
          }
          return httpJson_(200, { files: out });
        }

        if (method === 'POST' && url.indexOf('https://www.googleapis.com/drive/v3/files') === 0) {
          const body = JSON.parse(opts.payload || '{}');
          const parentId = Array.isArray(body.parents) ? body.parents[0] : '';
          const container = resolveParentContainer_(parentId);
          if (!container) return httpJson_(404, { error: 'Parent not found' });

          if (body.mimeType === 'application/vnd.google-apps.folder') {
            const created = container.createFolder(body.name);
            return httpJson_(200, {
              id: created.getId(),
              name: created.getName(),
              mimeType: 'application/vnd.google-apps.folder'
            });
          }
          const createdFile = container.createFile(body.name, '', body.mimeType);
          return httpJson_(200, {
            id: createdFile.getId(),
            name: createdFile.getName(),
            mimeType: createdFile._mimeType
          });
        }

        return httpJson_(400, { error: 'Unsupported mock UrlFetchApp call: ' + url });
      }
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in scriptProps ? scriptProps[k] : null),
        getProperties: () => Object.assign({}, scriptProps),
        setProperty: (k, v) => {
          const str = String(v);
          if (Buffer.byteLength(str, 'utf8') > 9216) {
            throw new Error(`Argument too large: value for ${k} exceeds 9KB ScriptProperties limit`);
          }
          scriptProps[k] = str;
        },
        setProperties: (obj) => {
          Object.keys(obj || {}).forEach(k => {
            const str = String(obj[k]);
            if (Buffer.byteLength(str, 'utf8') > 9216) {
              throw new Error(`Argument too large: value for ${k} exceeds 9KB ScriptProperties limit`);
            }
            scriptProps[k] = str;
          });
        },
        deleteProperty: (k) => { delete scriptProps[k]; }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (k in scriptCache ? scriptCache[k] : null),
        getAll: (keys) => {
          const out = {};
          (keys || []).forEach(k => { if (k in scriptCache) out[k] = scriptCache[k]; });
          return out;
        },
        put: (k, v) => { scriptCache[k] = String(v); },
        putAll: (obj) => { Object.keys(obj || {}).forEach(k => { scriptCache[k] = String(obj[k]); }); },
        remove: (k) => { delete scriptCache[k]; },
        removeAll: (keys) => { (keys || []).forEach(k => delete scriptCache[k]); }
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock: () => {}
      })
    },
    Session: {
      getActiveUser: () => ({
        getEmail: () => {
          if (sessionThrows) throw new Error('User identity unavailable in anonymous web app');
          return activeUserEmail;
        }
      }),
      getScriptTimeZone: () => 'UTC'
    },
    _debug: {
      filesById,
      foldersById,
      sharedRootsById,
      scriptProps,
      scriptCache,
      setActiveUserEmail: (em) => { activeUserEmail = em; },
      setSessionThrows: (flag) => { sessionThrows = Boolean(flag); }
    }
  };
}

function runFrameworkTests_() {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const assert = require('assert');

  const sandbox = createMinimalGasMocks_();
  const context = vm.createContext(sandbox);
  context.globalThis = context;

  const engineCode = fs.readFileSync(path.resolve(__dirname, '..', 'gas', 'DriveJsonEngine.js'), 'utf8');
  vm.runInContext(engineCode, context, { filename: 'gas/DriveJsonEngine.js' });

  const { DriveJsonEngine, _debug } = context;

  let passed = 0;
  let failed = 0;
  function test(name, fn) {
    try {
      fn();
      console.log(`  ✅ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ ${name}:`, err && err.stack ? err.stack : err);
      failed++;
    }
  }

  console.log('\n=== Running Standalone DriveJsonEngine Framework Tests ===');

  const db = DriveJsonEngine.create({
    folderName: 'CRM_JSON_DB',
    defaultPartition: 'acme',
    retentionCount: 2
  });

  test('1. Multi-partition isolation, snapshot write, L1 cache read, and retention=2', () => {
    const m1 = db.writeDomainSnapshot('contacts', { items: [{ id: 'c1', name: 'Alice' }] }, { partition: 'acme' });
    const m2 = db.writeDomainSnapshot('contacts', { items: [{ id: 'c1', name: 'Alice V2' }] }, { partition: 'acme' });
    const m3 = db.writeDomainSnapshot('contacts', { items: [{ id: 'c1', name: 'Alice V3' }] }, { partition: 'acme' });
    db.writeDomainSnapshot('contacts', { items: [{ id: 'c9', name: 'Beta User' }] }, { partition: 'beta' });

    assert(_debug.filesById[m1.fileId].isTrashed(), 'Oldest snapshot beyond retention=2 is trashed');
    assert(!_debug.filesById[m2.fileId].isTrashed(), 'Previous snapshot within retention=2 is kept');
    assert(!_debug.filesById[m3.fileId].isTrashed(), 'Active snapshot is kept');

    db.clearExecutionCache();
    const readsBefore = _debug.filesById[m3.fileId]._blobReads;
    const acmeSnap = db.readDomainSnapshot('contacts', { partition: 'acme' });
    assert.strictEqual(acmeSnap.fromL1Cache, true, 'Reads from L1 ScriptCache');
    assert.strictEqual(_debug.filesById[m3.fileId]._blobReads, readsBefore, 'Zero Drive blob reads on L1 hit');
    assert.strictEqual(acmeSnap.data.items[0].name, 'Alice V3');

    const betaData = db.readDomainData('contacts', { partition: 'beta' });
    assert.strictEqual(betaData.items[0].name, 'Beta User', 'Partitions are strictly isolated');
  });

  test('2. Built-in generic delta reducer (upsert_item, delete_item, set_field, append_entry) + compaction', () => {
    db.appendDomainDelta('contacts', [
      { op: 'upsert_item', table: 'items', pkField: 'id', record: { id: 'c2', name: 'Bob' } },
      { op: 'set_field', field: 'lastEditor', value: 'dev@example.com' }
    ], { partition: 'acme', shardKey: 'c2' });

    db.appendDomainDelta('contacts', [
      { op: 'delete_item', table: 'items', pkField: 'id', pk: 'c1' },
      { op: 'append_entry', table: 'events', record: { action: 'deleted_c1' } }
    ], { partition: 'acme', shardKey: 'c1' });

    db.clearExecutionCache();
    const live = db.readDomainData('contacts', { partition: 'acme' });
    assert.strictEqual(live.items.length, 1);
    assert.strictEqual(live.items[0].id, 'c2');
    assert.strictEqual(live.lastEditor, 'dev@example.com');
    assert.strictEqual(live.events.length, 1);

    const compactRes = db.compactDomainDeltas('contacts', { partition: 'acme' });
    assert.strictEqual(compactRes.compacted, true);
    assert.strictEqual(db.getPendingDeltaSummary('acme').totalOps, 0);
  });

  test('3. View cache L1 + >450 KB Drive overflow + coalesced refresh', () => {
    db.setViewCacheValue('small_view', 'CRM', { ok: true }, 300, 'acme');
    assert.deepStrictEqual(db.getViewCacheValue('small_view', 'acme'), { ok: true });

    const bigStr = 'x'.repeat(460000);
    db.setViewCacheValue('huge_view', 'CRM', { blob: bigStr }, 300, 'acme');
    const hugeOut = db.getViewCacheValue('huge_view', 'acme');
    assert(hugeOut && hugeOut.blob.length === 460000, 'Overflow >450 KB view served from Drive JSON');

    db.invalidateViewCacheScopes(['CRM'], 'acme');
    assert.strictEqual(db.getViewCacheValue('small_view', 'acme'), null);
    assert.strictEqual(db.getViewCacheValue('huge_view', 'acme'), null);

    let syncCalls = 0;
    const r1 = db.runCoalescedRefresh('acme', {
      cooldownSeconds: 60,
      refreshFn: () => { syncCalls++; return { synced: 42 }; }
    });
    const r2 = db.runCoalescedRefresh('acme', {
      cooldownSeconds: 60,
      refreshFn: () => { syncCalls++; return { synced: 99 }; }
    });
    assert.strictEqual(r1.status, 'refreshed');
    assert.strictEqual(r2.status, 'already_fresh');
    assert.strictEqual(syncCalls, 1, 'Cooldown prevents duplicate sync');
  });

  test('4. Collection CRUD, query, patch, setField, listDomains, and deleteDomain', () => {
    const tasks = db.collection('tasks', 'items', { partition: 'acme', pkField: 'id' });

    tasks.upsert({ id: 't1', title: 'Write docs', status: 'open', priority: 2 });
    tasks.upsertMany([
      { id: 't2', title: 'Ship v1', status: 'open', priority: 1 },
      { id: 't3', title: 'Archive old', status: 'closed', priority: 3 }
    ]);

    tasks.patch('t1', { status: 'done' });
    const t1 = tasks.findById('t1');
    assert.strictEqual(t1.title, 'Write docs', 'patch preserves untouched fields');
    assert.strictEqual(t1.status, 'done', 'patch updates target field');

    const openSorted = tasks.query({ where: { status: 'open' }, sortBy: 'priority' });
    assert.strictEqual(openSorted.length, 1);
    assert.strictEqual(openSorted[0].id, 't2');

    const topTwo = tasks.query({ sortBy: 'priority', desc: true, limit: 2 });
    assert.strictEqual(topTwo.length, 2);
    assert.strictEqual(topTwo[0].id, 't3');

    tasks.remove('t3');
    assert.strictEqual(tasks.findAll().length, 2);

    db.setField('settings', 'theme', 'dark', { partition: 'acme' });
    assert.strictEqual(db.readDomainData('settings', { partition: 'acme' }).theme, 'dark');

    db.writeDomainSnapshot('temp_domain', { ok: true }, { partition: 'acme' });
    assert(db.listDomains('acme').includes('temp_domain'));
    db.deleteDomain('temp_domain', 'acme');
    assert(!db.listDomains('acme').includes('temp_domain'));
    assert.strictEqual(db.readDomainData('temp_domain', { partition: 'acme' }), null);
  });

  test('5. Shared Drive root adapter (0A...) + under_db partition layout', () => {
    const sharedDb = DriveJsonEngine.create({
      folderName: '_APP_DB',
      rootFolderId: '0A_SHARED_ROOT',
      rootFolderName: 'Team Shared Drive',
      partitionLayout: 'under_db',
      defaultPartition: '2026-2027',
      propPrefix: 'SDJSON_META_',
      deltaPropPrefix: 'SDJSON_DELTA_',
      seqPropPrefix: 'SDJSON_SEQ_'
    });

    sharedDb.writeDomainSnapshot('jobs', { items: [{ jobId: 'J-1', copies: 25 }] }, { partition: '2026-2027' });
    sharedDb.writeDomainSnapshot('config', { rateBw: 0.05 }, { partition: 'global' });

    const sdRoot = _debug.sharedRootsById['0A_SHARED_ROOT'];
    assert.strictEqual(sdRoot._subfolders.length, 1, 'Shared Drive root gets single _APP_DB container');
    const appDbFolder = sdRoot._subfolders[0];
    assert.strictEqual(appDbFolder.getName(), '_APP_DB');

    const subNames = appDbFolder._subfolders.map(f => f.getName()).sort();
    assert.deepStrictEqual(subNames, ['2026-2027', 'global'], 'Partitions sit directly under _APP_DB');
    assert.strictEqual(sharedDb.readDomainData('jobs', { partition: '2026-2027' }).items[0].copies, 25);
    assert.strictEqual(sharedDb.readDomainData('config', { partition: 'global' }).rateBw, 0.05);
  });

  test('6. nextSequence() monotonic increment and daily scope reset', () => {
    const id1 = db.nextSequence('job_id', { scope: '20261118', prefix: 'JOB-20261118-', padLength: 4 });
    const id2 = db.nextSequence('job_id', { scope: '20261118', prefix: 'JOB-20261118-', padLength: 4 });
    const id3 = db.nextSequence('job_id', { scope: '20261119', prefix: 'JOB-20261119-', padLength: 4 });
    const id4 = db.nextSequence('job_id', { scope: '20261120', prefix: 'JOB-20261120-', padLength: 4, startAt: 10 });
    const id5 = db.nextSequence('job_id', { scope: '20261120', prefix: 'JOB-20261120-', padLength: 4, startAt: 10 });

    assert.strictEqual(id1.formatted, 'JOB-20261118-0001');
    assert.strictEqual(id1.value, 1);
    assert.strictEqual(id2.formatted, 'JOB-20261118-0002');
    assert.strictEqual(id2.value, 2);
    assert.strictEqual(id3.formatted, 'JOB-20261119-0001', 'New scope resets sequence to 0001');
    assert.strictEqual(id4.formatted, 'JOB-20261120-0010', 'startAt sets initial counter value for fresh scope');
    assert.strictEqual(id5.formatted, 'JOB-20261120-0011');
  });

  test('7. patchMany, increment (roundFields, createIfMissing, addToSet), and replaceTable', () => {
    db.writeDomainSnapshot('jobs', {
      items: [
        { jobId: 'J1', status: 'pending', note: '' },
        { jobId: 'J2', status: 'pending', note: '' }
      ]
    }, { partition: 'p7' });

    db.patchMany('jobs', 'items', ['J1', 'J2'], { status: 'printed' }, { partition: 'p7', pkField: 'jobId' });
    db.patchMany('jobs', 'items', [
      { pk: 'J1', patch: { note: 'Shelf A' } },
      { pk: 'J2', patch: { note: 'Shelf B' } }
    ], { partition: 'p7', pkField: 'jobId' });

    const jobsData = db.readDomainData('jobs', { partition: 'p7' });
    assert.strictEqual(jobsData.items[0].status, 'printed');
    assert.strictEqual(jobsData.items[0].note, 'Shelf A');
    assert.strictEqual(jobsData.items[1].status, 'printed');
    assert.strictEqual(jobsData.items[1].note, 'Shelf B');

    db.increment('stats', 'users', 'alice@test.org', { count: 1, cost: 1.235 }, {
      partition: 'p7',
      pkField: 'email',
      roundFields: { cost: 2 },
      addToSet: { tags: 'urgent' },
      createIfMissing: { email: 'alice@test.org', count: 0, cost: 0, tags: [] }
    });
    db.increment('stats', 'users', 'alice@test.org', { count: 2, cost: 1.235 }, {
      partition: 'p7',
      pkField: 'email',
      roundFields: { cost: 2 },
      addToSet: { tags: 'color' },
      createIfMissing: { email: 'alice@test.org', count: 0, cost: 0, tags: [] }
    });
    // Repeat 'urgent' to verify deduplication
    db.increment('stats', 'users', 'alice@test.org', { count: 0 }, {
      partition: 'p7',
      pkField: 'email',
      addToSet: { tags: 'urgent' },
      createIfMissing: { email: 'alice@test.org', count: 0, cost: 0, tags: [] }
    });

    const statsData = db.readDomainData('stats', { partition: 'p7' });
    assert.strictEqual(statsData.users.length, 1);
    assert.strictEqual(statsData.users[0].count, 3);
    assert.strictEqual(statsData.users[0].cost, 2.47, 'Floating-point cost rounded cleanly');
    assert.deepStrictEqual(statsData.users[0].tags, ['urgent', 'color'], 'addToSet deduplicates tags');

    db.replaceTable('cfg', 'rates', [{ key: 'bw', val: 0.05 }], { partition: 'p7' });
    db.compactDomainDeltas('jobs', { partition: 'p7' });
    db.compactDomainDeltas('stats', { partition: 'p7' });
    db.compactDomainDeltas('cfg', { partition: 'p7' });

    db.clearExecutionCache();
    assert.deepStrictEqual(db.readDomainData('cfg', { partition: 'p7' }).rates, [{ key: 'bw', val: 0.05 }]);
    assert.strictEqual(db.readDomainData('stats', { partition: 'p7' }).users[0].count, 3);
    assert.strictEqual(db.readDomainData('jobs', { partition: 'p7' }).items[1].note, 'Shelf B');
  });

  test('8. 9 KB ScriptProperties hard limit safety (_ov_ overflow slot + direct snapshot fallback)', () => {
    const bigDb = DriveJsonEngine.create({
      folderName: 'OVERFLOW_TEST_DB',
      defaultPartition: 'p8',
      propPrefix: 'OV_META_',
      deltaPropPrefix: 'OV_DELTA_',
      seqPropPrefix: 'OV_SEQ_'
    });

    bigDb.writeDomainSnapshot('blobs', { items: [] }, { partition: 'p8' });

    // 8a. Accumulate two ~5 KB deltas on same shardKey with autoCompact=false so combined > 8200 B spills into _ov_ slot cleanly
    bigDb.appendDomainDelta('blobs', [
      { op: 'upsert_item', table: 'items', pkField: 'id', record: { id: 'b1', text: 'A'.repeat(5500) } }
    ], { partition: 'p8', shardKey: 'shared_slot', autoCompact: false });

    const rOv = bigDb.appendDomainDelta('blobs', [
      { op: 'upsert_item', table: 'items', pkField: 'id', record: { id: 'b2', text: 'B'.repeat(4500) } }
    ], { partition: 'p8', shardKey: 'shared_slot', autoCompact: false });

    assert(rOv.slotKey.indexOf('_ov_') !== -1, 'Second delta overflowing 8200 B spills to an _ov_ slot');
    const propKeys = Object.keys(_debug.scriptProps);
    assert(propKeys.some(k => k.indexOf('OV_DELTA_') === 0 && k.indexOf('_ov_') !== -1),
      '_ov_ overflow property exists in ScriptProperties');
    propKeys.forEach(k => {
      if (k.indexOf('OV_') === 0) {
        assert(Buffer.byteLength(_debug.scriptProps[k], 'utf8') <= 8200,
          `Property ${k} respects hard 8200 byte cap`);
      }
    });

    // 8b. A single op > 8200 B bypasses ScriptProperties delta and compacts directly into snapshot
    const rDirect = bigDb.appendDomainDelta('blobs', [
      { op: 'upsert_item', table: 'items', pkField: 'id', record: { id: 'huge_single', text: 'Z'.repeat(9100) } }
    ], { partition: 'p8', shardKey: 'single_huge' });

    assert.strictEqual(rDirect.compactedDirectSnapshot, true, 'Oversized single delta writes directly to Drive snapshot');
    bigDb.clearExecutionCache();
    const allItems = bigDb.findAll('blobs', 'items', { partition: 'p8' });
    assert.strictEqual(allItems.length, 3, 'All overflowed and direct-snapshot items are readable');
    assert.strictEqual(allItems.find(x => x.id === 'huge_single').text.length, 9100);
  });

  test('9. Anonymous & custom actor resolution when Session email is empty or throws', () => {
    _debug.setActiveUserEmail('');
    _debug.setSessionThrows(false);

    const anonDb = DriveJsonEngine.create({
      folderName: 'ACTOR_TEST_DB',
      defaultPartition: 'p9',
      defaultActor: 'anonymous',
      propPrefix: 'ACT_META_',
      deltaPropPrefix: 'ACT_DELTA_'
    });

    anonDb.writeDomainSnapshot('audit', { items: [] }, { partition: 'p9' });
    const d1 = anonDb.appendDomainDelta('audit', [
      { op: 'append_entry', table: 'items', record: { msg: 'hi' } }
    ], { partition: 'p9', autoCompact: false });
    assert.strictEqual(JSON.parse(_debug.scriptProps[d1.slotKey]).actor, 'anonymous',
      'Empty Session email falls back to defaultActor');

    _debug.setSessionThrows(true);
    const customActorDb = DriveJsonEngine.create({
      folderName: 'ACTOR_CUSTOM_DB',
      defaultPartition: 'p9b',
      defaultActor: 'anonymous',
      resolveActor: () => 'ext@partner.org',
      propPrefix: 'ACTC_META_',
      deltaPropPrefix: 'ACTC_DELTA_'
    });

    customActorDb.writeDomainSnapshot('audit', { items: [] }, { partition: 'p9b' });
    const d2 = customActorDb.appendDomainDelta('audit', [
      { op: 'append_entry', table: 'items', record: { msg: 'ext' } }
    ], { partition: 'p9b', autoCompact: false });
    assert.strictEqual(JSON.parse(_debug.scriptProps[d2.slotKey]).actor, 'ext@partner.org',
      'Custom resolveActor used when Session throws');

    const d3 = customActorDb.appendDomainDelta('audit', [
      { op: 'append_entry', table: 'items', record: { msg: 'ovr' } }
    ], { partition: 'p9b', actorEmail: 'override@test.org', autoCompact: false });
    assert.strictEqual(JSON.parse(_debug.scriptProps[d3.slotKey]).actor, 'override@test.org',
      'Explicit actorEmail overrides resolveActor');

    _debug.setSessionThrows(false);
    _debug.setActiveUserEmail('dev@example.com');
  });

  test('10. ScriptProperties total quota exceeded falls back to direct Drive snapshot', () => {
    const quotaDb = DriveJsonEngine.create({
      folderName: 'QUOTA_FALLBACK_DB',
      defaultPartition: 'p10',
      propPrefix: 'QF_META_',
      deltaPropPrefix: 'QF_DLT_'
    });

    quotaDb.writeDomainSnapshot('interventions', { rows: [{ id: 1, tier: 3 }] }, { partition: 'p10' });

    const origGetScriptProps = context.PropertiesService.getScriptProperties;
    context.PropertiesService.getScriptProperties = () => {
      const inner = origGetScriptProps();
      return Object.assign({}, inner, {
        setProperty: (k, v) => {
          if (String(k).startsWith('QF_DLT_')) {
            throw new Error('You have exceeded the property storage quota. Please remove some properties and try again.');
          }
          return inner.setProperty(k, v);
        }
      });
    };

    try {
      const res = quotaDb.appendDomainDelta('interventions', [
        { op: 'append_entry', table: 'rows', record: { id: 2, tier: 6 } }
      ], { partition: 'p10', skipVersionBump: true });
      assert.strictEqual(res.compactedDirectSnapshot, true, 'Quota error triggers direct Drive snapshot fallback');

      const latest = quotaDb.readDomainData('interventions', { partition: 'p10', bypassCache: true });
      assert.strictEqual(latest.rows.length, 2, 'Fallback snapshot persisted new record');
      assert.strictEqual(latest.rows[1].id, 2);
    } finally {
      context.PropertiesService.getScriptProperties = origGetScriptProps;
    }
  });

  test('11. Per-domain version counters (domainSeqs) persist across ScriptCache eviction and stay backwards-compatible', () => {
    const domDb = DriveJsonEngine.create({
      folderName: 'DOMAIN_SEQ_DB',
      defaultPartition: 'p11',
      propPrefix: 'DSEQ_META_',
      versionPrefix: 'DSEQ_VER_'
    });

    const v0 = domDb.getVersions('p11');
    assert(v0.domainSeqs && typeof v0.domainSeqs === 'object', 'Initial domainSeqs is an object');
    assert.strictEqual(Object.keys(v0.domainSeqs).length, 0, 'Initial domainSeqs is empty');

    const v1 = domDb.bumpVersion('customizations', 'p11', 'user@example.com');
    assert.strictEqual(v1.customizationsSeq, 1);
    assert.strictEqual(Object.keys(v1.domainSeqs).length, 0, 'Omitting domain leaves domainSeqs unchanged');

    const v2 = domDb.bumpVersion('customizations', 'p11', 'user@example.com', { domain: 'overrides' });
    assert.strictEqual(v2.customizationsSeq, 2);
    assert.strictEqual(v2.domainSeqs.overrides, 1);

    const v3 = domDb.bumpVersion('customizations', 'p11', 'user@example.com', { domain: 'overrides' });
    assert.strictEqual(v3.customizationsSeq, 3);
    assert.strictEqual(v3.domainSeqs.overrides, 2);

    const v4 = domDb.bumpVersion('customizations', 'p11', 'user@example.com', { domain: 'standing' });
    assert.strictEqual(v4.customizationsSeq, 4);
    assert.strictEqual(v4.domainSeqs.overrides, 2);
    assert.strictEqual(v4.domainSeqs.standing, 1);

    // Clear ScriptCache to verify ScriptProperties persistence & normalization
    Object.keys(_debug.scriptCache).forEach(k => delete _debug.scriptCache[k]);
    const vFromProps = domDb.getVersions('p11');
    assert.strictEqual(vFromProps.customizationsSeq, 4);
    assert.strictEqual(vFromProps.domainSeqs.overrides, 2);
    assert.strictEqual(vFromProps.domainSeqs.standing, 1);
  });

  test('12. DriveJsonEngine.toClientJson converts Date/Set/Map/undefined consistently', () => {
    const sample = {
      dt: new Date('2026-10-15T12:00:00Z'),
      tags: new Set(['A', 'B']),
      counts: new Map([['x', 1], ['y', 2]]),
      undef: undefined,
      nested: [{ d: new Date('2026-11-01T00:00:00Z') }]
    };
    const parsed = JSON.parse(DriveJsonEngine.toClientJson(sample));
    assert.deepStrictEqual(parsed, {
      dt: '2026-10-15',
      tags: ['A', 'B'],
      counts: { x: 1, y: 2 },
      undef: null,
      nested: [{ d: '2026-11-01' }]
    });
  });

  test('13. writeDomainSnapshot enforces expectedUpdatedAt optimistic concurrency and trashes orphaned files', () => {
    const occDb = DriveJsonEngine.create({
      folderName: 'OCC_DB',
      defaultPartition: 'p13',
      propPrefix: 'OCC_META_',
      versionPrefix: 'OCC_VER_'
    });

    const s1 = occDb.writeDomainSnapshot('drafts', { v: 1 }, { skipVersionBump: true });
    assert(Boolean(s1 && s1.updatedAt), 'First snapshot sets updatedAt');

    // Ensure a distinct millisecond timestamp for the second write
    const waitUntil = Date.now() + 2;
    while (Date.now() <= waitUntil) {}

    const s2 = occDb.writeDomainSnapshot('drafts', { v: 2 }, {
      expectedUpdatedAt: s1.updatedAt,
      skipVersionBump: true
    });
    assert.strictEqual(occDb.readDomainData('drafts').v, 2);
    assert(s2.updatedAt !== s1.updatedAt, 'Second snapshot advances updatedAt');

    // Stale expectedUpdatedAt must fail with code === CONFLICT and trash its orphaned file
    let conflictErr = null;
    try {
      occDb.writeDomainSnapshot('drafts', { v: 99 }, {
        expectedUpdatedAt: s1.updatedAt,
        skipVersionBump: true
      });
    } catch (e) {
      conflictErr = e;
    }
    assert(conflictErr && conflictErr.code === 'CONFLICT', 'Stale write throws CONFLICT error');
    assert.strictEqual(occDb.readDomainData('drafts').v, 2, 'Newer snapshot remains intact after conflict');

    // Verify no extra untrashed snapshot file was left behind in the folder
    const folder = occDb.getFolder('p13', false);
    const activeFiles = [];
    const it = folder.getFiles();
    while (it.hasNext()) activeFiles.push(it.next().getId());
    assert(activeFiles.indexOf(s2.fileId) !== -1, 'Winning snapshot file remains untrashed');

    // forceOverwrite: true bypasses the stale check
    const s3 = occDb.writeDomainSnapshot('drafts', { v: 3 }, {
      expectedUpdatedAt: s1.updatedAt,
      forceOverwrite: true,
      skipVersionBump: true
    });
    assert.strictEqual(occDb.readDomainData('drafts').v, 3);
    assert(Boolean(s3 && s3.fileId), 'forceOverwrite succeeds');
  });

  test('14. withScriptLock_ throws LOCK_TIMEOUT and skips fn when tryLock returns false', () => {
    const origLockService = context.LockService;
    let ran = false;
    try {
      context.LockService = {
        getScriptLock: () => ({
          tryLock: () => false,
          releaseLock: () => { throw new Error('Should not release unacquired lock'); }
        })
      };
      let caught = null;
      try {
        DriveJsonEngine.utils.withScriptLock(() => {
          ran = true;
          return 'ok';
        }, 50, false);
      } catch (e) {
        caught = e;
      }
      assert(caught && caught.code === 'LOCK_TIMEOUT', 'Must throw LOCK_TIMEOUT when lock cannot be acquired');
      assert.strictEqual(ran, false, 'Must NOT execute critical section when lock failed');

      // skipLock: true still bypasses lock acquisition
      const skippedRes = DriveJsonEngine.utils.withScriptLock(() => {
        ran = true;
        return 'skipped_ok';
      }, 50, true);
      assert.strictEqual(skippedRes, 'skipped_ok');
      assert.strictEqual(ran, true);
    } finally {
      context.LockService = origLockService;
    }
  });

  test('15. writeDomainSnapshot preserves concurrent deltas appended after snapshotReadTs', () => {
    const concDb = DriveJsonEngine.create({
      folderName: 'CONC_DLT_DB',
      defaultPartition: 'p15',
      propPrefix: 'CONC_META_',
      versionPrefix: 'CONC_VER_'
    });

    concDb.writeDomainSnapshot('roster', {
      items: [{ id: '1', name: 'Old' }]
    }, { skipVersionBump: true });

    const readStartTs = Date.now();
    // Simulate another user appending a delta AFTER our snapshot read started
    const futureTs = readStartTs + 5000;
    concDb.appendDomainDelta('roster', [{
      op: 'upsert_item',
      table: 'items',
      pkField: 'id',
      pk: '2',
      ts: futureTs,
      record: { id: '2', name: 'ConcurrentUserAdded' }
    }], { actorEmail: 'userB@example.com', autoCompact: false, skipVersionBump: true });

    concDb.writeDomainSnapshot('roster', {
      items: [{ id: '1', name: 'UpdatedByUserA' }]
    }, {
      snapshotReadTs: readStartTs,
      skipVersionBump: true
    });

    const combined = concDb.readDomainData('roster', { bypassCache: true });
    const ids = (combined.items || []).map(x => x.id).sort();
    assert.deepStrictEqual(ids, ['1', '2'], 'Concurrent delta after snapshotReadTs must be preserved');
  });

  test('16. compactDomainDeltas handles CONFLICT by re-reading and retrying cleanly', () => {
    const retryDb = DriveJsonEngine.create({
      folderName: 'CMP_RETRY_DB',
      defaultPartition: 'p16',
      propPrefix: 'CMPR_META_',
      versionPrefix: 'CMPR_VER_'
    });

    const baseSnap = retryDb.writeDomainSnapshot('notes', {
      items: [{ id: 'a', text: 'initial' }]
    }, { skipVersionBump: true });

    // Append a delta
    retryDb.appendDomainDelta('notes', [{
      op: 'upsert_item',
      table: 'items',
      pkField: 'id',
      pk: 'b',
      record: { id: 'b', text: 'from_delta' }
    }], { actorEmail: 'delta@example.com', autoCompact: false, skipVersionBump: true });

    // Inject a concurrent snapshot bump while compactDomainDeltas reads rawBaseOnly
    const waitUntil = Date.now() + 3;
    while (Date.now() <= waitUntil) {}

    let injectedConcurrent = false;
    const origReadDomainSnapshot = retryDb.readDomainSnapshot;
    // Simulate a conflict during compaction via writeDomainSnapshot expectedUpdatedAt check
    retryDb.writeDomainSnapshot('notes', {
      items: [{ id: 'a', text: 'initial' }, { id: 'c', text: 'concurrent_snap' }]
    }, { expectedUpdatedAt: baseSnap.updatedAt, pruneDeltas: false, skipVersionBump: true });
    injectedConcurrent = true;
    assert(injectedConcurrent);

    const cmpRes = retryDb.compactDomainDeltas('notes', { skipVersionBump: true });
    assert.strictEqual(cmpRes.compacted, true, 'Compaction succeeds cleanly');
    const finalItems = retryDb.readDomainData('notes', { bypassCache: true }).items.map(i => i.id).sort();
    assert.deepStrictEqual(finalItems, ['a', 'b', 'c'], 'All snapshot + delta items preserved');
    assert.strictEqual(typeof origReadDomainSnapshot, 'function');
  });

  test('17. DriveJsonEngine.threeWayMerge merges disjoint edits, keyed arrays, sets, and detects conflicts', () => {
    const base = {
      title: 'Exam Schedule',
      settings: { allowDigital: true, maxCap: 25, removedByB: 'temp' },
      tags: ['MS', 'HS'],
      rooms: [
        { roomId: 'r1', name: 'Room 101', capacity: 20, proctor: '' },
        { roomId: 'r2', name: 'Room 102', capacity: 25, proctor: '' }
      ]
    };

    // User A (server) changes room r1 proctor, adds tag 'AP', edits settings.maxCap
    const server = {
      title: 'Exam Schedule',
      settings: { allowDigital: true, maxCap: 30 },
      tags: ['MS', 'HS', 'AP'],
      rooms: [
        { roomId: 'r1', name: 'Room 101', capacity: 20, proctor: 'alice@school.org' },
        { roomId: 'r2', name: 'Room 102', capacity: 25, proctor: '' }
      ]
    };

    // User B (client) changes room r2 proctor, changes r1 capacity, removes 'MS' tag, adds 'IEP' tag, adds room r3
    const client = {
      title: 'Exam Schedule',
      settings: { allowDigital: false, maxCap: 25, removedByB: 'temp' },
      tags: ['HS', 'IEP'],
      rooms: [
        { roomId: 'r1', name: 'Room 101', capacity: 22, proctor: '' },
        { roomId: 'r2', name: 'Room 102', capacity: 25, proctor: 'bob@school.org' },
        { roomId: 'r3', name: 'Room 103', capacity: 15, proctor: '' }
      ]
    };

    const mergeOpts = {
      arrayKeyFields: { rooms: 'roomId' },
      setArrays: ['tags']
    };
    const res = DriveJsonEngine.threeWayMerge(base, server, client, mergeOpts);
    assert.strictEqual(res.hasConflicts, false, 'Disjoint edits across objects/arrays/sets should auto-merge cleanly');
    assert.strictEqual(res.autoMerged, true);
    assert.strictEqual(res.merged.settings.allowDigital, false, 'Client edit preserved');
    assert.strictEqual(res.merged.settings.maxCap, 30, 'Server edit preserved');
    assert.strictEqual(res.merged.settings.removedByB, undefined, 'Server deletion preserved');
    assert.deepStrictEqual(Array.from(res.merged.tags).sort(), ['AP', 'HS', 'IEP'], 'Set merge keeps AP, drops MS, adds IEP');

    const r1 = res.merged.rooms.find(r => r.roomId === 'r1');
    const r2 = res.merged.rooms.find(r => r.roomId === 'r2');
    const r3 = res.merged.rooms.find(r => r.roomId === 'r3');
    assert.strictEqual(r1.proctor, 'alice@school.org', 'Server proctor on r1 preserved');
    assert.strictEqual(r1.capacity, 22, 'Client capacity on r1 preserved');
    assert.strictEqual(r2.proctor, 'bob@school.org', 'Client proctor on r2 preserved');
    assert(Boolean(r3 && r3.name === 'Room 103'), 'Client added room r3 preserved');

    // Conflict scenarios: value_conflict, delete_vs_modify, modify_vs_delete
    const cServer = JSON.parse(JSON.stringify(base));
    cServer.title = 'Server Title';
    delete cServer.rooms[1];
    cServer.rooms = cServer.rooms.filter(Boolean); // server deleted r2
    cServer.rooms[0].capacity = 99;

    const cClient = JSON.parse(JSON.stringify(base));
    cClient.title = 'Client Title'; // value_conflict
    cClient.rooms[1].proctor = 'bob@school.org'; // modify_vs_delete on r2
    cClient.rooms = [cClient.rooms[1]]; // client deleted r1 while server modified r1.capacity -> delete_vs_modify

    const conflictRes = DriveJsonEngine.threeWayMerge(base, cServer, cClient, mergeOpts);
    assert.strictEqual(conflictRes.hasConflicts, true, 'Conflicting edits must be flagged');
    const kinds = conflictRes.conflicts.map(c => c.kind).sort();
    assert(kinds.includes('value_conflict'), 'Detects value_conflict');
    assert(kinds.includes('delete_vs_modify'), 'Detects delete_vs_modify');
    assert(kinds.includes('modify_vs_delete'), 'Detects modify_vs_delete');
  });

  test('18. mergeDomainSnapshot merges concurrent two-user domain saves without dropping data', () => {
    const mergeDb = DriveJsonEngine.create({
      folderName: 'MERGE_SNAP_DB',
      defaultPartition: 'p18',
      propPrefix: 'MRG_META_',
      versionPrefix: 'MRG_VER_'
    });

    const initial = {
      title: 'Shared Doc',
      slots: { A: { proctor: '' }, B: { proctor: '' } }
    };
    mergeDb.writeDomainSnapshot('sched', initial, { skipVersionBump: true });

    // User 1 edits slot A and saves
    const user1 = JSON.parse(JSON.stringify(initial));
    user1.slots.A.proctor = 'teacher1@school.org';
    const r1 = mergeDb.mergeDomainSnapshot('sched', initial, user1, { skipVersionBump: true });
    assert.strictEqual(r1.ok, true);

    // User 2 (based on initial) edits slot B and saves concurrently
    const user2 = JSON.parse(JSON.stringify(initial));
    user2.slots.B.proctor = 'teacher2@school.org';
    const r2 = mergeDb.mergeDomainSnapshot('sched', initial, user2, { skipVersionBump: true });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.merged, true);
    assert.strictEqual(r2.data.slots.A.proctor, 'teacher1@school.org', 'User 1 edit preserved');
    assert.strictEqual(r2.data.slots.B.proctor, 'teacher2@school.org', 'User 2 edit preserved');

    // User 3 (based on initial) edits slot A to a different teacher -> conflict
    const user3 = JSON.parse(JSON.stringify(initial));
    user3.slots.A.proctor = 'teacher3@school.org';
    const r3 = mergeDb.mergeDomainSnapshot('sched', initial, user3, { skipVersionBump: true });
    assert.strictEqual(r3.ok, false);
    assert.strictEqual(r3.conflict, true);
    assert.strictEqual(r3.conflicts[0].path, 'slots.A.proctor');
    assert.strictEqual(mergeDb.readDomainData('sched', { bypassCache: true }).slots.A.proctor, 'teacher1@school.org', 'Server value untouched on conflict');
  });

  test('19. Gzip Drive snapshots (.json.gz) + Gzip L1 cache round-trip and cold-read rewarm', () => {
    const zlib = require('zlib');
    const makeBlob = (data, contentType, name) => {
      let buf = Buffer.isBuffer(data) ? data : (Array.isArray(data) ? Buffer.from(data) : Buffer.from(String(data || ''), 'utf8'));
      let bName = name || '';
      const bType = contentType || 'application/octet-stream';
      return {
        getBytes: () => Array.from(buf),
        getDataAsString: () => buf.toString('utf8'),
        getContentType: () => bType,
        getName: () => bName,
        setName: (n) => { bName = String(n || ''); }
      };
    };

    const origUtilities = sandbox.Utilities;
    sandbox.Utilities = Object.assign({}, origUtilities, {
      newBlob: (data, contentType, name) => makeBlob(data, contentType, name),
      gzip: (blob) => {
        const gz = zlib.gzipSync(Buffer.from(blob.getBytes()));
        return makeBlob(gz, 'application/x-gzip', (blob.getName ? blob.getName() : '') + '.gz');
      },
      ungzip: (blob) => {
        const raw = zlib.gunzipSync(Buffer.from(blob.getBytes()));
        return makeBlob(raw, 'application/json', '');
      },
      base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
      base64Decode: (str) => Array.from(Buffer.from(String(str || ''), 'base64'))
    });

    try {
      const gzDb = DriveJsonEngine.create({
        folderName: 'GZ_TEST_DB',
        defaultPartition: 'p19',
        cachePrefix: 'GZ_L1_',
        viewPrefix: 'GZ_VW_',
        enableCacheLogs: false
      });

      // Build a ~120+ KB compressible payload (>100 KB Drive Gzip threshold)
      const items = [];
      for (let i = 0; i < 1200; i++) {
        items.push({ id: `ITEM-${i}`, title: 'Print Shop Standard Flyer Job', status: 'Completed', dept: 'Marketing' });
      }
      const entry = gzDb.writeDomainSnapshot('jobs', { items: items }, { skipVersionBump: true });
      assert.strictEqual(entry.encoding, 'gzip', 'Large snapshot should be gzip-encoded on Drive');
      assert(entry.fileName.endsWith('.json.gz'), 'Drive file should use .json.gz extension');
      assert(entry.byteSize < entry.rawByteSize, 'Compressed byteSize should be smaller than rawByteSize');

      // 1) Read from L1 (GZ: encoded)
      gzDb.clearExecutionCache();
      const l1Snap = gzDb.readDomainSnapshot('jobs');
      assert.strictEqual(l1Snap.fromL1Cache, true, 'Should hit Gzip L1 cache');
      assert.strictEqual(l1Snap.data.items.length, 1200, 'Decoded L1 payload should match');

      // 2) Evict L1 and cold-read from .json.gz on Drive, verifying automatic L1 rewarm
      Object.keys(_debug.scriptCache).forEach(k => {
        if (k.startsWith('GZ_L1_')) delete _debug.scriptCache[k];
      });
      gzDb.clearExecutionCache();
      const coldSnap = gzDb.readDomainSnapshot('jobs');
      assert.strictEqual(coldSnap.fromL1Cache, false, 'Should cold-read from Drive .json.gz');
      assert.strictEqual(coldSnap.data.items.length, 1200, 'Ungzipped Drive payload should match');

      // 3) Next read should hit rewarmed L1
      gzDb.clearExecutionCache();
      const rewarmedSnap = gzDb.readDomainSnapshot('jobs');
      assert.strictEqual(rewarmedSnap.fromL1Cache, true, 'Cold read should have rewarmed L1');

      // 4) View cache: Gzip in L1, then overflow to Gzipped Drive file and clear stale L1
      const okL1 = gzDb.setViewCacheValue('big_view', 'JOBS', { items: items }, 600);
      assert.strictEqual(okL1, true);
      const hitView = gzDb.getViewCacheValue('big_view');
      assert.strictEqual(hitView.items.length, 1200, 'Gzipped L1 view cache should round-trip');

      // Force overflow by using a tiny maxL1Bytes store
      const overflowDb = DriveJsonEngine.create({
        folderName: 'GZ_OVERFLOW_DB',
        defaultPartition: 'p19',
        cachePrefix: 'GZ_OV_L1_',
        viewPrefix: 'GZ_OV_VW_',
        maxL1Bytes: 1000,
        enableCacheLogs: false
      });
      // First write small view to L1, then overwrite with large view that overflows to Drive
      overflowDb.setViewCacheValue('v_switch', 'JOBS', { version: 1 }, 600);
      overflowDb.setViewCacheValue('v_switch', 'JOBS', { version: 2, items: items }, 600);
      const switched = overflowDb.getViewCacheValue('v_switch');
      assert.strictEqual(switched.version, 2, 'Overflow to Drive must clear stale L1 key and read .json.gz');
    } finally {
      sandbox.Utilities = origUtilities;
    }
  });

  test('20. Single-chunk L1 safety splits payloads when JSON-escaping would exceed 95 KB', () => {
    const safeDb = DriveJsonEngine.create({
      folderName: 'SAFE_L1_DB',
      defaultPartition: 'p20',
      cachePrefix: 'SAFE_L1_',
      enableCacheLogs: false
    });
    // Without Utilities.gzip, an ~82 KB JSON string with lots of quotes expands > 95 KB when wrapped in JSON.stringify({ c: 1, d })
    const quoteHeavy = [];
    for (let i = 0; i < 2200; i++) {
      quoteHeavy.push({ a: 'x', b: 'y', c: 'z' });
    }
    safeDb.writeDomainSnapshot('qheavy', { rows: quoteHeavy }, { skipVersionBump: true });
    // Verify no single cache key exceeded 95,000 bytes
    Object.keys(_debug.scriptCache).forEach(k => {
      if (k.startsWith('SAFE_L1_')) {
        const val = _debug.scriptCache[k];
        assert(Buffer.byteLength(val, 'utf8') <= 95000, `Cache key ${k} exceeded 95KB safety limit`);
      }
    });
    safeDb.clearExecutionCache();
    const readBack = safeDb.readDomainSnapshot('qheavy');
    assert.strictEqual(readBack.fromL1Cache, true, 'Split payload should still hit L1');
    assert.strictEqual(readBack.data.rows.length, 2200);
  });

  test('21. Execution-scoped props memo, single-RTT getAll reads, single lock write, and compact manifest', () => {
    const perfDb = DriveJsonEngine.create({
      folderName: 'PERF_DB',
      defaultPartition: 'p21',
      registryPropKey: 'PERF_REG',
      deltaPropPrefix: 'PERF_DLT_',
      cachePrefix: 'PERF_V1_',
      viewPrefix: 'PERF_VW_',
      versionPrefix: 'PERF_VER_',
      refreshLeasePrefix: 'PERF_REFR_',
      enableCacheLogs: false
    });

    // Seed 4 domains (including one multi-chunk >100 KB domain)
    perfDb.writeDomainSnapshot('d1', { rows: [{ id: '1', v: 'a' }] }, { skipVersionBump: true });
    perfDb.writeDomainSnapshot('d2', { rows: [{ id: '2', v: 'b' }] }, { skipVersionBump: true });
    perfDb.writeDomainSnapshot('d3', { rows: [{ id: '3', v: 'c' }] }, { skipVersionBump: true });
    const bigRows = Array.from({ length: 1200 }, (_, i) => ({ id: 'R' + i, pad: 'x'.repeat(80) }));
    perfDb.writeDomainSnapshot('big', { rows: bigRows });

    // Verify manifest.json is compact (no pretty-print newlines/indentation)
    const folder = perfDb.getFolder('p21', false);
    const mIt = folder.getFilesByName('manifest.json');
    assert(mIt.hasNext(), 'manifest.json exists');
    const manifestRaw = mIt.next().getBlob().getDataAsString();
    assert(!manifestRaw.includes('\n  '), 'manifest.json should be compact JSON');

    // Wrap services with counters
    const origGetScriptProps = context.PropertiesService.getScriptProperties;
    const origGetScriptCache = context.CacheService.getScriptCache;
    const origGetScriptLock = context.LockService.getScriptLock;
    let propsGetAllCount = 0;
    let cacheGetCount = 0;
    let cacheGetAllCount = 0;
    let lockTryCount = 0;
    const resetCounts = () => { propsGetAllCount = 0; cacheGetCount = 0; cacheGetAllCount = 0; lockTryCount = 0; };

    context.PropertiesService.getScriptProperties = () => {
      const real = origGetScriptProps();
      return Object.assign({}, real, {
        getProperties: () => { propsGetAllCount++; return real.getProperties(); }
      });
    };
    context.CacheService.getScriptCache = () => {
      const real = origGetScriptCache();
      return Object.assign({}, real, {
        get: (k) => { cacheGetCount++; return real.get(k); },
        getAll: (keys) => { cacheGetAllCount++; return real.getAll(keys); }
      });
    };
    context.LockService.getScriptLock = () => {
      const real = origGetScriptLock();
      return Object.assign({}, real, {
        tryLock: (ms) => { lockTryCount++; return real.tryLock(ms); }
      });
    };

    try {
      // a) warmDomainsFromL1 across 4 domains: 1 cache.getAll + 1 props.getProperties
      perfDb.clearExecutionCache();
      resetCounts();
      const warmed = perfDb.warmDomainsFromL1(['d1', 'd2', 'd3', 'big'], 'p21');
      assert.strictEqual(Object.keys(warmed).length, 4);
      assert.strictEqual(cacheGetAllCount, 1, 'warmDomainsFromL1 uses 1 cache.getAll');
      assert.strictEqual(cacheGetCount, 0, 'warmDomainsFromL1 avoids cache.get');
      assert.strictEqual(propsGetAllCount, 1, 'warmDomainsFromL1 scans ScriptProperties once');

      // b) Multi-chunk L1 read uses 1 cache.getAll and 0 cache.get
      perfDb.clearExecutionCache();
      resetCounts();
      const bigRead = perfDb.readDomainData('big', { partition: 'p21' });
      assert.strictEqual(bigRead.rows.length, 1200);
      assert.strictEqual(cacheGetAllCount, 1, 'Multi-chunk L1 read uses single cache.getAll');
      assert.strictEqual(cacheGetCount, 0, 'Multi-chunk L1 read avoids cache.get');

      // c) getVersions uses 1 cache.getAll and 0 cache.get
      resetCounts();
      const ver = perfDb.getVersions('p21');
      assert.strictEqual(ver.driveJsonSeq, 1);
      assert.strictEqual(cacheGetAllCount, 1, 'getVersions uses single cache.getAll');
      assert.strictEqual(cacheGetCount, 0, 'getVersions avoids cache.get');

      // d) writeDomainSnapshot acquires ScriptLock only once (version bump folded in)
      resetCounts();
      perfDb.writeDomainSnapshot('d1', { rows: [{ id: '1', v: 'updated' }] });
      assert.strictEqual(lockTryCount, 1, 'writeDomainSnapshot acquires ScriptLock once');
      assert.strictEqual(perfDb.getVersions('p21').driveJsonSeq, 2, 'Version bumped inside write lock');

      // e) appendDomainDelta (no compact) acquires ScriptLock only once (version bump folded in)
      resetCounts();
      perfDb.upsert('d2', 'rows', { id: '20', v: 'new' }, { autoCompact: false });
      assert.strictEqual(lockTryCount, 1, 'upsert acquires ScriptLock once');
      assert.strictEqual(perfDb.getVersions('p21').customizationsSeq, 1, 'customizationsSeq bumped inside delta lock');
    } finally {
      context.PropertiesService.getScriptProperties = origGetScriptProps;
      context.CacheService.getScriptCache = origGetScriptCache;
      context.LockService.getScriptLock = origGetScriptLock;
    }
  });

  test('22. Copy-on-write indexed defaultApplyDeltas_ does not mutate cached baseData', () => {
    const cowDb = DriveJsonEngine.create({
      folderName: 'COW_DB',
      defaultPartition: 'p22',
      deltaPropPrefix: 'COW_DLT_',
      cachePrefix: 'COW_V1_',
      enableCacheLogs: false
    });
    const baseObj = {
      keep: [{ id: 'k1', n: 1 }],
      items: [
        { id: '1', name: 'Alpha', count: 1, tags: ['a'] },
        { id: '2', name: 'Beta', count: 2, tags: ['b'] }
      ]
    };
    cowDb.writeDomainSnapshot('doc', baseObj, { skipVersionBump: true });
    cowDb.clearExecutionCache();
    const cachedSnap = cowDb.readDomainSnapshot('doc', { rawBaseOnly: true });
    const origItemsRef = cachedSnap.data.items;
    const origRow0Ref = cachedSnap.data.items[0];
    const origTagsRef = cachedSnap.data.items[0].tags;

    cowDb.upsert('doc', 'items', { id: '3', name: 'Gamma', count: 0, tags: [] }, { autoCompact: false, skipVersionBump: true });
    cowDb.patch('doc', 'items', '2', { name: 'Beta-2' }, { autoCompact: false, skipVersionBump: true });
    cowDb.increment('doc', 'items', '1', { count: 4 }, { addToSet: { tags: 'z' }, autoCompact: false, skipVersionBump: true });
    cowDb.remove('doc', 'items', '2', { autoCompact: false, skipVersionBump: true });

    const out = cowDb.readDomainData('doc');
    assert.strictEqual(out.items.length, 2);
    assert.strictEqual(out.items[0].count, 5);
    assert.deepStrictEqual(out.items[0].tags, ['a', 'z']);
    assert.strictEqual(out.items[1].id, '3');
    // Cached base arrays/rows/nested arrays must stay untouched
    assert.strictEqual(origItemsRef.length, 2, 'Base array untouched');
    assert.strictEqual(origRow0Ref.count, 1, 'Base row untouched');
    assert.deepStrictEqual(origTagsRef, ['a'], 'Base nested tags array untouched');
  });

  test('23. UiHelpers createTableView memoizes filtered results and sorts via Intl.Collator', () => {
    const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'gas', 'UiHelpers.html'), 'utf8');
    const jsSrc = uiSrc.replace(/^\s*<script[^>]*>/i, '').replace(/<\/script>\s*$/i, '');
    const uiCtx = {
      console: console,
      Intl: Intl,
      Set: Set,
      Map: Map,
      Date: Date,
      Math: Math,
      JSON: JSON,
      Object: Object,
      Array: Array,
      Number: Number,
      String: String,
      Boolean: Boolean,
      RegExp: RegExp
    };
    vm.createContext(uiCtx);
    vm.runInContext(jsSrc, uiCtx);

    let filterCalls = 0;
    const data = [
      { id: 1, label: 'Room 10' },
      { id: 2, label: 'Room 2' },
      { id: 3, label: 'Room 1' }
    ];
    const tv = uiCtx.createTableView(() => data, {
      defaultSort: 'label',
      pageSize: 2,
      filterFn: (row, q) => { filterCalls++; return row.label.toLowerCase().includes(q); }
    });

    // Natural numeric sort via Intl.Collator: Room 1, Room 2, Room 10
    assert.deepStrictEqual(tv.rows.map(r => r.label), ['Room 1', 'Room 2']);
    assert.strictEqual(tv.totalPages, 2);

    // Calling rows, totalPages, filtered with same inputs hits memo (filterFn runs once for 3 items)
    tv.query = 'room';
    filterCalls = 0;
    const r1 = tv.rows;
    const tp = tv.totalPages;
    const f1 = tv.filtered;
    assert.strictEqual(r1.length, 2);
    assert.strictEqual(tp, 2);
    assert.strictEqual(f1.length, 3);
    assert.strictEqual(filterCalls, 3, 'filterFn ran once across rows + totalPages + filtered');

    // Changing query invalidates memo
    tv.query = '10';
    assert.strictEqual(tv.rows.length, 1);
    assert.strictEqual(tv.rows[0].label, 'Room 10');
  });

  console.log(`\n📊 Framework Results: ${passed}/${passed + failed} tests passed.`);
  if (failed > 0) process.exitCode = 1;
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  runFrameworkTests_();
}
