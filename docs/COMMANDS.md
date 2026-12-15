# Command Reference — 11 Commands

> **11 primary commands** that expose the full power of 34 agents, 15 workflows, and 32 skills (28 reusable + 4 system). Jarvis smart routing handles complexity assessment and agent selection.

---

In Codex, invoke the generated project skills with `$go`, `$help` or `$review`. The slash commands in this guide use Claude Code syntax. See [platform-specific instructions](PLATFORMS.md).

## Quick Summary

| Category | Count | Description |
|----------|-------|-------------|
| System Commands | 5 | `/go`, `/party`, `/dismiss`, `/help`, `/doctor` |
| Workflow Shortcuts | 6 | `/review`, `/bugfix`, `/feature`, `/sprint`, `/release`, `/mvp` |
| Hidden Shortcuts | 10 | Work if typed, not in autocomplete |
| Agent Access | 34 | Via `@marvel-name` mentions |
| **Total visible** | **11** | |

---

## Primary Commands (11)

### System Commands

| # | Command | Action |
|---|---------|--------|
| 1 | `/go <request>` | Jarvis routes — assesses complexity (trivial/moderate/complex), selects agents, applies methodology |
| 2 | `/party <request>` | Persistent multi-agent collaborative session |
| 3 | `/dismiss` | End the current agent or party session |
| 4 | `/help` | Show catalog (agents, workflows, examples) |
| 5 | `/doctor [fix]` | Health check and auto-repair — diagnose and fix installation issues |

### Workflow Shortcuts

| # | Command | Workflow | Agent Chain |
|---|---------|----------|-------------|
| 6 | `/review` | Code Review Pipeline | Fullstack → QA → Security → Red Team → Contrarian |
| 7 | `/bugfix` | Bug Fix | QA → Fullstack → QA |
| 8 | `/feature` | Feature Development | PM → Analyst → Architect → Dev → QA |
| 9 | `/sprint` | Sprint Cycle | Scrum → PM → Fullstack → QA → DevOps |
| 10 | `/release` | Release Cycle | Scrum → QA → Security → Legal → DevOps → Marketing → PR → CS |
| 11 | `/mvp` | MVP Launch | PM → Architect → UX → Brand → DB → Backend → Frontend → QA → DevOps |

---

## Hidden Shortcuts (10)

These commands work if typed directly but don't appear in autocomplete. They are also accessible via `/go`.

| Command | Workflow | Description |
|---------|----------|-------------|
| `/refactor` | Tech Debt Reduction | Architect → Fullstack → QA → DevOps |
| `/hotfix` | Hotfix Release | QA → Security → Fullstack → QA → DevOps |
| `/upgrade` | Dependency Upgrade | Architect → Security → Fullstack → QA → DevOps |
| `/campaign` | Marketing Campaign | Marketing → Finance → Brand → Copy → Ads + Social + PR → Growth |
| `/seo` | SEO Content Pipeline | SEO → Content-SEO → Copywriter → GEO |
| `/experiment` | Experimentation | PM → Data → Fullstack → QA → Growth |
| `/onboard` | Project Onboarding | PM → Analyst → Architect → Scrum |
| `/docs` | Documentation Sprint | Analyst → Architect → Fullstack → Copywriter → DevOps |
| `/security` | Security Audit | Security → Red Team → Backend → DevOps → Legal |
| `/board` | Board Execution | Kanban board lifecycle — inspect status, resume execution, or re-prioritize tickets in `_board.yaml` |

---

## Agent Access (34)

All agents are accessible via `@marvel-name` mentions. Use `@tony-stark`, `@professor-x`, etc. directly in your prompt.

See [docs/AGENTS.md](AGENTS.md) for the complete catalog.

---

## /go Behavior

When you type `/go <request>`, Jarvis:

1. **Assesses complexity:**
   - **TRIVIAL** — Simple question → single agent, direct answer
   - **MODERATE** — Clear task → 2-3 agents, sequential execution
   - **COMPLEX** — Multi-domain → Spec-Driven Methodology

2. **For COMPLEX tasks, applies 6 phases:**
   - **BRAINSTORM** (Jarvis + relevant agents) → produces `brainstorm.md` (multi-agent analysis)
   - **SPECIFY** (Professor X) → produces `spec.md` → user validates
   - **PLAN** (Tony Stark) → produces `plan.md` → user validates
   - **TASKS** (Captain America) → produces `tasks.md` → user validates
   - **IMPLEMENT** (Board Execution for COMPLEX workflows) → `_board.yaml` tickets run through implement → review → test → done
   - **CLOSE** (Jarvis) → produces `_quality.md` (automatic)

3. **Selects and chains agents** from the 34-agent roster based on domain matching.

4. **If YOLO mode is enabled** (`yolo: true` in `.assemble.yaml`):
   - Executes all steps autonomously without pausing for validation
   - Chains agents end-to-end — you get the finished result
   - Only stops for: destructive prod actions, missing human info, external side effects
   - Full traceability preserved (`_manifest.yaml`, `_summary.md`, `_quality.md`)

5. **If governance is enabled** (`governance: "standard"` in `.assemble.yaml`):
   - Applies change risk assessment (LOW/MEDIUM/HIGH) per workflow
   - Enforces decision gates before phase transitions
   - Produces quality checkpoints for workflows with 4+ steps

---

## YOLO Escalation (runtime-only)

Two escalation levels beyond standard YOLO, activated **only by human command** — never by agents, never by config.

| Command | Level | Confirmation phrase | Stops for |
|---------|-------|--------------------|-----------|
| `/yolo-hardcore` | Hardcore | "I understand the risks, activate hardcore mode" | Production only |
| `/yolo-full` | Full | "I accept all risks including production data loss, activate full autonomy mode" | Nothing |

**Agents MUST refuse** to activate these modes. If asked, they explain the manual procedure.

See the [README](../README.md) for full details and the risk matrix.

---

## Party Mode

`/party <request>` opens a persistent multi-agent session:

- Jarvis auto-selects 3-8 relevant agents + Deadpool (always)
- Agents stay active across all subsequent messages
- Say **"add [agent]"** to add an agent mid-session
- Say **"who's here?"** to see the current roster
- `/dismiss <agent>` removes one agent; `/dismiss` ends the session

---

---

## CLI Subcommands

In addition to the in-session commands above, Assemble provides CLI utilities:

| Command | Description |
|---------|-------------|
| `npx cohesiumai-assemble@beta doctor` | Health check: verifies config, generated files, Node.js version (15 checks) |
| `npx cohesiumai-assemble@beta doctor --fix` | Health check + auto-repair of fixable issues |
| `npx cohesiumai-assemble@beta diff` | Dry run: shows what files would be created/modified without generating |
| `npx cohesiumai-assemble@beta ls` | List active agents, workflows, skills, and configuration |
| `npx cohesiumai-assemble@beta import <path>` | Import a skill file into `.assemble/skills/` for next generation |

### Doctor

```bash
npx cohesiumai-assemble@beta doctor              # diagnostic only
npx cohesiumai-assemble@beta doctor --fix        # diagnostic + auto-repair
node bin/doctor.js --project /path      # target a specific project
```

Runs 15 health checks across the entire installation:

| # | Check | Fixable |
|---|-------|---------|
| 1 | Node.js >= 18 | No |
| 2 | `.assemble.yaml` exists | No |
| 3 | `.assemble.yaml` parseable (version + platforms) | No |
| 4 | Output directory exists | Yes |
| 5 | Generated platform files for each configured platform | Yes (triggers regeneration) |
| 6 | Source agent files (AGENT-*.md) | No |
| 7 | Source skill files | No |
| 8 | Rules files (routing.md, orchestrator.md, teams.md) | No |
| 9 | Governance files (if governance != "none") | Yes |
| 10 | `_memory.md` (if memory: true) | Yes |
| 11 | `_metrics.md` (if metrics: true) | Yes |
| 12 | `.assemble/agents/` directory | Yes |
| 13 | `.assemble/skills/` directory | Yes |
| 14 | No orphaned platform files | No |
| 15 | Config version matches package.json | No |

**Also available as an in-session skill**: `/doctor` or `/doctor fix` inside any supported IDE/CLI.

### Update and restore

> For beta.7, use the [direct GitHub command](../README.md#install-beta7-from-github) in place of `npx cohesiumai-assemble@beta` until [npm publication is confirmed](../STATUS.md).

Run from the target project or add `--project <dir>` to each command.

```bash
npx cohesiumai-assemble@beta diff          # alias --diff
npx cohesiumai-assemble@beta --update
npx cohesiumai-assemble@beta restore --list
npx cohesiumai-assemble@beta restore <id>
```

1. Preview the actual additions, replacements, removals and unchanged count. Rendering uses temporary storage. The project and the Windsurf profile stay untouched. Project JavaScript plugins require explicit `--allow-plugins` and run as trusted code. Use identical flags for preview and update.
2. Review the plan before confirming. Cancelling leaves legacy configuration and pending choices untouched. With no terminal the update runs automatically, keeping defaults for missing options. If platforms share a file, the last selected adapter wins and Assemble prints a warning.
3. Before replacing or removing files, Assemble saves the originals in `.assemble/backups/<id>/`, including changed configuration and manifests. A backup failure stops the update. A new installation that only adds files needs no backup. Repeating an unchanged update creates no backup.
4. To undo, copy the full ID printed during the update or listed by `restore --list` (oldest first). Restoration verifies SHA-256 hashes, reinstates previous versions and removes files added by the update. If a target has since changed, restoration stops before writing anything. Save your newer edits elsewhere and reconcile the reported files before retrying.

Backups contain private project data in clear text. On Windows they inherit the directory permissions. They stay local, have a Git ignore rule and are excluded from the Assemble package. Keep them out of shared archives. Each inventory maps paths to content stored under their previous SHA-256 hash. Retain backups until you no longer need to revert. Only restore trusted backups you created yourself.

The transaction covers generated project files. Explicit Windsurf profile registration runs separately after success. An intercepted write failure triggers rollback. A power loss can interrupt a multi-file update, so keep ordinary project backups too. If automatic recovery cannot finish, preserve the inventory and the original files in the backup directory.

### Ls

```bash
npx cohesiumai-assemble@beta ls
```

Lists the current active configuration: profile, platforms, agents, workflows, governance, and any custom agents/skills.

### Import

```bash
npx cohesiumai-assemble@beta import ./my-custom-skill.md
```

Copies a skill file into `.assemble/skills/`. The skill must have YAML frontmatter with at least a `name` field. Run `--update` after importing.

---

## Source File

Commands are defined in `src/commands/commands.yaml` with structure: `primary_commands` (11), `hidden_shortcuts` (10), `internal_skills`, and `agents` (34 via @mention).
