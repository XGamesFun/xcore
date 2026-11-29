// `xcore connect`: xcore's skill into each agent's skills folder (the one @xgamesfun/solana's connect uses), the solana
// kit's connect as `xcore loot connect` runs it, and the lines for a project's AGENTS.md, never written there. Every
// test runs with HOME (and USERPROFILE) in a temporary folder and a stand-in for the agents' commands: nothing reaches
// the real ~/.claude or a real agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, run, tempDir } from './helpers.mjs';

/** HOME in `dir` for this test (os.homedir() reads it), put back after. */
function homeIn(t, dir) {
  const was = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  t.after(() => {
    for (const [k, v] of Object.entries(was))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
}

/** A stand-in for the agents' commands: which are installed, and every command they were given. */
function agents(installed) {
  const calls = [];
  const runAgent = async (bin, args) => {
    calls.push([bin, ...args].join(' '));
    if (!installed.includes(bin)) return { code: 1, out: 'not found' };
    if (args[0] === 'mcp' && args[1] === 'get') return { code: 1, out: 'No MCP server found' };
    return { code: 0, out: '' };
  };
  return { runAgent, calls };
}

test('connect --scope user: the skill copied for each agent found, the solana kit connected, and the project left alone', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  const project = path.join(tmp.dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  homeIn(t, home);
  const { connectAgents, SNIPPET, pinnedLinks, DOCS_URL } = await import('../commands/connect.mjs');
  const { runAgent, calls } = agents(['claude']);

  // a dry run: says what it would copy and the commands it would run, runs no agent's program, and changes nothing
  let r = await connectAgents({
    dryRun: true,
    scope: 'user',
    run: runAgent,
    present: bin => bin === 'claude',
    cwd: project,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, [], "a dry run starts no agent's program");
  const claude = r.agents.find(a => a.agent === 'claude');
  assert.deepEqual(claude.skill, {
    dir: path.join(home, '.claude', 'skills', 'bring-your-own-game'),
    action: 'would-copy',
  });
  assert.equal(r.agents.find(a => a.agent === 'codex').found, false);
  // the MCP server's command, as it is registered (not said as `xcore loot mcp`)
  assert.ok(
    r.solana.lines.some(l =>
      /^(would run: )?claude mcp add --transport stdio --scope user xsolana -- (npx|cmd) .*@xgamesfun\/solana@[\d.]+ xsolana mcp$/.test(
        l,
      ),
    ),
    r.solana.lines.join('\n'),
  );
  assert.ok(!r.solana.lines.some(l => /xcore loot mcp/.test(l)));
  assert.ok(!existsSync(path.join(home, '.claude')), 'a dry run writes nothing');
  assert.ok(!calls.some(c => / mcp add /.test(c)), 'a dry run registers nothing');

  // for real: the skill (with its references) and the solana kit's skill, under this HOME only
  r = await connectAgents({ scope: 'user', run: runAgent, cwd: project });
  assert.equal(r.ok, true, JSON.stringify(r));
  const copied = path.join(home, '.claude', 'skills', 'bring-your-own-game');
  // the skill as it is, but for its links to xcore's docs, which point at this release's on GitHub: the copy has no
  // docs/ beside it
  const skill = await readFile(path.join(copied, 'SKILL.md'), 'utf8');
  assert.equal(
    skill,
    pinnedLinks(await readFile(path.join(ROOT, 'skills', 'bring-your-own-game', 'SKILL.md'), 'utf8')),
  );
  assert.match(DOCS_URL, /^https:\/\/github\.com\/XGamesFun\/xcore\/blob\/v\d+\.\d+\.\d+[\w.-]*\/docs\/$/);
  assert.ok(skill.includes(`](${DOCS_URL}BEFORE-YOU-BUILD.md)`), 'the method, reached from the copy');
  for (const f of ['SKILL.md', ...(await readdir(path.join(copied, 'references'))).map(r => `references/${r}`)]) {
    const text = await readFile(path.join(copied, f), 'utf8');
    for (const [, target] of text.matchAll(/\]\(([^)#]+)[^)]*\)/g))
      if (!/^https:/.test(target))
        assert.ok(existsSync(path.resolve(path.dirname(path.join(copied, f)), target)), `${f} links to ${target}`);
  }
  assert.deepEqual(
    (await readdir(path.join(copied, 'references'))).sort(),
    (await readdir(path.join(ROOT, 'skills', 'bring-your-own-game', 'references'))).sort(),
    'its references come with it',
  );
  assert.ok(existsSync(path.join(home, '.claude', 'skills', 'xsolana-economy', 'SKILL.md')), 'the solana skill too');
  assert.ok(
    calls.some(c => /^claude mcp add .* xsolana -- /.test(c)),
    'the xsolana tools registered',
  );
  assert.deepEqual(await readdir(project), [], "nothing written into the person's project");
  assert.match(SNIPPET, /npx -y @xgamesfun\/xcore@\d+\.\d+\.\d+ check/, 'pinned, as the README is');
  assert.match(SNIPPET, /xsolana/);
  assert.ok(SNIPPET.split('\n').length <= 5);

  // again: its own skill replaced; a folder of that name that is not xcore's is left as it is
  r = await connectAgents({ scope: 'user', run: runAgent, cwd: project });
  assert.equal(r.agents.find(a => a.agent === 'claude').skill.action, 'replaced');
  await writeFile(path.join(copied, 'SKILL.md'), '---\nname: something-else\n---\nmine\n');
  r = await connectAgents({ scope: 'user', run: runAgent, cwd: project });
  assert.equal(r.ok, false);
  assert.equal(r.agents.find(a => a.agent === 'claude').skill.action, 'left');
  assert.equal(await readFile(path.join(copied, 'SKILL.md'), 'utf8'), '---\nname: something-else\n---\nmine\n');
});

test('connect by default: this project only, and nothing under HOME', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  const project = path.join(tmp.dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  homeIn(t, home);
  const { connectAgents } = await import('../commands/connect.mjs');
  const { runAgent, calls } = agents(['claude']);
  const r = await connectAgents({ run: runAgent, cwd: project });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.scope, 'project');
  const claude = r.agents.find(a => a.agent === 'claude');
  assert.deepEqual(claude.skill, {
    dir: path.join(project, '.claude', 'skills', 'bring-your-own-game'),
    action: 'copied',
  });
  assert.ok(existsSync(path.join(claude.skill.dir, 'SKILL.md')));
  assert.ok(
    calls.some(c => /^claude mcp add .*--scope project xsolana -- /.test(c)),
    calls.join('\n'),
  );
  assert.ok(!existsSync(path.join(home, '.claude')), 'nothing for every project');
  assert.ok(!existsSync(path.join(project, 'AGENTS.md')) && !existsSync(path.join(project, 'CLAUDE.md')));
  // a scope it does not have is a usage mistake
  assert.equal(run(['connect', '--scope', 'everywhere'], { cwd: tmp.dir }).status, 2);
});

test('xcore connect --dry-run --json with no agent on this machine: says so, writes nothing', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  await mkdir(home);
  // no agent can be found: PATH names an empty folder
  const r = run(['connect', '--dry-run', '--json'], {
    cwd: tmp.dir,
    env: { HOME: home, USERPROFILE: home, PATH: path.join(tmp.dir, 'empty') },
  });
  const out = JSON.parse(r.stdout);
  assert.equal(out.dryRun, true);
  assert.ok(out.agents.every(a => !a.found));
  assert.ok(out.solana.lines.some(l => /No coding agent found/.test(l)));
  assert.equal(r.status, 1);
  assert.deepEqual(await readdir(home), []);
});

test('connect at --scope project with Codex: both skills in .agents/skills, and its tools said to wait for --scope user', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  const project = path.join(tmp.dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  homeIn(t, home);
  const { connectAgents } = await import('../commands/connect.mjs');
  const { runAgent, calls } = agents(['claude', 'codex']);
  const r = await connectAgents({ run: runAgent, cwd: project });
  assert.equal(r.ok, true, JSON.stringify(r));
  const codex = r.agents.find(a => a.agent === 'codex');
  assert.equal(codex.tools, 'skipped');
  assert.deepEqual(codex.economySkill, {
    dir: path.join(project, '.agents', 'skills', 'xsolana-economy'),
    action: 'copied',
  });
  assert.ok(existsSync(path.join(project, '.agents', 'skills', 'xsolana-economy', 'SKILL.md')));
  assert.ok(existsSync(path.join(project, '.agents', 'skills', 'bring-your-own-game', 'SKILL.md')));
  assert.ok(!calls.some(c => /^codex mcp add/.test(c)), 'no tools registered for Codex here');
  const said = r.solana.lines.filter(l => l.startsWith('Codex:'));
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(
    said[0],
    /xsolana-economy skill copied to .*; its xsolana tools are not added at --scope project \(.* loot connect --agent codex --scope user adds them/,
  );
});

test('connect --remove takes out the skill it copied, and what loot connect added; a folder not its own stays', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  const project = path.join(tmp.dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  homeIn(t, home);
  const { connectAgents } = await import('../commands/connect.mjs');
  const { runAgent } = agents(['claude', 'codex']);
  await connectAgents({ run: runAgent, cwd: project });
  // a dry run removes nothing
  let r = await connectAgents({
    run: runAgent,
    cwd: project,
    remove: true,
    dryRun: true,
    present: bin => ['claude', 'codex'].includes(bin),
  });
  assert.equal(r.agents.find(a => a.agent === 'claude').skill.action, 'would-remove');
  assert.ok(existsSync(path.join(project, '.claude', 'skills', 'bring-your-own-game')));
  r = await connectAgents({ run: runAgent, cwd: project, remove: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  for (const gone of [
    '.claude/skills/bring-your-own-game',
    '.claude/skills/xsolana-economy',
    '.agents/skills/bring-your-own-game',
    '.agents/skills/xsolana-economy',
  ])
    assert.ok(!existsSync(path.join(project, gone)), gone);
  assert.ok(!r.solana.lines.some(l => /to add it/.test(l)), 'a removal never says to add');
  // not xcore's: left as it is
  const mine = path.join(project, '.claude', 'skills', 'bring-your-own-game');
  await mkdir(mine, { recursive: true });
  await writeFile(path.join(mine, 'SKILL.md'), '---\nname: mine\n---\n');
  r = await connectAgents({ run: runAgent, cwd: project, remove: true });
  assert.equal(r.agents.find(a => a.agent === 'claude').skill.action, 'left');
  assert.ok(existsSync(path.join(mine, 'SKILL.md')));
  // extra words are a usage mistake
  assert.equal(run(['connect', 'extra'], { cwd: tmp.dir }).status, 2);
});

test('connect registers xcore MCP server in Claude Code and --mcp-json merges/removes .mcp.json cleanly', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, 'home');
  const project = path.join(tmp.dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  homeIn(t, home);
  const { connectAgents } = await import('../commands/connect.mjs');
  const { runAgent, calls } = agents(['claude']);

  // Claude Code gets both xcore and xsolana MCP servers registered
  const r = await connectAgents({ run: runAgent, cwd: project });
  assert.equal(r.ok, true);
  assert.ok(
    calls.some(c =>
      /^claude mcp add --transport stdio --scope project xcore -- .*@xgamesfun\/xcore@[\d.]+ mcp$/.test(c),
    ),
    calls.join('\n'),
  );

  // --mcp-json writes/merges .mcp.json while keeping user's own MCP servers, even with no CLI agents installed
  await writeFile(
    path.join(project, '.mcp.json'),
    JSON.stringify({ mcpServers: { custom: { command: 'node', args: ['my-mcp.js'] } } }),
  );
  const none = agents([]);
  const withJson = await connectAgents({ run: none.runAgent, cwd: project, mcpJson: true });
  assert.equal(withJson.ok, true);
  assert.equal(withJson.mcpJson.action, 'updated');
  const doc = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.ok(doc.mcpServers.custom, 'existing user server preserved');
  assert.ok(doc.mcpServers.xcore);
  assert.ok(doc.mcpServers.xsolana);

  // --mcp-json --remove removes xcore and xsolana while keeping custom
  const removed = await connectAgents({ run: none.runAgent, cwd: project, mcpJson: true, remove: true });
  assert.equal(removed.ok, true);
  assert.equal(removed.mcpJson.action, 'removed');
  const after = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.ok(after.mcpServers.custom);
  assert.equal(after.mcpServers.xcore, undefined);
  assert.equal(after.mcpServers.xsolana, undefined);
});
