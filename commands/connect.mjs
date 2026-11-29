// `xcore connect`: the coding agents on this machine (Claude Code, Codex) get xcore's bring-your-own-game skill and
// everything `xcore loot connect` gives them (@xgamesfun/solana's connect: its MCP tools and its xsolana-economy skill),
// and the person gets a few lines they may paste into their project's AGENTS.md or CLAUDE.md. By default for the
// project folder it runs in only (`--scope project`: the agents' skills folders in it, .claude/skills and
// .agents/skills); `--scope user` for every project of this user. The folders are the solana kit's (its AGENTS table),
// and the tools are registered through each agent's own commands. AGENTS.md and CLAUDE.md are never written.
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guard, parse, printJson, tooMany, UsageError } from '../lib/cli.mjs';
import { NO_SOLANA, solanaRoot } from '../lib/economy.mjs';
import { CMD } from '../lib/command.mjs';
import { ownWords } from './loot.mjs';
import { onPath } from '../lib/browser.mjs';
import { mcpConfig } from '../lib/mcp/server.mjs';

const require = createRequire(import.meta.url);
function solanaPkgVersion() {
  try {
    return require('@xgamesfun/solana/package.json').version;
  } catch {
    return null;
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
/** Where connect puts the skill and the tools: the project folder it runs in (the default), or every project. */
export const SCOPES = ['project', 'user'];
const SKILL = 'bring-your-own-game';
const SKILL_SOURCE = path.join(ROOT, 'skills', SKILL);

/** The solana kit's skill, which this one sends the agent to for an economy. */
const ECONOMY_SKILL = 'xsolana-economy';
/** Where this release's docs are read once the skill is copied out of the package (it has no docs/ beside it). */
export const DOCS_URL = `https://github.com/XGamesFun/xcore/blob/v${VERSION}/docs/`;
/** The skill's links into xcore's docs (../../docs/X.md), as links to this release's docs on GitHub. */
export const pinnedLinks = text => text.replace(/\]\((?:\.\.\/)+docs\//g, `](${DOCS_URL}`);

/** The skill copied to `dir`, its links to xcore's docs pinned to this release. */
async function copySkill(dir) {
  await cp(SKILL_SOURCE, dir, { recursive: true });
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const text = await readFile(file, 'utf8');
    const next = pinnedLinks(text);
    if (next !== text) await writeFile(file, next);
  }
}

const usage = `Usage: xcore connect [--scope project|user] [--mcp-json] [--remove] [--dry-run] [--json]

Set up AI coding agents (Claude Code, Codex, Cursor, Windsurf, VS Code, Cline, Antigravity) to build and host games on xgames.fun.

It copies xcore's bring-your-own-game skill into each agent's skills folder, registers the xcore MCP server
(xcore_* hosting & backend tools), and does everything ${CMD} loot connect does (adds the xsolana MCP tools and the
xsolana-economy skill). By default this is for the current project folder only: the skills go in its .claude/skills
and .agents/skills. It then prints a few lines you can paste into the project's AGENTS.md or CLAUDE.md; it never writes
those files. A skills folder with the same name that is not xcore's is left unchanged. Codex adds MCP servers only for
every project of the user: at --scope project it gets both skills, and its MCP tools wait for --scope user.

With --mcp-json, xcore also writes (or merges into) .mcp.json in the current folder with both the xcore and xsolana MCP
servers so Cursor, Windsurf, VS Code, Cline, Claude Code, and other MCP hosts pick them up automatically — even if
claude or codex CLIs are not installed.

After upgrading xcore, run it again: the skills and MCP configs are updated to the new release, and the lines it prints
name the new version (update them where you pasted them). --remove takes out what it added, at that scope.

Options:
  --scope project   the current folder only (the default)
  --scope user      every project of this user (~/.claude/skills, ~/.agents/skills, and the user's MCP settings)
  --mcp-json        write or update .mcp.json in the current folder (for Cursor, Windsurf, VS Code, Claude Code, etc.)
  --remove          remove xcore's skill, xcore MCP server, and what ${CMD} loot connect added (and remove them from .mcp.json with --mcp-json)
  --dry-run         show what it would copy and the commands it would run, without changing anything
  --json            print the result as JSON`;

/** The lines for a project's AGENTS.md or CLAUDE.md: where to start, for an agent that never loaded the skill. */
export const SNIPPET = [
  '## xgames.fun',
  `- To host a web game on xgames.fun, run \`npx -y @xgamesfun/xcore@${VERSION} adopt <folder>\`, then \`npx -y @xgamesfun/xcore@${VERSION} check <folder>\`, and follow what each prints (the bring-your-own-game skill has the steps).`,
  '- For anything on-chain (a token, a shop, prizes, staking), use the xsolana tools (xsolana_guide first) before writing any Anchor, Rust or Solidity.',
  '- The first publish of a folder, going live with an economy, a coin launch, a change to the live database, replacing or deleting a live secret, and writing over or deleting a live project file print first and need the person’s yes (`--yes <code>`).',
].join('\n');

/** What is in a skill folder: 'none', 'ours' (its SKILL.md is named bring-your-own-game), or 'other'. */
export async function skillFolder(dir) {
  try {
    await stat(dir);
  } catch {
    return 'none';
  }
  try {
    const text = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
    return new RegExp(`^name:\\s*["']?${SKILL}["']?\\s*$`, 'm').test(front) ? 'ours' : 'other';
  } catch {
    return 'other';
  }
}

/** @xgamesfun/solana's connect (its AGENTS table, runAgent and connect), from the installed package or GAMESFUN_SOLANA. */
async function solanaConnect(env = process.env) {
  const root = solanaRoot(env);
  if (!root) return null;
  try {
    return await import(pathToFileURL(path.join(root, 'js', 'connect', 'connect.mjs')).href);
  } catch {
    return null;
  }
}

/**
 * Connects each agent found: the skill copied (or, with dryRun, said), then the solana kit's connect as `xcore loot
 * connect` runs it. `run(bin, args)` → {code, out} runs an agent's command (the kit's runAgent by default).
 * → {ok, dryRun, agents: [{agent, name, found, skill?: {dir, action}}], solana: {code, lines}, snippet}
 */
/**
 * What a dry run runs in place of an agent's program: nothing. `--version` answers whether the program is on PATH; any
 * other command (`mcp get`, `mcp add`) answers as not done, so it is said as what would run.
 */
function dryRunner(present) {
  return async (bin, args) => ({ code: args[0] === '--version' && present(bin) ? 0 : 1, out: '' });
}

/** Command and args used to launch xcore's stdio MCP server (cmd /c shim on Windows). */
function xcoreMcpCommand(platform = process.platform) {
  const npx = ['-y', `@xgamesfun/xcore@${VERSION}`, 'mcp'];
  return platform === 'win32' ? { command: 'cmd', args: ['/c', 'npx', ...npx] } : { command: 'npx', args: npx };
}

/** Add or remove xcore and xsolana entries in `<cwd>/.mcp.json` without disturbing any other MCP servers. */
export async function syncMcpJson({ cwd = process.cwd(), dryRun = false, remove = false } = {}) {
  const file = path.join(cwd, '.mcp.json');
  let doc = {};
  if (existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw Object.assign(new Error(`${file} is not valid JSON; fix it before running ${CMD} connect --mcp-json.`), {
        code: 'not-json',
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error(`${file} must be a JSON object.`), { code: 'not-json' });
    }
    doc = parsed;
  }
  const existing =
    doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? { ...doc.mcpServers } : {};
  if (remove) {
    const had = 'xcore' in existing || 'xsolana' in existing;
    if (!had) return { file, action: 'none' };
    delete existing.xcore;
    delete existing.xsolana;
    if (dryRun) return { file, action: 'would-remove' };
    if (Object.keys(existing).length === 0 && Object.keys(doc).every(k => k === 'mcpServers')) {
      await rm(file, { force: true });
    } else {
      await writeFile(file, JSON.stringify({ ...doc, mcpServers: existing }, null, 2) + '\n');
    }
    return { file, action: 'removed' };
  }
  const desired = mcpConfig({ withSolana: true, version: VERSION, solanaVersion: solanaPkgVersion() }).mcpServers;
  const action = existsSync(file) ? (dryRun ? 'would-update' : 'updated') : dryRun ? 'would-write' : 'written';
  if (!dryRun) {
    await writeFile(file, JSON.stringify({ ...doc, mcpServers: { ...existing, ...desired } }, null, 2) + '\n');
  }
  return { file, action, servers: Object.keys(desired) };
}

export async function connectAgents({
  dryRun = false,
  remove = false,
  mcpJson = false,
  scope = 'project',
  run,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  present = bin => Boolean(onPath(bin, { env })),
} = {}) {
  const kit = await solanaConnect(env);
  if (!kit) throw Object.assign(new Error(NO_SOLANA), { code: 'no-solana' });
  // A dry run starts no agent's program (an agent's first run can write its own settings, ~/.claude.json): an agent
  // is found by its program on PATH, and every command is said, not run. A real run asks each program.
  if (dryRun) run = dryRunner(present);
  run ??= kit.runAgent;
  const agents = [];
  const xcoreCmd = xcoreMcpCommand(platform);
  const mcpLines = [];
  for (const [id, a] of Object.entries(kit.AGENTS)) {
    if ((await run(a.bin, ['--version'])).code !== 0) {
      agents.push({ agent: id, name: a.name, found: false });
      continue;
    }
    const dir = path.join(a.skills(scope, cwd), SKILL);
    const there = await skillFolder(dir);
    const action = remove
      ? there === 'ours'
        ? dryRun
          ? 'would-remove'
          : 'removed'
        : there === 'other'
          ? 'left'
          : 'none'
      : there === 'other'
        ? 'left'
        : dryRun
          ? there === 'ours'
            ? 'would-replace'
            : 'would-copy'
          : there === 'ours'
            ? 'replaced'
            : 'copied';
    if (!dryRun && remove && action === 'removed') await rm(dir, { recursive: true, force: true });
    if (!dryRun && !remove && action !== 'left') {
      await mkdir(path.dirname(dir), { recursive: true });
      if (there === 'ours') await rm(dir, { recursive: true, force: true });
      await copySkill(dir);
    }
    let xcoreMcp = { action: 'skipped' };
    if (a.scopes.includes(scope)) {
      const addArgs =
        id === 'claude'
          ? ['mcp', 'add', '--transport', 'stdio', '--scope', scope, 'xcore', '--', xcoreCmd.command, ...xcoreCmd.args]
          : ['mcp', 'add', 'xcore', '--', xcoreCmd.command, ...xcoreCmd.args];
      const rmArgs = id === 'claude' ? ['mcp', 'remove', '--scope', scope, 'xcore'] : ['mcp', 'remove', 'xcore'];
      const cmdArgs = remove ? rmArgs : addArgs;
      const line = [a.bin, ...cmdArgs].join(' ');
      if (dryRun) {
        xcoreMcp = { action: remove ? 'would-remove' : 'would-add', command: line };
        mcpLines.push(`${a.name}: would run: ${line}`);
      } else {
        if (!remove) await run(a.bin, rmArgs).catch(() => {});
        const res = await run(a.bin, cmdArgs);
        xcoreMcp = { action: res.code === 0 ? (remove ? 'removed' : 'added') : 'failed', command: line };
        mcpLines.push(
          res.code === 0
            ? `${a.name}: xcore MCP server ${remove ? 'removed' : 'added'} (${line}).`
            : `${a.name}: could not ${remove ? 'remove' : 'add'} xcore MCP server${res.out ? ` (${res.out})` : ''}.`,
        );
      }
    }
    agents.push({ agent: id, name: a.name, found: true, skill: { dir, action }, xcoreMcp });
  }
  const mcpFile = mcpJson ? await syncMcpJson({ cwd, dryRun, remove }) : null;
  const lines = [];
  const say = ownWords();
  const code = await kit.connect({ dryRun, remove, scope, run, cwd, log: (...m) => lines.push(say(m.join(' '))) });
  // An agent that adds MCP servers only for every project of the user (Codex) is left out by the kit's connect at a
  // scope it has not, skill and all: it still gets the xsolana-economy skill here (this skill sends it there), and its
  // tools are said to wait for --scope user
  for (const entry of agents) {
    const a = kit.AGENTS[entry.agent];
    if (!entry.found || a.scopes.includes(scope)) continue;
    entry.tools = 'skipped';
    const source = path.join(solanaRoot(env), 'skills', ECONOMY_SKILL);
    const dir = path.join(a.skills(scope, cwd), ECONOMY_SKILL);
    const there = kit.skillFolder ? await kit.skillFolder(dir) : 'other';
    let action;
    if (there === 'other') action = 'left';
    else if (remove) action = there === 'ours' ? (dryRun ? 'would-remove' : 'removed') : 'none';
    else
      action = dryRun ? (there === 'ours' ? 'would-replace' : 'would-copy') : there === 'ours' ? 'replaced' : 'copied';
    if (!dryRun && (action === 'removed' || action === 'replaced')) await rm(dir, { recursive: true, force: true });
    if (!dryRun && (action === 'copied' || action === 'replaced')) {
      await mkdir(path.dirname(dir), { recursive: true });
      await cp(source, dir, { recursive: true });
    }
    entry.economySkill = { dir, action };
    // (the kit's own line for it says to add the tools, a removal too: said here instead, with the skill)
    const own = lines.findIndex(l => l.startsWith(`${a.name}: adds MCP servers only for the whole user`));
    if (own >= 0) lines.splice(own, 1);
    const done = {
      left: `${dir} is there already and is not the ${ECONOMY_SKILL} skill, so it was left as it is`,
      none: `there is no ${ECONOMY_SKILL} skill at ${dir}`,
      removed: `the ${ECONOMY_SKILL} skill removed from ${dir}`,
      'would-remove': `would remove the ${ECONOMY_SKILL} skill at ${dir}`,
      copied: `the ${ECONOMY_SKILL} skill copied to ${dir}`,
      replaced: `the ${ECONOMY_SKILL} skill replaced at ${dir}`,
      'would-copy': `would copy the ${ECONOMY_SKILL} skill to ${dir}`,
      'would-replace': `would replace the ${ECONOMY_SKILL} skill at ${dir}`,
    }[action];
    lines.push(
      remove
        ? `${a.name}: ${done}. Its xcore and xsolana MCP tools, if added, are for every project of the user: ${CMD} connect --scope user --remove takes them out.`
        : `${a.name}: ${done}; its xsolana tools are not added at --scope ${scope} (${CMD} loot connect --agent ${entry.agent} --scope user adds them for every project).`,
    );
  }
  const left = agents.some(a => a.skill?.action === 'left' || a.economySkill?.action === 'left');
  const mcpOk = mcpJson && !left;
  return {
    ok: (code === 0 || mcpOk) && !left,
    dryRun,
    remove,
    scope,
    agents,
    mcpLines,
    ...(mcpFile ? { mcpJson: mcpFile } : {}),
    solana: { code, lines },
    snippet: SNIPPET,
  };
}

export default {
  name: 'connect',
  summary: "set up AI agents with xcore's skill, xcore MCP server, and xsolana tools",
  usage,
  run: args =>
    guard(async () => {
      const { values, positionals } = parse(
        args,
        {
          'dry-run': { type: 'boolean' },
          remove: { type: 'boolean' },
          'mcp-json': { type: 'boolean' },
          scope: { type: 'string' },
        },
        usage,
      );
      if (positionals.length) throw new UsageError(`${tooMany(positionals)}\n\n${usage}`);
      const scope = values.scope ?? 'project';
      if (!SCOPES.includes(scope)) throw new UsageError(`--scope is project or user\n\n${usage}`);
      const r = await connectAgents({
        dryRun: !!values['dry-run'],
        remove: !!values.remove,
        mcpJson: !!values['mcp-json'],
        scope,
      });
      if (values.json) {
        printJson(r);
        return r.ok ? 0 : 1;
      }
      for (const a of r.agents) {
        if (!a.found) continue;
        const { dir, action } = a.skill;
        if (r.remove) {
          console.log(
            {
              removed: `${a.name}: the ${SKILL} skill removed from ${dir}.`,
              'would-remove': `${a.name}: would remove the ${SKILL} skill at ${dir}`,
              none: `${a.name}: there is no ${SKILL} skill at ${dir}.`,
              left: `${a.name}: ${dir} is not xcore's ${SKILL} skill, so it was left as it is.`,
            }[action],
          );
          continue;
        }
        console.log(
          action === 'left'
            ? `${a.name}: ${dir} is there already and is not xcore's ${SKILL} skill, so it ${r.dryRun ? 'would be' : 'was'} left as it is. Move it away, then run ${CMD} connect again.`
            : r.dryRun
              ? `${a.name}: would ${action === 'would-replace' ? `replace the ${SKILL} skill at` : `copy skills/${SKILL} to`} ${dir}`
              : `${a.name}: the ${SKILL} skill ${action === 'replaced' ? 'replaced' : 'copied'} at ${dir}.`,
        );
      }
      for (const line of r.mcpLines ?? []) console.log(line);
      if (r.mcpJson) {
        const msg = {
          written: `Wrote ${r.mcpJson.file} with MCP servers: ${r.mcpJson.servers.join(', ')}.`,
          updated: `Updated ${r.mcpJson.file} with MCP servers: ${r.mcpJson.servers.join(', ')}.`,
          'would-write': `Would write ${r.mcpJson.file} with MCP servers: ${r.mcpJson.servers.join(', ')}.`,
          'would-update': `Would update ${r.mcpJson.file} with MCP servers: ${r.mcpJson.servers.join(', ')}.`,
          removed: `Removed xcore and xsolana from ${r.mcpJson.file}.`,
          'would-remove': `Would remove xcore and xsolana from ${r.mcpJson.file}.`,
          none: `${r.mcpJson.file} has no xcore or xsolana MCP entry to remove.`,
        }[r.mcpJson.action];
        if (msg) console.log(msg);
      }
      // (the economy tools' own dry run ends with the line this command ends with too: said once, below)
      for (const line of r.solana.lines)
        if (!/^Nothing was changed: this was a dry run\.?$/.test(line.trim())) console.log(line);
      if (r.remove) {
        if (r.dryRun) console.log('\nNothing was changed: this was a dry run.');
        else if (r.agents.some(a => a.found) || r.mcpJson)
          console.log(
            "\nIf you pasted xcore's lines into a project's AGENTS.md or CLAUDE.md, take them out there too.",
          );
        return r.ok ? 0 : 1;
      }
      if (r.agents.some(a => a.found) || r.mcpJson)
        console.log(
          `\n${r.dryRun ? `Nothing was changed: this was a dry run. Without --dry-run, it would connect ${scope === 'project' ? `${process.cwd()} only` : 'every project of this user'}.` : scope === 'project' ? `Connected for ${process.cwd()} only (${CMD} connect --scope user for every project).` : 'Connected for every project of this user.'} These lines may go in a project's AGENTS.md or CLAUDE.md (${CMD} connect never writes them):\n\n${r.snippet}`,
        );
      return r.ok ? 0 : 1;
    }, args),
};
