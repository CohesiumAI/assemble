#!/usr/bin/env node
'use strict';

// Exercise the published CLI with an unrelated cwd, a disposable home and no TTY.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../bin/cli.js');
const config = '.assemble.yaml';
const manifest = '.assemble-manifest.json';
const backups = '.assemble/backups';
const digest = data => createHash('sha256').update(data).digest('hex');
const settings = platforms => [
  'version: "1.1.2-beta.6"', 'profile: "startup"', 'langue_equipe: "english"',
  'langue_output: "english"', 'output_dir: "./assemble-output"',
  'platforms: [' + platforms + ']', 'installed_at: "2026-07-10"', '',
].join('\n');

// Include modification times and empty directories to detect rewrites during
// previews. Restores are compared byte for byte, excluding backup history.
function snapshot(root, restored = false) {
  const entries = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (restored && rel === backups) continue;
      if (entry.isSymbolicLink()) entries[rel] = fs.readlinkSync(file);
      else if (entry.isDirectory()) {
        if (!restored) entries[rel] = fs.statSync(file).mtimeMs;
        walk(file);
      } else {
        const hash = digest(fs.readFileSync(file));
        entries[rel] = restored ? hash : [hash, fs.statSync(file).mtimeMs];
      }
    }
  }
  walk(root);
  return entries;
}

function scenario(name, verify) {
  test(name, t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-update-'));
    const root = path.join(base, 'target project');
    const home = path.join(base, 'home');
    const file = (...parts) => path.join(root, ...parts);
    const write = (name, data) => {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      fs.writeFileSync(file(name), data);
    };
    const read = name => fs.readFileSync(file(name), 'utf8');
    function run(args, { fail = false, setup = '' } = {}) {
      const cmd = setup ? ['-e', setup + '\nrequire(process.argv[1]);', cli] : [cli];
      const result = spawnSync(process.execPath, [...cmd, ...args, '--project', root], {
        cwd: base, env: { ...process.env, HOME: home, USERPROFILE: home },
        input: '', encoding: 'utf8', timeout: 60000,
      });
      if (result.error) throw result.error;
      const output = result.stdout + result.stderr;
      assert.equal(result.signal, null, output);
      assert.equal(result.status === 0, !fail, args.join(' ') + '\n' + output);
      return output;
    }
    function ids() {
      if (!fs.existsSync(file(backups))) return [];
      return fs.readdirSync(file(backups)).filter(id =>
        fs.existsSync(file(backups, id, 'inventory.json')));
    }
    function update(args = ['--update']) {
      const prior = ids();
      const output = run(args);
      const added = ids().filter(id => !prior.includes(id));
      assert.equal(added.length, 1, output);
      return added[0];
    }
    try {
      fs.mkdirSync(home);
      fs.mkdirSync(root);
      verify({ t, root, home, file, write, read, run, update });
    } finally {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

scenario('diff, --diff and --update --diff preview real changes without migration or writes',
  ({ root, write, run }) => {
    write('.cohesium.yaml', settings('codex').replace('assemble-output', 'cohesium-output'));
    write('AGENTS.md', 'Local instructions\n');
    const before = snapshot(root);
    for (const args of [['diff'], ['--diff'], ['--update', '--diff']]) {
      const output = run(args);
      assert.match(output, /Added/i);
      assert.match(output, /Modified/i);
      assert.match(output, /AGENTS\.md/);
      assert.match(output, /tony-stark\.toml/);
      assert.doesNotMatch(output, /captain-america\.toml/); // excluded by startup
      assert.deepEqual(snapshot(root), before);
    }
  });

scenario('declining an interactive update preserves legacy files and missing options',
  ({ root, write, run }) => {
    write('.cohesium.yaml', settings('codex'));
    // Keep the actual CLI and its prompts. Only replace terminal input, so
    // this exercises the interactive path on Windows and Linux CI.
    const setup = `
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      const rl = require('node:readline');
      const create = rl.createInterface;
      rl.createInterface = (...args) => {
        const iface = create(...args);
        iface.question = (prompt, answer) => answer('n');
        return iface;
      };
    `;
    const before = snapshot(root);
    assert.match(run(['--update'], { setup }), /cancel/i);
    assert.deepEqual(snapshot(root), before);
  });

scenario('headless migration is reversible and repeating a clean update does nothing',
  ({ root, file, write, read, run, update }) => {
    write('.cohesium.yaml', settings('codex').replace('assemble-output', 'cohesium-output'));
    const before = snapshot(root, true);
    const id = update();
    assert.ok(!fs.existsSync(file('.cohesium.yaml')));
    assert.match(read(config), /assemble-output/);
    assert.match(read(config), /npx cohesiumai-assemble@beta --update/);
    assert.match(read('assemble-output/AGENTS.md'), /npx cohesiumai-assemble@beta --update/);
    assert.match(read(config), /^search: false$/m); // Headless updates keep the preview's opt-in defaults.
    assert.ok(fs.existsSync(file('.codex/agents/tony-stark.toml')));
    assert.ok(!fs.existsSync(file('.codex/agents/captain-america.toml')));
    const installed = snapshot(root);
    assert.match(run(['diff']), /No changes/i);
    run(['--update']);
    assert.deepEqual(snapshot(root), installed);
    assert.ok(run(['restore', '--list']).includes(id));
    assert.match(run(['restore', id]), /Restored/i);
    assert.deepEqual(snapshot(root, true), before);
  });

scenario('beta.6 changes, platform removal and additions can be undone as one operation',
  ({ root, write, read, file, run, update }) => {
    const custom = 'Personal instructions\r\nÉquipe locale\r\n';
    const removed = 'Custom Claude rules\n';
    // Hand-built legacy manifest has no fingerprints. The user deselected
    // Claude Code, edited both entry points and added an unmanaged file.
    write(config, settings('codex'));
    write(manifest, JSON.stringify({
      generated_at: '2026-07-10T12:34:00.000Z', generator_version: '1.1.2-beta.6',
      platforms: ['codex', 'claude-code'], files: ['CLAUDE.md', 'AGENTS.md', '.claude/rules/teams.md'],
      directories: ['.claude', '.claude/rules'],
    }));
    write('AGENTS.md', custom);
    write('CLAUDE.md', removed);
    write('.claude/rules/teams.md', 'Edited team description\n');
    write('.claude/rules/personal.md', 'Keep this rule');
    write('assemble-output/_memory.md', 'Project history');
    const before = snapshot(root, true);
    const preview = run(['--diff']);
    assert.match(preview, /Removed/i);
    assert.match(preview, /CLAUDE\.md/);
    const id = update();
    assert.equal(read('.claude/rules/personal.md'), 'Keep this rule');
    assert.equal(read('assemble-output/_memory.md'), 'Project history');
    assert.ok(!fs.existsSync(file('CLAUDE.md')));
    assert.ok(!fs.existsSync(file('.claude/rules/teams.md')));
    const generated = read('AGENTS.md');
    assert.match(generated, /\$go/);
    const inventory = read(path.join(backups, id, 'inventory.json'));
    for (const data of [custom, removed, generated]) assert.ok(inventory.includes(digest(data)));

    // A changed target, a newly recreated file, or a changed addition each
    // block the entire restore, including the config and manifest.
    for (const target of ['AGENTS.md', 'CLAUDE.md', '.agents/skills/go/SKILL.md']) {
      const original = fs.existsSync(file(target)) ? read(target) : null;
      write(target, 'New work');
      const edited = snapshot(root);
      run(['restore', id], { fail: true });
      assert.deepEqual(snapshot(root), edited);
      if (original === null) fs.unlinkSync(file(target));
      else write(target, original);
    }
    run(['restore', id]);
    assert.deepEqual(snapshot(root, true), before);
  });

scenario('a corrupt manifest cannot trigger fallback directory cleanup', ({ root, write, run }) => {
  write(config, settings('claude-code'));
  write('.claude/rules/manual.md', 'Important project knowledge');
  write(manifest, '{invalid');
  const before = snapshot(root);
  run(['--update'], { fail: true });
  assert.deepEqual(snapshot(root), before);
});

scenario('a Windsurf preview never registers MCP or cleans up unrelated workflows',
  ({ root, home, file, write, read, run, update }) => {
    fs.mkdirSync(path.join(home, '.codeium', 'windsurf'), { recursive: true });
    write(config, settings('windsurf') + 'mcp: true\nmemory: true\nmetrics: true\ngovernance: "strict"\n');
    write('.windsurf/workflows/go.yaml', 'Previous workflow');
    write('.windsurf/workflows/my-workflow.yml', 'Custom workflow');
    for (const name of ['_memory.md', '_metrics.md', '_audit.md']) {
      write('assemble-output/' + name, 'Accumulated history');
    }
    const before = snapshot(root);
    const profile = snapshot(home);
    const preview = run(['--diff', '--register-windsurf-mcp']);
    assert.match(preview, /mcp-server\.js/);
    assert.match(preview, /go\.yaml/);
    assert.doesNotMatch(preview, /my-workflow\.yml/);
    assert.deepEqual(snapshot(home), profile);
    assert.deepEqual(snapshot(root), before);

    const id = update();
    assert.deepEqual(snapshot(home), profile);
    assert.ok(!fs.existsSync(file('.windsurf/workflows/go.yaml')));
    assert.equal(read('.windsurf/workflows/my-workflow.yml'), 'Custom workflow');
    for (const name of ['_memory.md', '_metrics.md', '_audit.md']) {
      assert.equal(read('assemble-output/' + name), 'Accumulated history');
    }
    run(['restore', id]);
    assert.equal(read('.windsurf/workflows/go.yaml'), 'Previous workflow');
  });

scenario('backup failure aborts before updating the project', ({ root, write, run }) => {
  write(config, settings('codex'));
  write('AGENTS.md', 'Keep this customized file');
  write(backups, 'A regular file blocks backup creation');
  const before = snapshot(root);
  run(['--update'], { fail: true });
  assert.deepEqual(snapshot(root), before);
});

scenario('linked backup directories are rejected and writes stay inside the project',
  ({ t, root, home, write, file, run }) => {
    write(config, settings('codex'));
    write('AGENTS.md', 'Local customization');
    fs.mkdirSync(file('.assemble'));
    try {
      fs.symlinkSync(home, file(backups), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error.code === 'EPERM') return t.skip('Link creation unavailable');
      throw error;
    }
    const before = snapshot(root);
    run(['--update'], { fail: true });
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(fs.readdirSync(home), []);
  });

scenario('Codex and Pi warn when sharing AGENTS.md and honor platform order',
  ({ write, read, run }) => {
    for (const platforms of ['codex, pi', 'pi, codex']) {
      write(config, settings(platforms));
      const output = run(['--update']);
      assert.match(output, /colli|overlap|shared|multiple|conflict|overrid/i);
      assert.match(read('AGENTS.md'), platforms.endsWith('pi') ? /^# Assemble — Agents & Skills/ : /\$go/);
      const listed = JSON.parse(read(manifest)).files;
      assert.equal(listed.filter(name => name === 'AGENTS.md').length, 1);
    }
  });

scenario('doctor repairs legacy Codex entry points through the same recoverable update',
  ({ write, read, run, update }) => {
    write(config, settings('codex'));
    write('AGENTS.md', 'Legacy instructions');
    const id = update(['doctor', '--fix']);
    assert.match(read('AGENTS.md'), /\$go/);
    run(['restore', id]);
    assert.equal(read('AGENTS.md'), 'Legacy instructions');
  });
