// Render once, then use the exact same bytes for previews and installation.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('crypto');
const { assertSafePath, assertSafePaths } = require('./paths');
const { planChanges, applyChanges } = require('./transaction');
const { registerWindsurfMCP } = require('./mcp-generator');
const { version } = require('../../package.json');

const manifestName = '.assemble-manifest.json';
const configName = '.assemble.yaml';
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');

function readInstallation(root) {
  const file = assertSafePath(configName, root, 'Project configuration');
  if (fs.existsSync(file)) return { content: fs.readFileSync(file, 'utf8'), migrate: false };
  const old = assertSafePath('.cohesium.yaml', root, 'Legacy configuration');
  if (!fs.existsSync(old)) throw new Error('No installation found (.assemble.yaml missing).');
  const content = fs.readFileSync(old, 'utf8')
    .replace(/cohesium-output/g, 'assemble-output')
    .replace(/Cohesium AI/g, 'Assemble')
    .replace(/cohesium\.yaml/g, 'assemble.yaml');
  return { content, migrate: true };
}

function readManifest(root) {
  const file = assertSafePath(manifestName, root, 'Manifest');
  if (!fs.existsSync(file)) return null;
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(manifest?.files) || !Array.isArray(manifest.directories ?? []) ||
      !Array.isArray(manifest.platforms ?? [])) {
    throw new Error('Invalid manifest. Check .assemble-manifest.json before updating.');
  }
  assertSafePaths([...manifest.files, ...(manifest.directories ?? [])], root, 'Manifest entry');
  return manifest;
}

function collect(root, dir, outputs) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(root, file, outputs);
    else if (entry.isFile()) outputs.set(relative(root, file), fs.readFileSync(file));
    else throw new Error(`Unexpected staged output: ${entry.name}`);
  }
}

function report(rows) {
  const groups = { added: 'Added', modified: 'Modified', removed: 'Removed', unchanged: 'Unchanged' };
  for (const [kind, label] of Object.entries(groups)) {
    const items = rows.filter(row => row.kind === kind);
    console.log(`${label} (${items.length})`);
    if (kind !== 'unchanged') {
      for (const row of items) console.log(`  ${row.path}`);
    }
  }
  if (rows.every(row => row.kind === 'unchanged')) console.log('No changes detected.');
}

function prepareUpdate({ root, config, context, adapters, paths, renderShared, migrate, update, configText, cleanupPaths }) {
  const previous = readManifest(root);
  const owners = new Map();
  for (const [platform, planned] of paths) {
    for (const file of planned) {
      const name = relative(root, file);
      if (owners.has(name) && owners.get(name) !== platform) {
        console.warn(`Shared output ${name}: ${owners.get(name)} and ${platform}. Last selected adapter wins (${platform}).`);
      }
      owners.set(name, platform);
    }
  }
  const outputs = new Map();
  const deliverables = relative(root, path.resolve(root, config.output_dir));
  const shared = name => path.posix.join(deliverables, name);
  if (owners.has(shared('AGENTS.md'))) {
    throw new Error('Choose a separate output_dir to avoid overwriting the platform AGENTS.md.');
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-render-'));
  try {
    const stagedContext = { ...context, config: { ...config, _registerWindsurfMcp: false } };
    for (const platform of config.platforms) {
      const adapter = adapters[platform];
      adapter.generate(stage, stagedContext);
      const result = adapter.validate(stage);
      if (!result.valid) throw new Error(`${platform}: ${result.errors.join(', ')}`);
    }
    // Keep an absolute output_dir pointed at the real destination in rendered
    // instructions, but never let it redirect writes out of the scratch area.
    const dir = path.join(stage, deliverables);
    renderShared(stage, dir, stagedContext.config);
    collect(stage, stage, outputs);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const templates = new Set(['_memory.md', '_metrics.md', '_audit.md'].map(shared));
  const sharedFiles = new Set([shared('AGENTS.md'), shared('.gitkeep'), ...templates]);
  const mcpFiles = ['.assemble/mcp-server.js', '.assemble/mcp.json', '.assemble/package.json'];
  if (config.mcp) mcpFiles.forEach(file => sharedFiles.add(file));
  for (const file of outputs.keys()) {
    if (!owners.has(file) && !sharedFiles.has(file)) throw new Error(`Undeclared generated file: ${file}`);
    if (templates.has(file) && fs.existsSync(assertSafePath(file, root))) outputs.delete(file);
  }

  // Only release paths owned by an adapter. An old manifest is not a
  // general-purpose deletion list. Never sweep folders or user templates.
  const removals = new Set();
  if (migrate) removals.add('.cohesium.yaml');
  if (update && previous) {
    const stale = previous.files.filter(file => !outputs.has(file));
    if (stale.length) {
      const eligible = cleanupPaths(previous.platforms || []);
      for (const name of stale) {
        if (eligible.has(name) || mcpFiles.includes(name)) removals.add(name);
        else console.warn(`Keeping unrecognized file: ${name}`);
      }
    }
  }
  // Only migrate old Windsurf files that match a generated workflow.
  for (const name of outputs.keys()) {
    if (!/^\.windsurf\/workflows\/[^/]+\.md$/.test(name)) continue;
    for (const ext of ['.yaml', '.yml']) {
      const legacy = name.slice(0, -3) + ext;
      if (fs.existsSync(assertSafePath(legacy, root))) removals.add(legacy);
    }
  }
  const files = [...outputs.keys()].filter(file => owners.has(file) || mcpFiles.includes(file)).sort();
  const directories = new Set();
  for (const file of files) {
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) directories.add(dir);
  }
  const hashes = Object.fromEntries(files.map(file => [file, createHash('sha256').update(outputs.get(file)).digest('hex')]));
  const manifest = {
    generated_at: previous?.generated_at || new Date().toISOString(),
    generator_version: version, platforms: config.platforms, files,
    directories: [...directories].sort(), hashes,
  };
  const previousConfig = path.join(root, configName);
  const oldText = fs.existsSync(previousConfig) ? fs.readFileSync(previousConfig, 'utf8') : '';
  const stripDate = text => text.replace(/^updated_at: .*$/m, '');
  const configChanged = stripDate(configText) !== stripDate(oldText);
  if (configChanged || JSON.stringify(previous) !== JSON.stringify(manifest)) manifest.generated_at = new Date().toISOString();
  outputs.set(configName, Buffer.from(configChanged ? configText : oldText));
  outputs.set(manifestName, Buffer.from(JSON.stringify(manifest, null, 2)));
  const rows = planChanges(root, outputs, removals);
  return {
    rows,
    preview() { report(rows); },
    apply() {
      const id = applyChanges(root, rows);
      if (id) console.log(`Backup: ${id}\nRestore with: npx cohesiumai-assemble@beta restore ${id}`);
      if (config._registerWindsurfMcp && config.mcp && config.platforms.includes('windsurf')) {
        try { registerWindsurfMCP(root, context.agents); }
        catch (error) { console.warn(`Windsurf global MCP registration skipped: ${error.message}`); }
      }
    },
  };
}

module.exports = { prepareUpdate, readInstallation };
