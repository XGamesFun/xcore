// Targeted regression tests for runtime, security, and CLI fixes from the xcore audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export async function resolve(s, c, next) { if (s === 'cloudflare:workers') return { url: 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'), shortCircuit: true }; return next(s, c); }`,
    ),
);
import { decodeBase58 } from '@xgamesfun/solana/chain/base58';
import { bundleServer } from '../lib/server/bundle.mjs';
import { adopt } from '../lib/publish/adopt.mjs';
import { backendOrigins, isBinaryPath, scanFile } from '../lib/publish/scan.mjs';
import { sameCommand } from '../lib/consent.mjs';
import { dbExport } from '../lib/db.mjs';
import { handleRpc, RPC } from '../lib/client/server/rpc.js';
import { fixture, ROOT, run, runAsync, signIn, standIn, tempDir } from './helpers.mjs';

function fakeD1(failFirst = false) {
  const db = new DatabaseSync(':memory:');
  let failsLeft = failFirst ? 1 : 0;
  const prep = (q, b = []) => ({
    bind: (...v) => prep(q, v),
    all: async () => {
      if (failsLeft > 0) {
        failsLeft--;
        throw new Error('transient D1 error');
      }
      return { results: db.prepare(q).all(...b), meta: {} };
    },
  });
  return { db, prepare: q => prep(q) };
}

test('stock D1 server uses each request env.DB (no stale module cache) and retries after transient prepare failure', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const dir = await fixture(tmp, 'static');
  await writeFile(path.join(dir, 'gamesfun.json'), JSON.stringify({ database: {} }));
  const b = await bundleServer(dir, { minify: false });
  assert.ok(b.ok, JSON.stringify(b.problems));
  const modFile = path.join(tmp.dir, 'stock-per-req.mjs');
  await writeFile(modFile, b.code);
  const stock = (await import(pathToFileURL(modFile).href)).default;
  const verifyPlayer = async () => ({ ok: true, sub: 'p:1' });

  // First request hits transient D1 failure during prepare(); second request must succeed (not stay poisoned)
  const db1 = fakeD1(true);
  const req = (method, p, body) =>
    new Request(`https://g-play.xgames.fun${p}`, {
      method,
      headers: { authorization: 'Bearer tok' },
      body: body ? JSON.stringify(body) : undefined,
    });
  await assert.rejects(stock.fetch(req('PUT', '/api/db/notes/n1', { value: 'a' }), { DB: db1, GF: { verifyPlayer } }));
  const ok1 = await stock.fetch(req('PUT', '/api/db/notes/n1', { value: 'a' }), { DB: db1, GF: { verifyPlayer } });
  assert.equal(ok1.status, 200);

  // Subsequent request with a distinct env.DB binding must hit db2, not stale cached db1
  const db2 = fakeD1(false);
  await stock.fetch(req('PUT', '/api/db/notes/n2', { value: 'b' }), { DB: db2, GF: { verifyPlayer } });
  const r2 = await (await stock.fetch(req('GET', '/api/db/notes/n1'), { DB: db2, GF: { verifyPlayer } })).json();
  assert.equal(r2.ok, false, 'db2 must not read db1 rows');
});

test('rpc.js hardens simulateTransaction, signedIn auth, and JSON error URL scrubbing', async t => {
  const own = { XSOLANA_RPC_URL: 'https://devnet.rpc.example/?api-key=SUPERSECRET' };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad call to ${url}` } }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  t.after(() => (globalThis.fetch = realFetch));

  // Scrubs secret URL even in JSON error responses
  const errRes = await handleRpc(
    new Request('https://g-play.example/api/rpc', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }),
    }),
    own,
  );
  const errBody = await errRes.text();
  assert.doesNotMatch(errBody, /SUPERSECRET/);
  assert.match(errBody, /https:\/\/devnet\.rpc\.example/);

  // simulateTransaction validates transaction programs just like sendTransaction
  const wire = programs => {
    const keys = [new Uint8Array(32).fill(7), ...programs.map(p => decodeBase58(p))];
    return Buffer.concat([
      Buffer.from([1]),
      Buffer.alloc(64),
      Buffer.from([1, 0, programs.length, keys.length]),
      ...keys.map(k => Buffer.from(k)),
      Buffer.alloc(32),
      Buffer.from([programs.length]),
      ...programs.map((_, i) => Buffer.from([i + 1, 0, 0])),
    ]).toString('base64');
  };
  const simBad = await (
    await handleRpc(
      new Request('https://g-play.example/api/rpc', {
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'simulateTransaction',
          params: [wire(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA']), { encoding: 'base64' }],
        }),
      }),
      own,
    )
  ).json();
  assert.equal(simBad.error?.code, -32602);

  // RPC.signedIn enforces player auth when enabled
  const wasSignedIn = RPC.signedIn;
  RPC.signedIn = true;
  t.after(() => (RPC.signedIn = wasSignedIn));
  const noAuth = await handleRpc(
    new Request('https://g-play.example/api/rpc', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'getSlot' }),
    }),
    own,
  );
  assert.equal(noAuth.status, 401);
});

test('page-scan flags root /api/ when server/ exists while exempting platform host paths', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);
  const dir = await fixture(tmp, 'static');
  await mkdir(path.join(dir, 'server'), { recursive: true });
  await writeFile(path.join(dir, 'server', 'index.js'), 'export default { fetch: () => new Response("ok") };\n');
  await writeFile(
    path.join(dir, 'game.js'),
    "fetch('/api/state');\nfetch('/platform/v1/live');\nfetch('/loot/v1/rpc');\n",
  );
  const r = await adopt(dir);
  const fixes = r.fix.map(f => f.what).join('\n');
  assert.match(fixes, /loads \/api\/state from the root/);
  assert.doesNotMatch(fixes, /platform\/v1\/live|loot\/v1\/rpc/);
});

test('secret set XSOLANA_RPC_URL keeps consent code when exiting not-set to add backend.json origin', async t => {
  const tmp = await tempDir();
  const g = await standIn();
  t.after(async () => {
    await g.close();
    await tmp.cleanup();
  });
  const env = {
    GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'config'),
    GAMESFUN_CREDENTIALS: 'file',
    GAMESFUN_STUDIO: g.origin,
    GAMESFUN_NO_UPDATE_CHECK: '1',
  };
  await signIn(g, env);
  const dir = path.join(tmp.dir, 'game');
  await mkdir(path.join(dir, '.gamesfun'), { recursive: true });
  await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>g</title>\n');
  await writeFile(path.join(dir, '.gamesfun', 'publish.json'), JSON.stringify({ [g.origin]: { projectId: 'g-1' } }));
  await writeFile(path.join(dir, 'rpc.txt'), 'https://devnet.rpc2.example/?api-key=k2\n');
  const names = new Map([['XSOLANA_RPC_URL', 'https://devnet.rpc1.example/?api-key=k1']]);
  g.state.handle = (method, url, json) => {
    const m = url.match(/^\/api\/kit\/games\/g-1\/secrets(?:\/([A-Z0-9_]+))?$/);
    if (!m) return null;
    if (method === 'PUT') names.set(m[1], json.value);
    return [200, { ok: true, game: 'g-1', names: [...names.keys()] }];
  };
  const xc = args => runAsync(['secret', 'set', ...args], { env, cwd: dir });
  // Step 1: get replace confirmation code
  const plan = JSON.parse((await xc(['XSOLANA_RPC_URL', '--from-file', 'rpc.txt', '--json'])).stdout);
  assert.equal(plan.planned, true);
  // Step 2: run with code -> origin not in backend.json -> returns 1 (not-set) and writes backend.json
  const notSet = await xc(['XSOLANA_RPC_URL', '--from-file', 'rpc.txt', '--yes', plan.code, '--json']);
  assert.equal(notSet.status, 1);
  assert.equal(JSON.parse(notSet.stdout).code, 'not-set');
  // Step 3: same code STILL works now that backend.json has the origin!
  const done = await xc(['XSOLANA_RPC_URL', '--from-file', 'rpc.txt', '--yes', plan.code, '--json']);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(names.get('XSOLANA_RPC_URL'), 'https://devnet.rpc2.example/?api-key=k2');
});

test('small bug fixes: sameCommand spacing, scan .gltf & backend hint, dbExport URL check, plan --all arg, publish --check --no-build', async t => {
  const tmp = await tempDir();
  t.after(tmp.cleanup);

  // consent.mjs sameCommand: no double space with empty args
  assert.doesNotMatch(sameCommand('publish', []), /\s\s+/);
  assert.doesNotMatch(sameCommand('publish', []), /\s$/);

  // scan.mjs: .gltf is scanned as text (not binary), and backendOrigins names backend use custom
  assert.equal(isBinaryPath('models/hero.gltf'), false);
  assert.equal(isBinaryPath('models/hero.glb'), true);
  const gltfHits = scanFile('hero.gltf', new TextEncoder().encode(`{"note":"${'ghp_' + 'a'.repeat(36)}"}`));
  assert.ok(gltfHits.some(h => h.kind === 'GitHub token'));
  assert.match(backendOrigins({ url: 'https://api.example.com' }).problems[0], /backend use custom/);

  // plan --all rejects extra folder argument
  const planBad = run(['plan', '--all', tmp.dir], { cwd: tmp.dir });
  assert.equal(planBad.status, 2);

  // publish --check --no-build skips running failing build script
  const dir = await fixture(tmp, 'static');
  await writeFile(
    path.join(dir, 'gamesfun.json'),
    JSON.stringify({ page: { build: 'node -e "process.exit(9)"', out: '.' } }),
  );
  const chk = run(['publish', dir, '--check', '--no-build', '--json'], { cwd: tmp.dir });
  assert.equal(chk.status, 0, chk.stderr);
  assert.equal(JSON.parse(chk.stdout).ok, true);

  // dbExport rejects unsupported protocol from Studio dump URL
  const g = await standIn();
  t.after(() => g.close());
  const env = { GAMESFUN_CONFIG_DIR: path.join(tmp.dir, 'cfg'), GAMESFUN_CREDENTIALS: 'file' };
  await signIn(g, env);
  const dbDir = await fixture(tmp, 'static');
  await mkdir(path.join(dbDir, '.gamesfun'), { recursive: true });
  await writeFile(path.join(dbDir, 'gamesfun.json'), JSON.stringify({ database: {} }));
  await writeFile(path.join(dbDir, '.gamesfun', 'publish.json'), JSON.stringify({ [g.origin]: { projectId: 'g-2' } }));
  g.state.handle = (method, url) =>
    method === 'POST' && url === '/api/kit/games/g-2/db/export' ? [200, { ok: true, url: 'file:///etc/passwd' }] : null;
  await assert.rejects(dbExport(dbDir, { live: true, origin: g.origin, env }), /unsupported dump address/);
  assert.equal(existsSync(path.join(dbDir, 'dump.sql')), false);
});

test('Godot and Unity glue clients expose live_get, saves_guest_kept, fullscreen, wallet handoff, and NaN score guard', async () => {
  const gd = await readFile(path.join(ROOT, 'lib/client/godot/gamesfun.gd'), 'utf8');
  for (const fn of ['live_get', 'saves_guest_kept', 'fullscreen', 'wallet_needed', 'can_open_wallet', 'open_wallet'])
    assert.match(gd, new RegExp(`^func ${fn}\\b`, 'm'), `gamesfun.gd missing ${fn}`);

  const cs = await readFile(path.join(ROOT, 'lib/client/unity/GamesFun.cs'), 'utf8');
  for (const fn of ['LiveGet', 'SavesGuestKept', 'Fullscreen', 'WalletNeeded', 'CanOpenWallet', 'OpenWallet'])
    assert.match(cs, new RegExp(`public static [^\\n=(]*\\b${fn}\\b`), `GamesFun.cs missing ${fn}`);
  assert.match(cs, /double\.IsNaN\(score\)\s*\|\|\s*double\.IsInfinity\(score\)/);
});
