#!/usr/bin/env node

/**
 * Assemble — Main Generator
 * Transforms source agents/skills/workflows into native files per platform
 *
 * Usage:
 *   node generate.js --config .assemble.yaml --project /path/to/project
 *   node generate.js --platforms cursor,claude-code --lang-team english --lang-output english
 */

const fs = require('fs');
const path = require('path');
const { loadAgents, loadSkills, loadWorkflows, loadCommands, loadOrchestrator, parseFlatYaml, normalizeLineEndings } = require('./lib/parser');
const { prepareAgent } = require('./lib/template-engine');

const PKG_VERSION = require('../package.json').version;
const { validateOutput } = require('./lib/validator');
const { resolveProfile } = require('./lib/profiles');
const { generateMCPServer } = require('./lib/mcp-generator');
const { generateUniversalAgentsMd } = require('./lib/agents-md-generator');
const { loadConfig, parseConfig } = require('./lib/config-loader');
const { validateAll } = require('./lib/schema-validator');
const { assertSafePath, assertSafePaths } = require('./lib/paths');
const { readInstallation, prepareUpdate } = require('./lib/update-plan');

// ─── Path resolution ────────────────────────────────────────────────────────

const SRC_DIR = path.resolve(__dirname, '..', 'src');
const AGENTS_DIR = path.join(SRC_DIR, 'agents');
const SKILLS_DIR = path.join(SRC_DIR, 'skills');
const WORKFLOWS_DIR = path.join(SRC_DIR, 'workflows');
const COMMANDS_FILE = path.join(SRC_DIR, 'commands', 'commands.yaml');
const ORCHESTRATOR_DIR = path.join(SRC_DIR, 'orchestrator');
const ADAPTERS_DIR = path.join(__dirname, 'adapters');

// ─── Adapter loading ────────────────────────────────────────────────────────

function loadAdapters(projectDir, allowPlugins = false) {
  const adapters = Object.create(null);

  // Built-in adapters (from generator/adapters/{ide,cli}/)
  for (const subdir of ['ide', 'cli']) {
    const dir = path.resolve(ADAPTERS_DIR, subdir);
    if (!fs.existsSync(dir)) continue;

    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
      const resolvedPath = path.resolve(dir, file);
      // Ensure the file is inside the expected directory
      if (!resolvedPath.startsWith(dir + path.sep) && resolvedPath !== dir) continue;
      try {
        const adapter = require(resolvedPath);
        adapters[adapter.name] = adapter;
      } catch (err) {
        console.warn(`⚠️  Could not load adapter ${file}: ${err.message}`);
      }
    }
  }

  // Plugin adapters from .assemble/adapters/ (user-provided, override built-in if same name)
  //
  // SECURITY: loading a plugin adapter runs `require()` on JavaScript that lives in the
  // TARGET project directory — i.e. arbitrary code execution with the user's privileges.
  // A hostile repo could ship a legitimately named `.assemble/adapters/cursor.js` and get
  // it executed by the documented `npx cohesiumai-assemble@beta --update` command. Because of
  // that, plugin adapters are DISABLED by default and can be loaded only when
  // the user passes --allow-plugins for the current command invocation.
  if (projectDir) {
    const pluginDir = path.resolve(projectDir, '.assemble', 'adapters');
    if (fs.existsSync(pluginDir) && !allowPlugins) {
      const count = fs.readdirSync(pluginDir).filter(f => f.endsWith('.js')).length;
      if (count > 0) {
        console.warn(`⚠️  Ignoring ${count} plugin adapter(s) in .assemble/adapters/ (arbitrary code execution risk).`);
        console.warn('   Re-run with --allow-plugins only if you trust this repository.');
      }
    }
    if (fs.existsSync(pluginDir) && allowPlugins) {
      for (const file of fs.readdirSync(pluginDir).filter(f => f.endsWith('.js'))) {
        // Path traversal guard: reject filenames containing path separators or ..
        if (file.includes('/') || file.includes('\\') || file.includes('..')) {
          console.warn(`⚠️  Plugin adapter ${file}: rejected (path traversal attempt)`);
          continue;
        }
        const resolvedPath = path.resolve(pluginDir, file);
        // Ensure the resolved path is actually inside the plugin directory
        if (!resolvedPath.startsWith(pluginDir + path.sep) && resolvedPath !== pluginDir) {
          console.warn(`⚠️  Plugin adapter ${file}: rejected (resolves outside plugin dir)`);
          continue;
        }
        try {
          const adapter = require(resolvedPath);
          if (adapter.name && typeof adapter.generate === 'function' && typeof adapter.getOutputPaths === 'function') {
            adapters[adapter.name] = adapter;
          } else {
            console.warn(`⚠️  Plugin adapter ${file}: missing name, generate(), or getOutputPaths() — skipped`);
          }
        } catch (err) {
          console.warn(`⚠️  Plugin adapter ${file}: ${err.message}`);
        }
      }
    }
  }

  return adapters;
}

// ─── CLI argument parsing ───────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const parsed = {};

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--config':
      case '-c':
        parsed.configPath = args[++i];
        break;
      case '--project':
      case '-p':
        parsed.projectDir = args[++i];
        break;
      case '--platforms':
        parsed.platforms = args[++i].split(',');
        break;
      case '--lang-team':
        parsed.langue_equipe = args[++i];
        break;
      case '--lang-output':
        parsed.langue_output = args[++i];
        break;
      case '--output-dir':
      case '-o':
        parsed.output_dir = args[++i];
        break;
      case '--diff':
        parsed.preview = true;
        parsed.update = true;
        break;
      case '--update':
      case '-u':
        parsed.update = true;
        break;
      case '--validate':
        parsed.validateOnly = true;
        break;
      case '--allow-plugins':
        parsed.allowPlugins = true;
        break;
      case '--register-windsurf-mcp':
        parsed.registerWindsurfMcp = true;
        break;
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
      default:
        if (!args[i].startsWith('-')) {
          parsed.projectDir = parsed.projectDir || args[i];
        }
    }
  }

  return parsed;
}

function printHelp() {
  console.log(`
Assemble — Configuration Generator

Usage:
  node generate.js [options]

Options:
  --config, -c <path>     Path to the .assemble.yaml file
  --project, -p <path>    Target project directory (default: .)
  --platforms <list>       Target platforms, comma-separated
  --lang-team <lang>       Team language (default: english)
  --lang-output <lang>     Deliverable language (default: english)
  --output-dir, -o <path>  Deliverable output directory
  --update, -u             Update an existing installation (reads .assemble.yaml)
  --diff                   Preview an update without changing the project
  --validate               Validate generated files without regenerating
  --allow-plugins          Load trusted local JavaScript adapters for this run only
  --register-windsurf-mcp  Register the local MCP server in the Windsurf user profile
  --help, -h               Show this help

Supported platforms (21):
  IDE: cursor, windsurf, cline, roocode, copilot, kiro, trae, antigravity,
       codebuddy, crush, iflow, kilocoder, opencode, qwencoder, rovodev,
       claude-code-desktop
  CLI: claude-code, codex, gemini-cli, auggie, pi

Examples:
  node generate.js --platforms cursor,claude-code --lang-team english
  node generate.js --config .assemble.yaml --project /my/project
  node generate.js --update --project /my/project
  node generate.js --validate --project /my/project
`);
}

// ─── Main generation ────────────────────────────────────────────────────────

function planGeneration(args) {

  const projectDir = path.resolve(args.projectDir || '.');
  const configPath = args.configPath || path.join(projectDir, '.assemble.yaml');
  const canonicalConfigPath = path.join(projectDir, '.assemble.yaml');
  const manifestPath = path.join(projectDir, '.assemble-manifest.json');

  // Validate the two persistent generator outputs before any migration or
  // cleanup can mutate the target project.
  try {
    assertSafePaths([canonicalConfigPath, manifestPath], projectDir, 'Core generator output');
  } catch (error) {
    console.error(`❌ Unsafe generator output path: ${error.message}`);
    process.exit(1);
  }

  // Read legacy configuration and pending wizard choices without migrating
  // or persisting anything before confirmation.
  let installation = args.installation;
  if (args.update && !installation && !args.configPath) installation = readInstallation(projectDir);
  if (args.update && args.configPath && !fs.existsSync(configPath)) throw new Error('Missing configuration');
  let config = installation ? parseConfig(installation.content) : loadConfig(configPath);

  // Resolve profile (profile values are defaults, explicit config wins)
  config = resolveProfile(config);

  // Override with CLI arguments (except in pure update mode)
  if (args.platforms) config.platforms = args.platforms;
  if (args.langue_equipe) config.langue_equipe = args.langue_equipe;
  if (args.langue_output) config.langue_output = args.langue_output;
  if (args.output_dir) config.output_dir = args.output_dir;
  if (!config.governance) config.governance = 'none';

  // Normalize platforms to an array. Guards against malformed YAML where the value
  // isn't parsed as a list (e.g. an unclosed bracket "platforms: [claude-code"),
  // which previously crashed with a raw "config.platforms.join is not a function".
  if (typeof config.platforms === 'string') {
    config.platforms = config.platforms
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(config.platforms)) config.platforms = [];

  // Normalize booleans once (in case they came as strings from YAML or CLI)
  config.mcp = config.mcp === true || config.mcp === 'true';
  config.memory = config.memory === true || config.memory === 'true';
  config.metrics = config.metrics === true || config.metrics === 'true';
  config.yolo = config.yolo === true || config.yolo === 'true';
  config.search = config.search === true || config.search === 'true';
  // SECURITY: these permissions must never be granted by repository-controlled
  // configuration. Keep compatibility with old files by accepting the key but
  // ignoring it visibly; only per-invocation CLI flags can enable the effects.
  if (Object.prototype.hasOwnProperty.call(config, 'allow_plugins')) {
    console.warn('⚠️  Ignoring allow_plugins from .assemble.yaml; use --allow-plugins for this run only.');
    delete config.allow_plugins;
  }
  if (Object.prototype.hasOwnProperty.call(config, 'register_windsurf_mcp')) {
    console.warn('⚠️  Ignoring register_windsurf_mcp from .assemble.yaml; use --register-windsurf-mcp for this run only.');
    delete config.register_windsurf_mcp;
  }
  config._allowPlugins = args.allowPlugins === true;
  config._registerWindsurfMcp = args.registerWindsurfMcp === true;

  // SECURITY: output_dir comes from a (possibly untrusted) config file. Reject any
  // value that resolves outside the project directory, or through any link or
  // junction, before any generated output is mutated.
  try {
    assertSafePath(config.output_dir, projectDir, 'Output directory');
  } catch (error) {
    console.error(`❌ Invalid output_dir "${config.output_dir}": ${error.message}`);
    process.exit(1);
  }

  const outputPath = path.resolve(projectDir, config.output_dir);
  const crossPlatformOutputs = [
    canonicalConfigPath,
    manifestPath,
    outputPath,
    path.join(outputPath, '.gitkeep'),
    path.join(outputPath, 'AGENTS.md'),
  ];
  if (config.memory) crossPlatformOutputs.push(path.join(outputPath, '_memory.md'));
  if (config.metrics) crossPlatformOutputs.push(path.join(outputPath, '_metrics.md'));
  if (config.governance === 'strict') crossPlatformOutputs.push(path.join(outputPath, '_audit.md'));
  if (config.mcp) {
    crossPlatformOutputs.push(
      path.join(projectDir, '.assemble'),
      path.join(projectDir, '.assemble', 'mcp-server.js'),
      path.join(projectDir, '.assemble', 'mcp.json'),
      path.join(projectDir, '.assemble', 'package.json')
    );
  }
  try {
    assertSafePaths(crossPlatformOutputs, projectDir, 'Cross-platform output');
  } catch (error) {
    console.error(`❌ Unsafe cross-platform output path: ${error.message}`);
    process.exit(1);
  }

  console.log('🚀 Assemble — Configuration Generator');
  console.log(`📁 Project: ${projectDir}`);
  console.log(`🌍 Team language: ${config.langue_equipe}`);
  console.log(`📝 Output language: ${config.langue_output}`);
  console.log(`📂 Output dir: ${config.output_dir}`);
  console.log(`🎯 Platforms: ${config.platforms.join(', ') || 'none selected'}`);
  console.log('');

  // Validation-only mode
  if (args.validateOnly) {
    console.log('🔍 Validating generated files...');
    const validation = validateOutput(projectDir, config.platforms);
    if (validation.valid) {
      console.log('✅ All files are valid');
    } else {
      console.log('❌ Errors found:');
      for (const [platform, result] of Object.entries(validation.results)) {
        if (!result.valid) {
          console.log(`  ${platform}: ${result.errors.join(', ')}`);
        }
      }
    }
    process.exit(validation.valid ? 0 : 1);
  }

  // Check that platforms are selected
  if (!config.platforms || config.platforms.length === 0) {
    console.error('❌ No platform selected. Use --platforms or configure .assemble.yaml');
    process.exit(1);
  }

  // Load sources
  console.log('📖 Loading sources...');

  const allAgents = loadAgents(AGENTS_DIR);
  let agents = [...allAgents];
  // Filter agents if config specifies a subset (not "all")
  if (config.agents && config.agents !== 'all') {
    const selectedIds = Array.isArray(config.agents)
      ? config.agents
      : String(config.agents).split(/[\s,]+/).filter(Boolean);
    if (selectedIds.length > 0) {
      const availableIds = agents.map(a =>
        (a.fileName || '').replace(/^AGENT-/, '').replace(/\.md$/, '')
      );
      const unknown = selectedIds.filter(id => !availableIds.includes(id));
      if (unknown.length > 0) {
        console.error(`❌ Unknown agent id(s) in config: ${unknown.join(', ')}`);
        console.error(`   Check for typos (ids use hyphens, e.g. "tony-stark" not "tony_stark").`);
        process.exit(1);
      }
      agents = agents.filter(a => {
        const id = (a.fileName || '').replace(/^AGENT-/, '').replace(/\.md$/, '');
        return selectedIds.includes(id);
      });
    }
  }
  console.log(`  ✓ ${agents.length} agents loaded`);

  // Load custom agents from .assemble/agents/
  const customAgentsDir = path.join(projectDir, '.assemble', 'agents');
  if (fs.existsSync(customAgentsDir)) {
    const customAgents = loadAgents(customAgentsDir);
    for (const ca of customAgents) {
      const caId = (ca.fileName || '').replace(/^AGENT-/, '').replace(/\.md$/, '');
      const existingIdx = agents.findIndex(a => {
        const id = (a.fileName || '').replace(/^AGENT-/, '').replace(/\.md$/, '');
        return id === caId;
      });
      if (existingIdx >= 0) {
        agents[existingIdx] = ca; // Custom overrides built-in
      } else {
        agents.push(ca);
      }
    }
    if (customAgents.length > 0) {
      console.log(`  ✓ ${customAgents.length} custom agents loaded from .assemble/agents/`);
    }
  }

  const skills = loadSkills(SKILLS_DIR);
  console.log(`  ✓ ${skills.shared.length} shared skills, ${skills.specific.length} specific skills`);

  // Load custom skills from .assemble/skills/
  const customSkillsDir = path.join(projectDir, '.assemble', 'skills');
  if (fs.existsSync(customSkillsDir)) {
    const customSkillFiles = fs.readdirSync(customSkillsDir).filter(f => f.endsWith('.md'));
    for (const file of customSkillFiles) {
      const rawContent = normalizeLineEndings(
        fs.readFileSync(path.join(customSkillsDir, file), 'utf-8').replace(/^\uFEFF/, '')
      );
      const fmMatch = rawContent.match(/^---\n([\s\S]*?)\n---/);
      let meta = {};
      if (fmMatch) {
        meta = parseFlatYaml(fmMatch[1]);
      }
      skills.specific.push({ fileName: file, meta, content: rawContent, raw: rawContent, sections: {} });
    }
    if (customSkillFiles.length > 0) {
      console.log(`  ✓ ${customSkillFiles.length} custom skills loaded from .assemble/skills/`);
    }
  }

  const allWorkflows = loadWorkflows(WORKFLOWS_DIR);
  let workflows = [...allWorkflows];
  // Filter workflows if config specifies a subset (not "all")
  if (config.workflows && config.workflows !== 'all') {
    const selectedWfs = Array.isArray(config.workflows)
      ? config.workflows
      : String(config.workflows).split(/[\s,]+/).filter(Boolean);
    if (selectedWfs.length > 0) {
      workflows = workflows.filter(w => {
        const id = (w.fileName || '').replace(/\.(yaml|yml)$/, '');
        return selectedWfs.includes(id);
      });
    }
  }
  console.log(`  ✓ ${workflows.length} workflows loaded`);

  // Load custom workflows from .assemble/workflows/
  const customWorkflowsDir = path.join(projectDir, '.assemble', 'workflows');
  if (fs.existsSync(customWorkflowsDir)) {
    const customWfFiles = fs.readdirSync(customWorkflowsDir).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'));
    for (const file of customWfFiles) {
      const raw = fs.readFileSync(path.join(customWorkflowsDir, file), 'utf-8');
      const wfId = file.replace(/\.(yaml|yml)$/, '');
      const existingIdx = workflows.findIndex(w => {
        return (w.fileName || '').replace(/\.(yaml|yml)$/, '') === wfId;
      });
      const wf = { fileName: file, raw, meta: {} };
      if (existingIdx >= 0) {
        workflows[existingIdx] = wf;
      } else {
        workflows.push(wf);
      }
    }
    if (customWfFiles.length > 0) {
      console.log(`  ✓ ${customWfFiles.length} custom workflows loaded from .assemble/workflows/`);
    }
  }

  // Load project conventions from .assemble/conventions.md (optional)
  const conventionsPath = path.join(projectDir, '.assemble', 'conventions.md');
  if (fs.existsSync(conventionsPath)) {
    config._conventions = normalizeLineEndings(
      fs.readFileSync(conventionsPath, 'utf-8').replace(/^\uFEFF/, '')
    ).trim();
    console.log(`  ✓ Project conventions loaded from .assemble/conventions.md`);
  }

  const commands = loadCommands(COMMANDS_FILE);
  console.log(`  ✓ Command registry loaded`);

  const orchestrator = loadOrchestrator(ORCHESTRATOR_DIR);
  console.log(`  ✓ Orchestrator loaded`);

  // ─── Schema validation ──────────────────────────────────────────────────
  console.log('🔍 Validating sources...');
  const validation = validateAll({ agents, skills, workflows, config });
  if (validation.warnings.length > 0) {
    for (const w of validation.warnings) {
      console.log(`  ⚠️  ${w}`);
    }
  }
  if (!validation.valid) {
    console.error('❌ Schema validation failed:');
    for (const e of validation.errors) {
      console.error(`  - ${e}`);
    }
    process.exit(1);
  }
  console.log(`  ✓ All sources valid (${agents.length} agents, ${workflows.length} workflows, ${(skills.shared || []).length + (skills.specific || []).length} skills)`);
  console.log('');

  // Prepare agents (language + output injection)
  const preparedAgents = agents.map(a => prepareAgent(a, config));

  // Load adapters (built-in + command-line opt-in plugins from .assemble/adapters/)
  const adapters = loadAdapters(projectDir, config._allowPlugins);
  console.log(`  ✓ ${Object.keys(adapters).length} adapters available`);
  console.log('');

  // Validate requested platforms against available adapters.
  // Drop unknown platforms from the EFFECTIVE (and later, persisted) set so we
  // never write a poisoned .assemble.yaml that makes every subsequent --update
  // fail in a loop. If none are known, stop before writing anything at all.
  const unknownRequested = config.platforms.filter(p => !adapters[p]);
  const knownRequested = config.platforms.filter(p => adapters[p]);
  if (knownRequested.length === 0) {
    console.error(`❌ No known platform to generate. Requested: ${config.platforms.join(', ') || '(none)'}`);
    console.error(`   Run "node generate.js --help" to see the supported platforms.`);
    process.exit(1);
  }
  // Track unknown platforms as errors so a typo surfaces via a non-zero exit
  // code, but drop them from the effective/persisted set so the written config
  // stays valid and future --update runs are not wedged.
  let droppedPlatformErrors = 0;
  if (unknownRequested.length > 0) {
    for (const p of unknownRequested) console.warn(`⚠️  Unknown platform "${p}" — dropped (not written to .assemble.yaml)`);
    droppedPlatformErrors = unknownRequested.length;
    config.platforms = knownRequested;
  }

  // Ask every selected adapter for its complete mutation plan and validate all
  // plans before the first cleanup or generation write. getOutputPaths() is a
  // mandatory adapter contract because it is the security preflight boundary.
  const generationContext = {
    agents: preparedAgents,
    skills,
    workflows,
    commands,
    orchestrator: orchestrator ? prepareAgent(orchestrator, config) : null,
    config,
  };
  const adapterOutputPaths = new Map();
  try {
    for (const platformName of config.platforms) {
      const adapter = adapters[platformName];
      if (!adapter || typeof adapter.getOutputPaths !== 'function') {
        throw new Error(`Adapter "${platformName}" does not expose getOutputPaths()`);
      }
      const plannedPaths = adapter.getOutputPaths(projectDir, generationContext);
      if (!Array.isArray(plannedPaths) || plannedPaths.length === 0) {
        throw new Error(`Adapter "${platformName}" returned an empty or invalid output plan`);
      }
      assertSafePaths(plannedPaths, projectDir, `Adapter "${platformName}" output`);
      adapterOutputPaths.set(platformName, plannedPaths);
    }
  } catch (error) {
    console.error(`❌ Adapter output preflight failed: ${error.message}`);
    process.exit(1);
  }

  // Update or create .assemble.yaml
  const assembleConfigPath = canonicalConfigPath;
  const existingConfig = fs.existsSync(assembleConfigPath) ? loadConfig(assembleConfigPath) : config;
  const today = new Date().toISOString().split('T')[0];
  const assembleConfig = `# Assemble — Project configuration
# Update:     npx cohesiumai-assemble@beta --update
# Regenerate: node generate.js --config .assemble.yaml

version: "${PKG_VERSION}"
profile: "${config.profile || 'custom'}"
langue_equipe: "${config.langue_equipe}"
langue_output: "${config.langue_output}"
output_dir: "${config.output_dir}"
platforms: [${config.platforms.join(', ')}]
agents: ${Array.isArray(config.agents) ? config.agents.join(', ') : (config.agents || 'all')}
workflows: ${Array.isArray(config.workflows) ? config.workflows.join(', ') : (config.workflows || 'all')}
governance: "${config.governance || 'none'}"
yolo: ${config.yolo ? 'true' : 'false'}
mcp: ${config.mcp ? 'true' : 'false'}
memory: ${config.memory ? 'true' : 'false'}
metrics: ${config.metrics ? 'true' : 'false'}
search: ${config.search ? 'true' : 'false'}
installed_at: "${existingConfig.installed_at || today}"
updated_at: "${today}"
`;
  const plan = prepareUpdate({
    root: projectDir, config, context: generationContext, adapters, paths: adapterOutputPaths,
    migrate: installation?.migrate, update: args.update, configText: assembleConfig,
    renderShared: (stage, dir, stagedConfig) => renderShared(stage, dir, stagedConfig, preparedAgents, workflows),
    cleanupPaths(platforms) {
      const eligible = new Set();
      const full = { ...generationContext, agents: allAgents, workflows: allWorkflows,
        config: { ...config, governance: 'strict', search: true, memory: true, metrics: true } };
      for (const name of new Set([...platforms, ...config.platforms])) {
        if (!Object.hasOwn(adapters, name)) continue;
        for (const output of adapters[name].getOutputPaths(projectDir, full)) {
          eligible.add(path.relative(projectDir, output).split(path.sep).join('/'));
        }
      }
      return eligible;
    },
  });
  return { ...plan, platforms: config.platforms, errors: droppedPlatformErrors };
}

function renderShared(projectDir, outputPath, config, preparedAgents, workflows) {
  // ─── Create output directory for deliverables ──────────────────────────
  assertSafePaths([outputPath, path.join(outputPath, '.gitkeep')], projectDir, 'Deliverable output');
  fs.mkdirSync(outputPath, { recursive: true });
  assertSafePath(path.join(outputPath, '.gitkeep'), projectDir, 'Deliverable marker');
  fs.writeFileSync(
    path.join(outputPath, '.gitkeep'),
    '# This folder contains deliverables produced by Assemble by Cohesium AI agents\n'
  );

  // ─── MCP Server generation (opt-in) ──────────────────────────────────────
  if (config.mcp) {
    console.log('🔌 Generating MCP server...');
    generateMCPServer(projectDir, { agents: preparedAgents, workflows, config });
  }

  // ─── Cross-session memory template (opt-in) ────────────────────────────────
  if (config.memory) {
    const memoryContent = `# Assemble — Cross-Session Memory

## Project Summary
<!-- Cumulative project description. Max 10 lines. Rewritten by Jarvis at each pruning cycle
     to integrate context from pruned entries. This is the long-term memory of the project. -->

## Active Context
<!-- Current project state, recent decisions, open threads. Overwrite each session. -->

## Key Decisions
<!-- Important decisions with rationale. Format: [date] decision — rationale. Keep all. -->

## Recurring Issues
<!-- Patterns that keep appearing. Max 10 entries. Format:
     - [agent] issue description (occurrences: N, last: YYYY-MM-DD) -->

## Session Log
<!-- Append one entry per session. Max 20 entries. Oldest removed when exceeded.
     Format: [YYYY-MM-DD] Summary — key outcomes, blockers, next steps -->
`;
    const memoryPath = path.join(outputPath, '_memory.md');
    assertSafePath(memoryPath, projectDir, 'Cross-session memory');
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    if (!fs.existsSync(memoryPath)) {
      assertSafePath(memoryPath, projectDir, 'Cross-session memory');
      fs.writeFileSync(memoryPath, memoryContent, 'utf-8');
      console.log('🧠 Cross-session _memory.md created');
    }
  }

  // ─── Metrics template (opt-in) ─────────────────────────────────────────────
  if (config.metrics) {
    const metricsContent = `# Assemble — Workflow Metrics

## Purpose
Track workflow execution metrics for observability and continuous improvement.

## Metrics Format
| Workflow | Started | Completed | Duration | Steps | Agents | Status |
|----------|---------|-----------|----------|-------|--------|--------|
<!-- Jarvis appends a row after each workflow completion -->

## Agent Performance
| Agent | Invocations | Avg Output Quality | Common Issues |
|-------|-------------|-------------------|---------------|
<!-- Updated periodically based on workflow outcomes -->

## Trends
<!-- Weekly/monthly summaries appended by Jarvis -->
`;
    const metricsPath = path.join(outputPath, '_metrics.md');
    assertSafePath(metricsPath, projectDir, 'Workflow metrics');
    fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
    if (!fs.existsSync(metricsPath)) {
      assertSafePath(metricsPath, projectDir, 'Workflow metrics');
      fs.writeFileSync(metricsPath, metricsContent, 'utf-8');
      console.log('📊 Workflow _metrics.md created');
    }
  }

  // ─── Audit trail template (governance: strict) ──────────────────────────────
  if (config.governance === 'strict') {
    const auditContent = `# Assemble — Audit Trail

## Purpose
Log of all agent actions for governance compliance. Required by \`governance: strict\`.

## Format
| Timestamp | Agent | Action | Inputs | Outputs | Approved By |
|-----------|-------|--------|--------|---------|-------------|
<!-- Jarvis appends a row for every agent action -->

## Approval Log
| Timestamp | Phase | Decision | User |
|-----------|-------|----------|------|
<!-- Logged at each governance gate -->
`;
    const auditPath = path.join(outputPath, '_audit.md');
    if (!fs.existsSync(auditPath)) {
      assertSafePath(auditPath, projectDir, 'Audit trail');
      fs.writeFileSync(auditPath, auditContent, 'utf-8');
      console.log('📋 Audit trail _audit.md created (governance: strict)');
    }
  }

  // ─── AGENTS.md universal (for all platforms except those that generate their own) ─
  {
    const agentsMdContent = generateUniversalAgentsMd(preparedAgents, workflows, config);
    const agentsMdPath = path.join(outputPath, 'AGENTS.md');
    assertSafePath(agentsMdPath, projectDir, 'Universal AGENTS.md');
    fs.mkdirSync(path.dirname(agentsMdPath), { recursive: true });
    assertSafePath(agentsMdPath, projectDir, 'Universal AGENTS.md');
    fs.writeFileSync(agentsMdPath, agentsMdContent, 'utf-8');
  }
}

if (require.main === module) {
  try {
    const args = parseArgs();
    const plan = planGeneration(args);
    plan.preview();
    if (!args.preview) {
      plan.apply();
      console.log(`Generation complete: ${plan.platforms.length} platforms OK, ${plan.errors} errors`);
    }
    if (plan.errors) process.exitCode = 1;
  } catch (error) {
    console.error(`Generation failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { planGeneration };
