/**
 * Plan, apply and undo one generation. All public paths are project-relative
 * POSIX names. The inventory stores hashes and modes, never command lines or
 * absolute paths. Only preimages of changed files are saved.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertSafePath, safeUnlinkSync, safeRemoveEmptyDirSync } = require('./paths');

const BACKUPS = '.assemble/backups';
const ID = /^\d{13}-[a-f0-9]{12}-[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const nonce = () => crypto.randomBytes(6).toString('hex');
const safe = (root, name) => assertSafePath(name, root, 'Transaction path');

// Reject aliases even on hosts where they currently name distinct files.
// In particular no path from a restore inventory can edit the backup store.
function validateNames(names) {
  const files = new Set();
  for (const name of names) {
    if (typeof name !== 'string' || /[\x00-\x1f\\:*?"<>|]/.test(name)) {
      throw new Error('Invalid transaction path');
    }
    const key = name.normalize('NFC').toLowerCase();
    if (key === '.assemble' || key === BACKUPS || key.startsWith(BACKUPS + '/') ||
        key.split('/').some(s => !s || /[. ]$/.test(s) || s === '.git' ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(s) || /~\d+(\.|$)/.test(s))) {
      throw new Error(`Unsafe transaction path: ${name}`);
    }
    if (files.has(key)) throw new Error(`Duplicate transaction path: ${name}`);
    files.add(key);
  }
  for (const key of files) {
    for (let dir = path.posix.dirname(key); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (files.has(dir)) throw new Error(`File/directory collision: ${dir}`);
    }
  }
}

function snapshot(root, name) {
  const file = safe(root, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { hash: null, mode: null, data: null };
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected a regular file without hard links: ${name}`);
  const data = fs.readFileSync(file);
  return { hash: sha(data), mode: stat.mode & 0o777, data };
}

function kind(before, after) {
  if (before === after) return 'unchanged';
  if (before === null) return 'added';
  return after === null ? 'removed' : 'modified';
}

function planChanges(root, outputs, removals = new Set()) {
  const names = new Set([...outputs.keys(), ...removals]);
  validateNames(names);
  const rows = [];
  for (const name of names) {
    const old = snapshot(root, name);
    if (!outputs.has(name) && old.hash === null) continue;
    const content = outputs.has(name) ? Buffer.from(outputs.get(name)) : null;
    const after = content === null ? null : sha(content);
    const defaultMode = process.platform === 'win32' ? 0o666 : 0o666 & ~process.umask();
    rows.push({
      path: name, kind: kind(old.hash, after), before: old.hash, after, content,
      beforeMode: old.mode, afterMode: after === null ? null : old.mode ?? defaultMode,
    });
  }
  return rows;
}

function validImage(hash, mode) {
  return hash === null ? mode === null :
    typeof hash === 'string' && HASH.test(hash) && Number.isInteger(mode) && mode >= 0 && mode <= 0o777;
}

function checkBefore(root, row) {
  const current = snapshot(root, row.path);
  if (current.hash !== row.before || current.mode !== row.beforeMode) {
    throw new Error(`File changed since preview or backup: ${row.path}`);
  }
  return current.data;
}

function reverse(row, content) {
  return {
    path: row.path, kind: kind(row.after, row.before), content,
    before: row.after, after: row.before, beforeMode: row.afterMode, afterMode: row.beforeMode,
  };
}

function saveBackup(root, changes, originals) {
  const files = changes.map(({ path, before, after, beforeMode, afterMode }) =>
    ({ path, before, after, beforeMode, afterMode }));
  const inventory = JSON.stringify({ version: 1, files }, null, 2) + '\n';
  // Bind the chosen id to the inventory. This detects edits to paths or
  // metadata as well as corruption of a blob (checked separately on load).
  const id = `${Date.now()}-${nonce()}-${sha(inventory).slice(0, 32)}`;
  const folder = `${BACKUPS}/${id}`;
  const dirs = new Set(['.assemble', BACKUPS].filter(name => !fs.existsSync(safe(root, name))));
  const ignore = BACKUPS + '/.gitignore';
  const existing = snapshot(root, ignore).data;
  if (existing && !/^\*(\r?\n)?$/.test(existing.toString())) {
    throw new Error(`Refusing to overwrite an existing ${ignore}`);
  }
  const written = new Set();
  function write(file, data) {
    if (written.has(file)) return;
    const fd = fs.openSync(safe(root, file), 'wx', 0o600);
    written.add(file);
    try { fs.writeFileSync(fd, data); }
    finally { fs.closeSync(fd); }
  }
  function discard() {
    for (const file of written) {
      if (file !== ignore) safeUnlinkSync(file, root);
    }
    if (dirs.has(folder)) safeRemoveEmptyDirSync(folder, root);
    // Keep the ignore rule if another transaction populated this store.
    if (written.has(ignore) && fs.readdirSync(safe(root, BACKUPS)).length === 1) {
      safeUnlinkSync(ignore, root);
    }
    prune(root, dirs);
  }
  try {
    fs.mkdirSync(safe(root, BACKUPS), { recursive: true, mode: 0o700 });
    if (!existing) write(ignore, '*\n');
    fs.mkdirSync(safe(root, folder), { mode: 0o700 });
    dirs.add(folder);
    for (const row of changes) {
      if (row.before !== null) write(folder + '/' + row.before, originals.get(row.path));
    }
    write(folder + '/inventory.json', inventory);
    return { id, discard };
  } catch (error) {
    discard();
    throw error;
  }
}

function listBackups(root) {
  const dir = safe(root, BACKUPS);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(id =>
    ID.test(id) && fs.existsSync(safe(root, `${BACKUPS}/${id}/inventory.json`))).sort();
}

function restoreBackup(root, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Invalid backup id');
  const folder = `${BACKUPS}/${id}`;
  const inventory = snapshot(root, folder + '/inventory.json').data;
  if (!inventory || !id.endsWith('-' + sha(inventory).slice(0, 32))) {
    throw new Error('Missing or corrupt backup inventory');
  }
  const doc = JSON.parse(inventory);
  if (!doc || doc.version !== 1 || !Array.isArray(doc.files) || !doc.files.length ||
      Object.keys(doc).length !== 2) throw new Error('Invalid backup inventory');
  const rows = doc.files.map(row => {
    if (!row || typeof row.path !== 'string' || Object.keys(row).length !== 5 ||
        !validImage(row.before, row.beforeMode) || !validImage(row.after, row.afterMode) ||
        row.before === row.after) throw new Error('Invalid backup file record');
    const blob = row.before === null ? null : snapshot(root, folder + '/' + row.before).data;
    if (row.before !== null && (!blob || sha(blob) !== row.before)) {
      throw new Error(`Missing or corrupt backup blob for ${row.path}`);
    }
    return reverse(row, blob);
  });
  execute(root, rows, false);
}

// The temporary file lives alongside the destination so rename never crosses
// a volume boundary. Recheck the preimage immediately before replacement.
function replace(root, row, created) {
  if (row.after === null) {
    checkBefore(root, row);
    if (!safeUnlinkSync(row.path, root)) throw new Error(`File disappeared: ${row.path}`);
    return;
  }
  const target = safe(root, row.path);
  const parent = path.dirname(target);
  if (!fs.existsSync(parent)) {
    for (let dir = parent; dir !== root && !fs.existsSync(dir); dir = path.dirname(dir)) {
      created.add(dir);
    }
    fs.mkdirSync(safe(root, parent), { recursive: true });
  }
  const temp = path.join(parent, '.assemble-' + nonce() + '.tmp');
  const fd = fs.openSync(safe(root, temp), 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, row.content);
      if (process.platform !== 'win32' || !(row.afterMode & 0o200)) fs.fchmodSync(fd, row.afterMode);
    } finally {
      fs.closeSync(fd);
    }
    checkBefore(root, row);
    fs.renameSync(safe(root, temp), safe(root, target));
  } catch (error) {
    safeUnlinkSync(temp, root);
    throw error;
  }
}

function prune(root, dirs) {
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    // An empty folder left behind by a concurrent write or permissions
    // change must not turn a completed file transaction into a failure.
    try { safeRemoveEmptyDirSync(dir, root); } catch { /* best effort */ }
  }
}

function execute(root, rows, save) {
  root = path.resolve(root);
  validateNames(rows.map(row => row.path));
  const originals = new Map();
  for (const row of rows) {
    if (!validImage(row.before, row.beforeMode) || !validImage(row.after, row.afterMode) ||
        row.kind !== kind(row.before, row.after) ||
        (row.after === null ? row.content !== null : !Buffer.isBuffer(row.content) || sha(row.content) !== row.after)) {
      throw new Error(`Invalid transaction record: ${row.path}`);
    }
    originals.set(row.path, checkBefore(root, row));
  }
  const changes = rows.filter(row => row.kind !== 'unchanged');
  const backup = save && changes.some(row => row.before !== null)
    ? saveBackup(root, changes, originals) : null;
  const done = [];
  const created = new Set();
  const removed = new Set();
  try {
    for (const row of changes) {
      replace(root, row, created);
      done.push(row);
      if (row.after === null) {
        for (let dir = path.posix.dirname(row.path); dir !== '.'; dir = path.posix.dirname(dir)) {
          removed.add(dir);
        }
      }
    }
  } catch (error) {
    const failures = [];
    for (const row of done.reverse()) {
      try { replace(root, reverse(row, originals.get(row.path)), created); }
      catch (undoError) { failures.push(undoError.message); }
    }
    prune(root, created);
    if (failures.length) {
      throw new Error(`${error.message}. Rollback incomplete: ${failures.join(', ')}${backup ? ' (backup ' + backup.id + ')' : ''}`);
    }
    if (backup) backup.discard();
    throw error;
  }
  prune(root, removed);
  return backup ? backup.id : null;
}

function applyChanges(root, rows) {
  return execute(root, rows, true);
}

module.exports = { planChanges, applyChanges, listBackups, restoreBackup };
