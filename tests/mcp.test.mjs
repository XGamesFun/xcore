// Native `xcore mcp` server: stdio JSON-RPC 2.0 protocol, tool schemas, core workflows (guide, adopt, add,
// backend_custom, status, check offline, review, publish consent gate), and CLI helpers (--print-config, --tools).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { handle, mcpConfig, PROTOCOLS, runTool } from '../lib/mcp/server.mjs';
import { PACKAGE_VERSION, tools } from '../lib/mcp/tools.mjs';
import { BIN, fixture, ROOT, run, signIn, standIn, tempDir } from './helpers.mjs';

test('xcore mcp CLI flags: --tools, --print-config, --with-solana, and usage validation', () => {
  const listed = run(['mcp', '--tools', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  const parsed = JSON.parse(listed.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, PACKAGE_VERSION);
  assert.equal(parsed.tools.length, tools.length);
  assert.ok(parsed.tools.every(t => t.name.startsWith('xcore_')));

  const cfg = run(['mcp', '--print-config']);
  assert.equal(cfg.status, 0, cfg.stderr);
  const cfgJson = JSON.parse(cfg.stdout);
  assert.deepEqual(cfgJson, mcpConfig({ withSolana: false }));
  assert.equal(cfgJson.mcpServers.xcore.command, 'npx');
  assert.deepEqual(cfgJson.mcpServers.xcore.args, ['-y', `@xgamesfun/xcore@${PACKAGE_VERSION}`, 'mcp']);
  assert.equal(cfgJson.mcpServers.xsolana, undefined);

  const both = JSON.parse(run(['mcp', '--print-config', '--with-solana']).stdout);
  assert.ok(both.mcpServers.xcore);
  assert.ok(both.mcpServers.xsolana);
  assert.equal(both.mcpServers.xsolana.command, 'npx');

  assert.equal(run(['mcp', '--with-solana']).status, 2);
  assert.equal(run(['mcp', 'extra']).status, 2);
});

test('MCP protocol handler: initialize, ping, tools/list, notifications, and JSON-RPC error codes', async () => {
  const init = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'xcore');
  assert.equal(init.result.serverInfo.version, PACKAGE_VERSION);
  assert.match(init.result.instructions, /xcore_adopt.*xcore_publish/);

  const fallback = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(fallback.result.protocolVersion, PROTOCOLS[0]);

  assert.deepEqual((await handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const list = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.equal(list.result.tools.length, tools.length);
  for (const t of list.result.tools) {
    assert.ok(t.name.startsWith('xcore_'));
    assert.ok(t.title && t.description && t.inputSchema);
    assert.ok(t.annotations?.title === t.title);
  }

  const missing = await handle({ jsonrpc: '2.0', id: 5, method: 'nope/method' });
  assert.equal(missing.error.code, -32601);

  const badReq = await handle({ jsonrpc: '2.0', id: 6 });
  assert.equal(badReq.error.code, -32600);
});

test('MCP tools end-to-end on a game folder: guide, adopt, add, backend_custom, status, check, review', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const dir = await fixture(tmp, 'static');
  const ctx = { cwd: dir, env: { ...process.env, GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'cfg') } };

  // Guide + schema validation
  const guide = await runTool('xcore_guide', { topic: 'multiplayer' }, ctx);
  assert.equal(guide.isError, undefined);
  assert.match(guide.text, /GamesFun\.rooms\.join/);

  const badTopic = await runTool('xcore_guide', { topic: 'unknown' }, ctx);
  assert.equal(badTopic.isError, true);
  assert.match(badTopic.text, /must be one of/);

  const badField = await runTool('xcore_guide', { extra: 1 }, ctx);
  assert.equal(badField.isError, true);
  assert.match(badField.text, /not a field/);

  const noTool = await runTool('xcore_adpt', {}, ctx);
  assert.equal(noTool.isError, true);
  assert.match(noTool.text, /No tool xcore_adpt/);

  // Adopt
  const adopted = await runTool('xcore_adopt', { dir: '.' }, ctx);
  assert.equal(adopted.ok, true);
  assert.equal(adopted.state, 'ready');
  assert.ok(existsSync(path.join(dir, 'gamesfun.json')));

  // Add signin, database, multiplayer
  const s = await runTool('xcore_add', { feature: 'signin', dir: '.' }, ctx);
  assert.equal(s.ok, true);
  assert.ok(existsSync(path.join(dir, 'gamesfun.js')));

  const d = await runTool('xcore_add', { feature: 'database', dir: '.' }, ctx);
  assert.equal(d.ok, true);
  assert.ok(JSON.parse(await readFile(path.join(dir, 'gamesfun.json'), 'utf8')).database);

  const m = await runTool('xcore_add', { feature: 'multiplayer', dir: '.' }, ctx);
  assert.equal(m.ok, true);
  assert.ok(existsSync(path.join(dir, 'server', 'rooms.js')));

  // Custom external backend allowlist
  const b = await runTool('xcore_backend_custom', { dir: '.', url: 'https://api.example.org/v1' }, ctx);
  assert.equal(b.ok, true);
  assert.deepEqual(b.origins, ['https://api.example.org', 'wss://api.example.org']);

  // Status + offline check + review
  const st = await runTool('xcore_status', { dir: '.' }, ctx);
  assert.equal(st.ok, true);
  assert.equal(st.status.link, 'never');
  assert.equal(st.check.ok, true);

  const chk = await runTool('xcore_check', { dir: '.', offlineOnly: true }, ctx);
  assert.equal(chk.ok, true);
  assert.equal(chk.isError, false);

  const rev = await runTool('xcore_review', { dir: '.' }, ctx);
  assert.equal(rev.verdict, 'PASS');
  assert.ok(rev.outDir);
});

test('xcore_publish enforces two-step human consent on first publish via confirmCode', async t => {
  const tmp = await tempDir();
  const g = await standIn();
  t.after(async () => {
    await g.close();
    await tmp.cleanup();
  });
  const env = {
    ...process.env,
    GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'config'),
    GAMESFUN_CREDENTIALS: 'file',
    GAMESFUN_STUDIO: g.origin,
    GAMESFUN_NO_UPDATE_CHECK: '1',
  };
  await signIn(g, env);
  const dir = await fixture(tmp, 'static');
  const prevStudio = process.env.GAMESFUN_STUDIO;
  process.env.GAMESFUN_STUDIO = g.origin;
  t.after(() => {
    if (prevStudio === undefined) delete process.env.GAMESFUN_STUDIO;
    else process.env.GAMESFUN_STUDIO = prevStudio;
  });

  // First call without confirmCode: plans only, publishes nothing
  const planned = await runTool('xcore_publish', { dir, noCard: true }, { cwd: tmp.dir, env });
  assert.equal(planned.ok, true);
  assert.equal(planned.planned, true);
  assert.match(planned.code, /^[0-9a-f]{8}$/);
  assert.match(planned.text, /Nothing was published yet/);
  assert.equal(
    g.state.calls.filter(c => c.startsWith('POST /api/kit/publish')).length,
    0,
    'nothing uploaded before confirmation',
  );

  // Wrong code is refused
  const wrong = await runTool('xcore_publish', { dir, noCard: true, confirmCode: 'deadbeef' }, { cwd: tmp.dir, env });
  assert.equal(wrong.isError, true);
  assert.equal(wrong.code, 'code');
  assert.equal(g.state.calls.filter(c => c.startsWith('POST /api/kit/publish')).length, 0);
});

test('stdio MCP subprocess speaks clean JSON-RPC on stdout and exits cleanly on stdin EOF', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], {
    env: { ...process.env, GAMESFUN_KIT: '', GAMESFUN_NO_UPDATE_CHECK: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', c => (stdout += c));
  child.stderr.on('data', c => (stderr += c));

  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'xcore_guide', arguments: { topic: 'signin' } } },
  ];
  for (const m of messages) child.stdin.write(`${JSON.stringify(m)}\n`);
  child.stdin.write('{invalid json\n');
  child.stdin.end();

  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const frames = stdout
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.equal(frames.length, 3);
  const f1 = frames.find(f => f.id === 1);
  const f2 = frames.find(f => f.id === 2);
  const fErr = frames.find(f => f.error?.code === -32700);
  assert.equal(f1?.result?.serverInfo?.name, 'xcore');
  assert.match(f2?.result?.content?.[0]?.text ?? '', /GamesFun\.connect/);
  assert.ok(fErr);
  assert.match(stderr, /xcore MCP server/);
});

test('xcore_init scaffolds a ready-to-host multiplayer starter and refuses overwriting an existing index.html', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const dir = path.join(tmp.dir, 'star-catcher');
  const ctx = { cwd: tmp.dir, env: { ...process.env, GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'cfg') } };

  const init = await runTool(
    'xcore_init',
    { dir: 'star-catcher', title: 'Star Catcher', template: 'multiplayer', database: true },
    ctx,
  );
  assert.equal(init.ok, true, init.text);
  assert.equal(init.adoptOk, true);
  for (const rel of ['index.html', 'style.css', 'game.js', 'gamesfun.js', 'gamesfun.json', 'server/rooms.js'])
    assert.ok(existsSync(path.join(dir, rel)), rel);

  const chk = await runTool('xcore_check', { dir: 'star-catcher', offlineOnly: true }, ctx);
  assert.equal(chk.ok, true, chk.text);

  // Refuses overwriting existing index.html
  const again = await runTool('xcore_init', { dir: 'star-catcher' }, ctx);
  assert.equal(again.isError, true);
  assert.equal(again.code, 'already-exists');
});

test('xcore_domain, xcore_embed, and xcore_secrets work against Studio and never leak secret values', async t => {
  const tmp = await tempDir();
  const g = await standIn();
  t.after(async () => {
    await g.close();
    await tmp.cleanup();
  });
  const env = {
    ...process.env,
    GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'cfg'),
    GAMESFUN_CREDENTIALS: 'file',
    GAMESFUN_STUDIO: g.origin,
    GAMESFUN_NO_UPDATE_CHECK: '1',
  };
  await signIn(g, env);
  const prevStudio = process.env.GAMESFUN_STUDIO;
  process.env.GAMESFUN_STUDIO = g.origin;
  t.after(() => {
    if (prevStudio === undefined) delete process.env.GAMESFUN_STUDIO;
    else process.env.GAMESFUN_STUDIO = prevStudio;
  });

  const dir = await fixture(tmp, 'static');
  await mkdir(path.join(dir, '.gamesfun'), { recursive: true });
  await writeFile(path.join(dir, '.gamesfun', 'publish.json'), JSON.stringify({ [g.origin]: { projectId: 'g-55' } }));
  await writeFile(path.join(dir, '.dev.vars'), 'API_SECRET=super-secret-value-123\n');

  const embeds = [];
  const domains = [];
  g.state.handle = (method, url, json) => {
    if (url === '/api/kit/games/g-55/secrets' && method === 'GET') {
      return [200, { ok: true, game: 'g-55', names: ['LIVE_KEY'] }];
    }
    if (url === '/api/kit/games/g-55/site' && method === 'GET') {
      return [
        200,
        {
          ok: true,
          game: 'g-55',
          slug: 'moth',
          tier: 'creator',
          limits: { embed: 5, domains: 1 },
          embed: embeds,
          domains,
        },
      ];
    }
    if (url === '/api/kit/games/g-55/site' && method === 'PUT') {
      embeds.length = 0;
      embeds.push(...(json.embed ?? []));
      return [
        200,
        {
          ok: true,
          game: 'g-55',
          slug: 'moth',
          tier: 'creator',
          limits: { embed: 5, domains: 1 },
          embed: embeds,
          domains,
        },
      ];
    }
    if (url === '/api/kit/games/g-55/site/domains' && method === 'POST') {
      const entry = {
        hostname: json.hostname,
        status: 'pending',
        records: [{ type: 'CNAME', name: json.hostname, value: 'play.xgames.fun', why: 'serve game' }],
      };
      if (!domains.some(d => d.hostname === json.hostname)) domains.push(entry);
      return [
        200,
        {
          ok: true,
          game: 'g-55',
          slug: 'moth',
          tier: 'creator',
          limits: { embed: 5, domains: 1 },
          embed: embeds,
          domains,
        },
      ];
    }
    return null;
  };

  const sec = await runTool('xcore_secrets', { dir }, { cwd: tmp.dir, env });
  assert.equal(sec.ok, true);
  assert.deepEqual(sec.local, ['API_SECRET']);
  assert.deepEqual(sec.live, ['LIVE_KEY']);
  assert.doesNotMatch(JSON.stringify(sec), /super-secret-value-123/, 'secret values must never be returned');

  const emb = await runTool(
    'xcore_embed',
    { dir, action: 'add', site: 'https://mygame.example' },
    { cwd: tmp.dir, env },
  );
  assert.equal(emb.ok, true);
  assert.equal(emb.changed, true);
  assert.match(emb.snippet, /<iframe src=/);

  const dom = await runTool(
    'xcore_domain',
    { dir, action: 'add', domain: 'play.mygame.example' },
    { cwd: tmp.dir, env },
  );
  assert.equal(dom.ok, true);
  assert.equal(dom.domain.hostname, 'play.mygame.example');
  assert.match(dom.text, /CNAME/);
});

test('MCP distribution manifests stay synced with package.json version', async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const server = JSON.parse(await readFile(path.join(ROOT, 'server.json'), 'utf8'));
  const plugin = JSON.parse(await readFile(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const marketplace = JSON.parse(await readFile(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const glama = JSON.parse(await readFile(path.join(ROOT, 'glama.json'), 'utf8'));

  assert.equal(pkg.mcpName, server.name);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].version, pkg.version);
  assert.equal(plugin.version, pkg.version);
  assert.deepEqual(plugin.mcpServers.xcore.args, ['-y', `@xgamesfun/xcore@${pkg.version}`, 'mcp']);
  assert.equal(marketplace.plugins[0].version, pkg.version);
  assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.includes('XGamesFun'));
});
