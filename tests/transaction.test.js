const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { planChanges, applyChanges, listBackups, restoreBackup } = require('../generator/lib/transaction');
const digest = data => createHash('sha256').update(data).digest('hex');
const backups = '.assemble/backups';

function project(title, run) {
  test(title, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-txn-'));
    const file = name => path.join(root, name);
    const read = name => fs.readFileSync(file(name), 'utf8');
    const write = (name, data) => {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      fs.writeFileSync(file(name), data);
    };
    const plan = (outputs, deleted = []) => planChanges(root, new Map(
      Object.entries(outputs).map(([name, data]) => [name, Buffer.from(data)])
    ), new Set(deleted));
    try { run({ t, root, file, read, write, plan }); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
}

project('preview is read-only, empty updates and additions alone need no backup', ({ root, file, plan }) => {
  const rows = plan({ 'a/b/c': '' }, ['gone']);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'added');
  assert.equal(rows[0].before, null);
  assert.equal(rows[0].after, digest(''));
  assert.equal(applyChanges(root, rows), null);
  const before = fs.statSync(file('a/b/c'));
  const clean = plan({ 'a/b/c': '' }, ['a/b/c']);
  assert.equal(clean[0].kind, 'unchanged');
  assert.equal(applyChanges(root, clean), null);
  assert.equal(before.mtimeMs, fs.statSync(file('a/b/c')).mtimeMs);
  assert.deepEqual(listBackups(root), []);
  assert.deepEqual(fs.readdirSync(root), ['a']);
});

project('mixed generations round-trip exact bytes, file modes and nested directories', ({ root, file, plan, write, read }) => {
  const binary = Buffer.from([255, 0, 0, 13, 10, 254]);
  write('x', binary);
  write('obsolete/a', binary);
  write('obsolete/b', '');
  write('untouched', 'original');
  if (process.platform !== 'win32') fs.chmodSync(file('x'), 0o750);
  const rows = plan({ x: 'v2', 'new/deep/z': 'new', untouched: 'original' }, ['obsolete/a', 'obsolete/b']);
  assert.deepEqual(rows.map(row => row.kind), ['modified', 'added', 'unchanged', 'removed', 'removed']);
  const id = applyChanges(root, rows);
  assert.deepEqual(listBackups(root), [id]);
  assert.equal(read(backups + '/.gitignore'), '*\n');
  const dir = file(backups + '/' + id);
  assert.equal(fs.readdirSync(dir).length, 3); // inventory and two unique blobs
  assert.equal(fs.existsSync(file('obsolete')), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o077, 0);
    for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0);
    assert.equal(fs.statSync(file('x')).mode & 0o777, 0o750);
  }
  const later = applyChanges(root, plan({ x: 'v3' }));
  assert.notEqual(id, later);
  assert.deepEqual(listBackups(root), [id, later].sort());
  assert.throws(() => restoreBackup(root, id), /changed/);
  assert.equal(read('new/deep/z'), 'new');
  restoreBackup(root, later);
  write('untouched', 'edited');
  restoreBackup(root, id);
  assert.deepEqual(fs.readFileSync(file('x')), binary);
  assert.deepEqual(fs.readFileSync(file('obsolete/a')), binary);
  assert.equal(read('obsolete/b'), '');
  assert.equal(read('untouched'), 'edited');
  assert.equal(fs.existsSync(file('new')), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file('x')).mode & 0o777, 0o750);
});

project('preflight refuses changed inputs and modified output buffers before writing', ({ root, write, read, plan }) => {
  write('x', 'old');
  const rows = plan({ x: 'new', y: 'second' });
  write('y', 'another writer');
  assert.throws(() => applyChanges(root, rows), /changed/);
  assert.equal(read('x'), 'old');
  const altered = plan({ x: 'new' });
  altered[0].content.fill(0);
  assert.throws(() => applyChanges(root, altered), /Invalid/);
  assert.deepEqual(fs.readdirSync(root).sort(), ['x', 'y']);
});

project('a mid-commit failure rolls back old content, new files, temps and folders', ({ root, write, read, plan, file }) => {
  write('x', 'old');
  write('z', 'last');
  const rows = plan({ x: 'first', 'new/deep/y': 'second', z: 'fail' });
  const rename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    if (dest === file('z')) throw new Error('injected failure');
    rename(src, dest);
  };
  try { assert.throws(() => applyChanges(root, rows), /injected failure/); }
  finally { fs.renameSync = rename; }
  assert.equal(read('x'), 'old');
  assert.equal(read('z'), 'last');
  assert.equal(fs.existsSync(file('new')), false);
  assert.deepEqual(fs.readdirSync(root).sort(), ['x', 'z']);
  assert.deepEqual(listBackups(root), []);
});

project('backup write failure leaves no partial archive or changed destination', ({ root, write, read, plan }) => {
  write('x', 'old');
  const rows = plan({ x: 'new' });
  const writeFile = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    if (Buffer.isBuffer(data) && data.toString() === 'old') throw new Error('injected disk error');
    writeFile(file, data, options);
  };
  try { assert.throws(() => applyChanges(root, rows), /injected disk error/); }
  finally { fs.writeFileSync = writeFile; }
  assert.equal(read('x'), 'old');
  assert.deepEqual(fs.readdirSync(root), ['x']);
});

project('failed restore rolls back the undo and leaves the backup reusable', ({ root, write, read, plan, file }) => {
  write('x', 'old');
  write('y', 'deleted');
  const id = applyChanges(root, plan({ z: 'new', x: 'changed' }, ['y']));
  const rename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    if (dest === file('y')) throw new Error('restore failed');
    rename(src, dest);
  };
  try { assert.throws(() => restoreBackup(root, id), /restore failed/); }
  finally { fs.renameSync = rename; }
  assert.equal(read('x'), 'changed');
  assert.equal(read('z'), 'new');
  assert.equal(fs.existsSync(file('y')), false);
  restoreBackup(root, id);
  assert.equal(read('y'), 'deleted');
});

project('reject unsafe destinations, ambiguous names and invalid restore ids', ({ root, file, plan }) => {
  for (const name of ['', '.', '../x', 'a//x', '/x', file('x'), 'C:/x', 'a\\b', 'x:y',
    '.git/config', 'a/.GIT/hooks/post-commit', '.assemble/BACKUPS/id', '.assemble/backups', 'con.txt', 'x.']) {
    assert.throws(() => plan({ [name]: '' }), /path/i);
    assert.throws(() => plan({}, [name]), /path/i);
    assert.throws(() => restoreBackup(root, name), /Invalid backup id/);
  }
  assert.throws(() => plan({ 'a/b': 'x', a: 'y' }), /collision/);
  assert.throws(() => plan({ A: 'x', a: 'y' }), /Duplicate/);
  assert.deepEqual(fs.readdirSync(root), []);
});

project('reject links and junctions in the project or backup store', ({ root, file, plan, write, read, t }) => {
  write('actual/x', 'old');
  try { fs.symlinkSync(file('actual'), file('link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Link creation unavailable'); throw error; }
  assert.throws(() => plan({ 'link/x': 'would overwrite' }), /unsafe/i);
  fs.mkdirSync(file('.assemble'));
  fs.symlinkSync(file('actual'), file(backups), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => applyChanges(root, plan({ 'actual/x': 'new' })), /unsafe/i);
  assert.throws(() => listBackups(root), /unsafe/i);
  assert.equal(read('actual/x'), 'old');
});

project('a corrupt blob or altered inventory blocks every restore operation', ({ root, plan, write, read }) => {
  write('a', 'old');
  const id = applyChanges(root, plan({ b: 'added', a: 'new' }));
  const prefix = backups + '/' + id + '/';
  write(prefix + digest('old'), 'damaged');
  assert.throws(() => restoreBackup(root, id), /corrupt backup blob/);
  write(prefix + digest('old'), 'old');
  const doc = JSON.parse(read(prefix + 'inventory.json'));
  doc.files[0].path = 'other-file';
  write(prefix + 'inventory.json', JSON.stringify(doc));
  assert.throws(() => restoreBackup(root, id), /corrupt backup inventory/);
  assert.equal(read('a'), 'new');
  assert.equal(read('b'), 'added');
});

project('even a matching inventory digest cannot authorize unsafe or malformed records', ({ root, write, file, read }) => {
  write('target', 'keep');
  write('.git/config', 'keep');
  const addition = { path: 'target', before: null, after: digest('keep'), beforeMode: null,
    afterMode: fs.statSync(file('target')).mode & 0o777 };
  for (const files of [
    [addition, { ...addition, path: '.git/config' }],
    [addition, { ...addition, path: '../escape' }],
    [addition, { ...addition, path: '.assemble/backups/x' }],
    [addition, addition],
    [{ ...addition, before: '../escape' }],
    [{ ...addition, beforeMode: 0o755 }],
    [{ ...addition, extra: true }],
    [],
  ]) {
    const inventory = JSON.stringify({ version: 1, files });
    const id = '1700000000000-0123456789ab-' + digest(inventory).slice(0, 32);
    write(backups + '/' + id + '/inventory.json', inventory);
    assert.throws(() => restoreBackup(root, id), /Unsafe|Duplicate|Invalid/);
    assert.equal(read('target'), 'keep');
    assert.equal(read('.git/config'), 'keep');
  }
});
