// The xcore MCP tools: every step from adopting an existing game folder to adding sign-in, cloud saves, leaderboards,
// a SQLite D1 database, real-time multiplayer rooms, checking in a real browser, generating share cards, reviewing
// security/payout rules, and publishing to xgames.fun — with zero external infrastructure to provision.
//
// Tool names are `xcore_*`. Irreversible actions (first publish of a folder, live DB writes, live file overwrite/delete)
// strictly preserve xcore's two-step human confirmation (`confirmCode` backed by ../consent.mjs).
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adopt, reportLines } from '../publish/adopt.mjs';
import { addDatabase, addMultiplayer, addRpc, addSignin, addVouchers, staleClient } from '../add.mjs';
import { CMD } from '../command.mjs';
import { issueCode, spendCode, takeCode, wrongCode } from '../consent.mjs';
import { resolveGame, shown } from '../games.mjs';
import { currentReach } from '../login-reach.mjs';
import { ownOrigins, signInState, studioOrigin } from '../publish/client.mjs';
import { firstPublish, spentFirstPublish } from '../publish/first.mjs';
import { checkSummary, preflight, publishGame, publishStatus, readLinks } from '../publish/index.mjs';
import { pageRoots } from '../publish/page.mjs';
import { BACKEND_FILE, backendOrigins } from '../publish/scan.mjs';
import { readOwnJson } from '../util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_VERSION = JSON.parse(readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8')).version;

const resolveDir = (dir, ctx) => path.resolve(ctx?.cwd ?? process.cwd(), dir || '.');

/**
 * Lightweight JSON-Schema validator for MCP tool inputs (supports type, enum, required, properties,
 * additionalProperties: false, items, minLength, minimum, maximum). Returns a list of plain-English problems.
 */
export function validateInput(schema, value, at = 'arguments') {
  const problems = [];
  if (!schema || typeof schema !== 'object') return problems;
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      const fields = Object.keys(schema.properties ?? {});
      problems.push(`${at} must be an object${fields.length ? ` (takes: ${fields.join(', ')})` : ''}`);
      return problems;
    }
    for (const req of schema.required ?? []) {
      if (value[req] === undefined || value[req] === null || value[req] === '')
        problems.push(`${at}.${req} is required`);
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (!Object.hasOwn(props, k)) {
        if (schema.additionalProperties === false)
          problems.push(
            `${at}.${k} is not a field this tool takes (takes: ${Object.keys(props).join(', ') || 'none'})`,
          );
        continue;
      }
      problems.push(...validateInput(props[k], v, `${at}.${k}`));
    }
    return problems;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${at} must be an array`];
    if (schema.items) value.forEach((item, i) => problems.push(...validateInput(schema.items, item, `${at}[${i}]`)));
    return problems;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${at} must be a string`];
    if (schema.minLength && value.length < schema.minLength)
      problems.push(`${at} must be at least ${schema.minLength} character(s)`);
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return [`${at} must be a boolean`];
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [`${at} must be a number`];
    if (schema.type === 'integer' && !Number.isInteger(value)) problems.push(`${at} must be an integer`);
    if (schema.minimum !== undefined && value < schema.minimum)
      problems.push(`${at} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      problems.push(`${at} must be at most ${schema.maximum}`);
  }
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at} must be one of: ${schema.enum.join(', ')}`);
  return problems;
}

const GUIDE_TOPICS = {
  overview: [
    `xcore (${PACKAGE_VERSION}) hosts web games on xgames.fun with built-in sign-in, cloud saves, leaderboards, SQLite D1 database, real-time multiplayer rooms, project files, and optional Solana economies — zero external servers, databases, or auth providers to set up.`,
    '',
    'Supported stacks: plain HTML/JS/CSS, Vite, Next.js (static export), Astro, SvelteKit, React/Vue/Phaser/Three.js/PixiJS, Godot 4 (Web export), and Unity WebGL.',
    '',
    'Standard workflow:',
    '  0. xcore_init      — (for a brand-new game) scaffolds a ready-to-host HTML5 game starter with relative paths, fullscreen, sign-in, and optional D1 DB / multiplayer.',
    '  1. xcore_adopt     — inspects an existing game folder, writes gamesfun.json → page, and lists anything to fix (root paths, external scripts/fonts, server-side rendering).',
    '  2. xcore_add       — adds zero-infra features: signin (player auth, saves, leaderboards), database (D1 SQLite + GamesFun.db), multiplayer (real-time WebSocket rooms), rpc, or vouchers.',
    '  3. xcore_check     — builds and tests the game in a real headless browser (desktop, phone, framed as xgames.fun plays it) and catches console/CSP/path errors.',
    '  4. xcore_card      — generates the 960x960 square & 1200x628 wide share preview card (assets/card.jpg).',
    '  5. xcore_review    — checks server & economy code for payout, auth, and secret custody mistakes before launch.',
    '  6. xcore_publish   — publishes to xgames.fun (draft or unlisted link). First publish returns a confirmation code for the user to approve before creating a new game.',
    '  7. xcore_domain / xcore_embed / xcore_secrets / xcore_db / xcore_files / xcore_plan — manage live custom domains, embeds, secret names, database, files, and plans.',
    '',
    'For local testing with live reload, simulated sign-in, local D1, rooms, and files: run `xcore dev` in a terminal.',
    'For first-time login: the human signs in once in a terminal with `xcore login` (opens browser; never paste passwords or tokens into chat).',
    'Call xcore_guide with a topic (hosting, backend, signin, database, multiplayer, economy, publish) for focused details.',
  ].join('\n'),

  hosting: [
    'Hosting rules on xgames.fun:',
    '- Games are served as static files (plus optional Cloudflare Worker in server/) inside a strict CSP sandbox.',
    '- Use relative paths (./assets/..., ./api/...) everywhere — never leading-slash /assets/... or /api/..., because Studio preview and xcore dev serve games under a subpath (/game/).',
    '- No external CDN scripts, stylesheets, or Google Fonts: bundle packages or vendor files locally into the game folder.',
    '- Use hash routing (createHashRouter / hashMode) instead of path-based routing.',
    '- Up to 3,000 files and 100 MB total (100 MB per file).',
    '- If the game calls an external API you already run, call xcore_backend_custom to allowlist its origins in backend.json (up to 8 origins).',
  ].join('\n'),

  signin: [
    'Built-in sign-in, cloud saves, and leaderboards (`xcore_add` with feature="signin"):',
    '- Adds gamesfun.js (or Godot autoload / Unity WebGL plugin) and loads it in index.html.',
    '- Zero API keys, zero OAuth setup: xgames.fun handles X, Google, and Solana wallet sign-in.',
    '- Key page APIs:',
    '    const gf = GamesFun.connect();',
    '    const player = await gf.player();            // current player or null',
    '    await gf.signIn();                           // opens sign-in flow',
    '    await gf.saves.put("progress", { level: 3 });',
    '    const { data } = await gf.saves.get("progress");',
    '    await gf.scores.submit("high", 1250);',
    '    const top = await gf.scores.top("high", { limit: 10 });',
    '- Guests get local browser saves automatically (gf.saves.guest.*).',
  ].join('\n'),

  database: [
    'Zero-setup SQLite D1 database (`xcore_add` with feature="database"):',
    '- Without server/: xcore provides a stock server automatically! Use GamesFun.db (get/put/add/list/delete) from the page under collection rules in gamesfun.json → database.collections (default: each player reads/writes only their own documents).',
    '- With server/: writes server/gf-db.js and server/migrations/0001_init.sql. Migrations are append-only SQL files applied automatically on publish and in `xcore dev`.',
    '- Inspect or query locally or live with xcore_db (read-only by default; live writes require two-step human confirmation).',
  ].join('\n'),

  multiplayer: [
    'Real-time multiplayer rooms (`xcore_add` with feature="multiplayer"):',
    '- Adds server/rooms.js (Durable Object with WebSocket hibernation) and wires it into server/index.js and gamesfun.json.',
    '- Page API: const room = GamesFun.rooms.join(code); room.send({ ... }); room.on("message", ...);',
    '- Verified player identities arrive on the server via env.GF.verifyPlayer(token).',
    '- Works locally in `xcore dev` and scales automatically on publish — no separate WebSocket host needed.',
  ].join('\n'),

  backend: [
    'Game server (server/index.js) & custom external backends:',
    '- Built-in server: Cloudflare Worker + Durable Objects + D1 SQLite + R2 project files (env.GF.files) + secrets (env.<NAME>), deployed automatically with `xcore_publish`.',
    '- Call your own server routes from the page using relative paths: fetch("./api/...") or GamesFun.db / GamesFun.rooms.',
    '- Server secrets: locally in .dev.vars (gitignored); live via `xcore secret set <NAME>` in a terminal (never commit secrets or pass them through chat).',
    '- External backend you already run: call xcore_backend_custom with url and optional extra origins to write backend.json.',
  ].join('\n'),

  economy: [
    'Optional Solana economies (shops, loot boxes, raffles, crafting, staking, NFT/token rewards):',
    '- Powered by @xgamesfun/solana (loot — one shared Solana program; no Rust/Anchor contract to write).',
    '- If the `xsolana` MCP server is connected, design and check the spec with xsolana_* tools; otherwise run `xcore loot` commands.',
    '- Wire the economy into the game with `xcore loot add` (writes gf/loot/ and links GamesFun.loot.app()).',
    '- For server-signed reward payouts, call `xcore_add` with feature="vouchers" and run `xcore_review` before going live.',
    '- To use a dedicated Solana RPC instead of the shared relay, call `xcore_add` with feature="rpc".',
  ].join('\n'),

  publish: [
    'Publishing & live controls:',
    '- Check sign-in and link status first with xcore_status.',
    '- If not signed in, ask the user to run `xcore login` in their terminal.',
    '- Run xcore_check (and xcore_card if no assets/card.jpg exists) before publishing.',
    "- Call xcore_publish: on a folder's first publish (or with asNew=true), it returns planned=true with an 8-character code and the account/game/slot summary. Show that summary to the user and only call xcore_publish again with confirmCode after they say yes.",
    "- Unlisted link is returned immediately on publish. Making a game public on xgames.fun, unpublishing, or pausing happens in the user's xgames.fun console.",
  ].join('\n'),
};

const dirProp = {
  type: 'string',
  description: "Path to the game's folder (relative to working directory or absolute). Defaults to '.'.",
};

const confirmProp = {
  type: 'string',
  description:
    'One-time 8-hex-character confirmation code from the planned response. Only pass this AFTER showing the plan to the human user and getting their explicit approval.',
};

async function requireDir(dir, ctx) {
  return resolveGame(resolveDir(dir, ctx));
}

const escapeHtml = s =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function starterFiles({ title, template, signin, multiplayer }) {
  const safeTitle = escapeHtml(title);
  const style = [
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    'html, body { width: 100%; height: 100%; overflow: hidden; background: #0d1117; color: #f0f6fc; font-family: system-ui, -apple-system, sans-serif; touch-action: none; user-select: none; }',
    '#hud { position: fixed; top: 12px; left: 12px; right: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; z-index: 2; pointer-events: none; }',
    '#hud .group { display: flex; gap: 8px; align-items: center; pointer-events: auto; }',
    'button { background: #1f6feb; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; font-size: 14px; }',
    'button.secondary { background: rgba(255,255,255,0.12); }',
    'canvas { display: block; width: 100%; height: 100%; }',
    '#panel { position: fixed; inset: 0; display: grid; place-items: center; text-align: center; padding: 24px; }',
    '#panel .card { background: rgba(22, 27, 34, 0.92); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 24px 28px; max-width: 360px; width: 100%; display: grid; gap: 14px; }',
    '',
  ].join('\n');

  if (template === 'minimal') {
    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${safeTitle}</title>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    <div id="panel">
      <div class="card">
        <h1>${safeTitle}</h1>
        <p id="status">Score: <strong id="score">0</strong></p>
        <button id="play" type="button">Tap to score</button>
        <button id="fs" class="secondary" type="button">Fullscreen</button>
      </div>
    </div>
    <script type="module" src="./game.js"></script>
  </body>
</html>
`;
    const js = `${signin ? 'const gf = globalThis.GamesFun ? globalThis.GamesFun.connect() : null;\n' : ''}let score = 0;
const scoreEl = document.getElementById('score');
document.getElementById('play').addEventListener('click', () => {
  score += 1;
  scoreEl.textContent = String(score);
${signin ? "  gf?.scores?.submit('high', score).catch(() => {});\n" : ''}});
document.getElementById('fs').addEventListener('click', () => {
  if (globalThis.GamesFun?.fullscreen) globalThis.GamesFun.fullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});
`;
    return { 'index.html': html, 'style.css': style, 'game.js': js };
  }

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>${safeTitle}</title>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    <div id="hud">
      <div class="group">
        <strong>${safeTitle}</strong>
        <span id="score">Score: 0</span>
        ${multiplayer ? '<span id="room-status">Offline</span>' : ''}
      </div>
      <div class="group">
        ${signin ? '<button id="signin" class="secondary" type="button">Sign in</button>' : ''}
        <button id="fs" class="secondary" type="button">Fullscreen</button>
      </div>
    </div>
    <canvas id="game"></canvas>
    <script type="module" src="./game.js"></script>
  </body>
</html>
`;
  const js = `// Starter game scaffolded by xcore_init: relative paths only, responsive canvas, zero external CDNs.
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const scoreEl = document.getElementById('score');
${signin ? 'const gf = globalThis.GamesFun ? globalThis.GamesFun.connect() : null;\n' : ''}${
    multiplayer
      ? `const roomEl = document.getElementById('room-status');
let room = null;
`
      : ''
  }
let width = 0;
let height = 0;
let score = 0;
const target = { x: 0.5, y: 0.5, r: 34 };

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  width = window.innerWidth;
  height = window.innerHeight;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

function draw() {
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, width, height);
  const tx = target.x * width;
  const ty = target.y * height;
  ctx.beginPath();
  ctx.arc(tx, ty, target.r, 0, Math.PI * 2);
  ctx.fillStyle = '#58a6ff';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

canvas.addEventListener('pointerdown', e => {
  const dx = e.clientX - target.x * width;
  const dy = e.clientY - target.y * height;
  if (Math.hypot(dx, dy) <= target.r + 12) {
    score += 1;
    scoreEl.textContent = \`Score: \${score}\`;
    target.x = 0.15 + Math.random() * 0.7;
    target.y = 0.2 + Math.random() * 0.65;
${signin ? "    gf?.scores?.submit('high', score).catch(() => {});\n" : ''}${multiplayer ? '    room?.send({ type: "hit", score, x: target.x, y: target.y });\n' : ''}  }
});

document.getElementById('fs').addEventListener('click', () => {
  if (globalThis.GamesFun?.fullscreen) globalThis.GamesFun.fullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});
${
  signin
    ? `
const signinBtn = document.getElementById('signin');
if (gf && signinBtn) {
  gf.player().then(p => {
    if (p) signinBtn.textContent = p.name || p.handle || 'Signed in';
  });
  signinBtn.addEventListener('click', () => gf.signIn());
}
`
    : ''
}${
    multiplayer
      ? `
if (globalThis.GamesFun?.rooms && roomEl) {
  room = globalThis.GamesFun.rooms.join('lobby');
  room.on('open', () => (roomEl.textContent = 'Room: lobby'));
  room.on('close', () => (roomEl.textContent = 'Offline'));
}
`
      : ''
  }`;
  return { 'index.html': html, 'style.css': style, 'game.js': js };
}

export const tools = [
  {
    name: 'xcore_guide',
    title: 'xcore hosting & backend guide',
    description:
      'Read the quick-start guide for hosting web/Vite/Next/Astro/Godot/Unity games on xgames.fun with built-in sign-in, cloud saves, leaderboards, SQLite D1 database, real-time multiplayer rooms, and Solana economies.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        topic: {
          type: 'string',
          enum: Object.keys(GUIDE_TOPICS),
          description: 'Topic to read (default: overview).',
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(input) {
      const topic = input.topic ?? 'overview';
      const text = GUIDE_TOPICS[topic];
      return {
        text,
        topic,
        topics: Object.keys(GUIDE_TOPICS),
        version: PACKAGE_VERSION,
      };
    },
  },

  {
    name: 'xcore_init',
    title: 'Scaffold a new ready-to-host web game starter',
    description:
      'Create a clean, mobile-friendly HTML5 starter game in a new or empty folder (relative paths, fullscreen button, zero external CDNs), adopt it into gamesfun.json, and optionally wire sign-in, D1 SQLite database, and multiplayer rooms in one step. Never overwrites an existing index.html.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        title: { type: 'string', description: 'Game title for <title> and gamesfun.json (defaults to folder name).' },
        template: {
          type: 'string',
          enum: ['canvas', 'minimal', 'multiplayer'],
          description: 'Starter template: canvas (default), minimal, or multiplayer (includes rooms + sign-in).',
        },
        signin: {
          type: 'boolean',
          description: 'Wire gamesfun.js for player sign-in, saves, and leaderboards. Default: true.',
        },
        database: {
          type: 'boolean',
          description: 'Provision a persistent D1 SQLite database (gamesfun.json → database). Default: false.',
        },
        multiplayer: {
          type: 'boolean',
          description:
            'Add real-time WebSocket multiplayer rooms (server/rooms.js). Default: false (true for template="multiplayer").',
        },
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    async handler(input, ctx) {
      const dir = resolveDir(input.dir, ctx);
      const indexHtml = path.join(dir, 'index.html');
      if (existsSync(indexHtml)) {
        return {
          isError: true,
          code: 'already-exists',
          text: `${shown(dir)} already has an index.html. Use xcore_adopt on an existing game instead of xcore_init.`,
        };
      }
      const template = input.template ?? 'canvas';
      const multiplayer = Boolean(input.multiplayer || template === 'multiplayer');
      const database = Boolean(input.database);
      const signin = input.signin !== false || multiplayer || database;
      const title =
        (input.title && input.title.trim()) ||
        path
          .basename(dir)
          .replace(/[-_]+/g, ' ')
          .replace(/\b\w/g, c => c.toUpperCase()) ||
        'My Game';

      await mkdir(dir, { recursive: true });
      const files = starterFiles({ title, template, signin, multiplayer });
      const written = [];
      for (const [name, content] of Object.entries(files)) {
        await writeFile(path.join(dir, name), content);
        written.push(name);
      }
      const adopted = await adopt(dir);
      const added = [];
      if (signin) {
        const r = await addSignin(dir);
        added.push({ feature: 'signin', written: r.written });
      }
      if (database) {
        const r = await addDatabase(dir);
        added.push({ feature: 'database', written: r.written });
      }
      if (multiplayer) {
        const r = await addMultiplayer(dir);
        added.push({ feature: 'multiplayer', written: r.written });
      }
      const lines = [
        `Scaffolded "${title}" (${template} starter) in ${shown(dir)}.`,
        `Files written: ${written.join(', ')}, gamesfun.json`,
        ...(added.length ? [`Features wired: ${added.map(a => a.feature).join(', ')}`] : []),
        '',
        'Next: customize game.js/index.html, run xcore_check (or `xcore dev`), generate a preview card with xcore_card, then publish with xcore_publish.',
      ];
      return {
        text: lines.join('\n'),
        ok: true,
        dir: shown(dir),
        title,
        template,
        written,
        added,
        adoptOk: adopted.ok,
      };
    },
  },

  {
    name: 'xcore_adopt',
    title: 'Adopt a game folder for xgames.fun',
    description:
      'Inspect a game folder (HTML5, Vite, Next.js, Astro, Godot, Unity, etc.), write gamesfun.json → page, and report anything that needs fixing before hosting (root paths, external scripts/fonts, server routes, routers, size limits).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        build: { type: 'string', description: 'Override the build command (e.g. "npm run build").' },
        out: { type: 'string', description: 'Override the built output folder (e.g. "dist").' },
        static: {
          type: 'string',
          description: 'Override the static/public folder copied into the build (e.g. "public").',
        },
        noBuild: { type: 'boolean', description: 'Inspect existing built output without running the build command.' },
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    async handler(input, ctx) {
      const dir = resolveDir(input.dir, ctx);
      const r = await adopt(dir, {
        build: input.build ?? null,
        out: input.out ?? null,
        static: input.static ?? null,
        noBuild: Boolean(input.noBuild),
      });
      const text = reportLines(r).join('\n');
      const state = r.refused?.length ? 'refused' : r.fix?.length ? 'fix' : 'ready';
      return {
        text,
        isError: !r.ok && r.refused?.length > 0,
        ok: r.ok,
        state,
        dir: shown(dir),
        shape: r.shape,
        page: r.page,
        wrote: r.wrote,
        refused: r.refused,
        fix: r.fix,
        warn: r.warn,
        next: r.next,
      };
    },
  },

  {
    name: 'xcore_add',
    title: 'Add built-in backend features to a game',
    description:
      'Add zero-setup hosting features to a game folder: signin (X/Google/wallet auth, cloud saves, leaderboards), database (D1 SQLite + GamesFun.db), multiplayer (real-time WebSocket rooms), rpc (dedicated Solana RPC proxy), or vouchers (server-signed economy rewards). Safe to run again to update.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['feature'],
      properties: {
        feature: {
          type: 'string',
          enum: ['signin', 'database', 'multiplayer', 'rpc', 'vouchers'],
          description: 'Built-in capability to add to the game.',
        },
        dir: dirProp,
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    async handler(input, ctx) {
      const dir = resolveDir(input.dir, ctx);
      const runners = {
        signin: addSignin,
        database: addDatabase,
        multiplayer: addMultiplayer,
        rpc: addRpc,
        vouchers: addVouchers,
      };
      const r = await runners[input.feature](dir);
      const lines = [
        r.written?.length
          ? `Added ${input.feature} in ${shown(dir)}:\n${r.written.map(w => `  - ${w}`).join('\n')}`
          : `${shown(dir)} already has ${input.feature} up to date.`,
        ...(r.steps?.length ? ['', 'Next steps:', ...r.steps.map(s => `  - ${s}`)] : []),
      ];
      return {
        text: lines.join('\n'),
        ok: true,
        feature: input.feature,
        dir: shown(dir),
        ...r,
      };
    },
  },

  {
    name: 'xcore_backend_custom',
    title: 'Allowlist a custom external backend',
    description:
      'Configure backend.json so the hosted game page is allowed by CSP to call an external HTTPS/WSS backend you already run (automatically includes its wss:// counterpart).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, description: 'Public https:// URL of your external backend.' },
        origins: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional https:// or wss:// origins the page needs to reach (up to 8 total).',
        },
        dir: dirProp,
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const roots = pageRoots(dir);
      if (roots.brought && roots.build && !roots.static) {
        return {
          isError: true,
          code: 'no-static',
          text: `${shown(dir)} has a build and no static folder is recorded. Call xcore_adopt with static (e.g. "public") first so backend.json is copied into the build.`,
        };
      }
      let main;
      try {
        main = new URL(input.url).origin;
      } catch {
        return { isError: true, code: 'bad-url', text: `url "${input.url}" is not a valid https:// URL.` };
      }
      const home = roots.brought && roots.static ? roots.static : dir;
      const file = path.join(home, BACKEND_FILE);
      const before = readOwnJson(file, shown(file));
      if (existsSync(file) && (before === null || typeof before !== 'object' || Array.isArray(before))) {
        return {
          isError: true,
          code: 'not-json',
          text: `${shown(file)} is not a JSON object; fix or remove it first.`,
        };
      }
      const withTwin = o => [o, ...(o.startsWith('https:') ? [o.replace(/^https:/, 'wss:')] : [])];
      let was = [];
      try {
        if (typeof before?.url === 'string') was = withTwin(new URL(before.url).origin);
      } catch {
        /* ignore malformed old url */
      }
      const had = Array.isArray(before?.origins)
        ? before.origins.filter(o => typeof o === 'string' && !was.includes(o))
        : [];
      const asked = [...new Set([...withTwin(main), ...(input.origins ?? [])])];
      const config = {
        ...(before ?? {}),
        version: 1,
        provider: 'custom',
        url: input.url,
        origins: [...new Set([...asked, ...had])],
      };
      const checked = backendOrigins(config, { own: ownOrigins(studioOrigin()) });
      if (checked.problems.length) {
        return {
          isError: true,
          code: 'invalid-origins',
          problems: checked.problems,
          text: `backend.json would be refused:\n- ${checked.problems.join('\n- ')}`,
        };
      }
      config.origins = checked.origins;
      await mkdir(home, { recursive: true });
      await writeFile(file, JSON.stringify(config, null, 2) + '\n');
      return {
        text: `Wrote ${shown(file)}. Allowed origins: ${config.origins.join(', ')}.`,
        ok: true,
        file: shown(file),
        ...config,
      };
    },
  },

  {
    name: 'xcore_status',
    title: 'Check sign-in, publish status, and offline preflight',
    description:
      'Get a complete snapshot of xgames.fun sign-in status, whether this game folder is published (and its live URL/version), stale client check, and optional offline preflight summary.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        includeCheck: {
          type: 'boolean',
          description: 'Include offline preflight checks (files, secrets, server bundle, card status). Default: true.',
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    async handler(input, ctx) {
      const origin = studioOrigin();
      const env = ctx?.env ?? process.env;
      const { token: _t, words: signInWords, ...signIn } = await signInState(origin, { env });
      const reach = signIn.state === 'signed-in' ? await currentReach(origin, { env }).catch(() => null) : null;
      const dir = resolveDir(input.dir, ctx);
      const hasDir = existsSync(dir);
      let status = null;
      let stale = [];
      let check = null;
      if (hasDir) {
        status = await publishStatus(dir, { origin, env }).catch(e => ({ error: e.message }));
        stale = await staleClient(dir).catch(() => []);
        if (input.includeCheck !== false) {
          const p = await preflight(dir, { origin }).catch(() => null);
          if (p) check = checkSummary(p);
        }
      }
      const lines = [
        `Studio: ${origin}`,
        `Sign-in: ${signInWords}${signIn.state !== 'signed-in' ? ` (run: ${CMD} login)` : ''}`,
      ];
      if (reach) {
        lines.push(`Reach: ${reach.scope === 'account' ? 'whole account' : `${reach.games?.length ?? 0} game(s)`}`);
      }
      if (status && !status.error) {
        lines.push(
          `Game folder (${shown(dir)}): link=${status.link}${status.known?.url ? ` (${status.known.url})` : ''}`,
        );
      } else if (status?.error) {
        lines.push(`Game folder (${shown(dir)}): ${status.error}`);
      }
      if (stale.length) lines.push(`Stale client files: ${stale.join(', ')} (run xcore_add with feature="signin")`);
      if (check) {
        lines.push(
          `Offline check: ${check.ok ? 'PASS' : 'NEEDS FIX'} (${check.files} files, ${Math.round((check.bytes ?? 0) / 1024)} KB)`,
        );
      }
      return {
        text: lines.join('\n'),
        ok: true,
        studio: origin,
        signIn,
        reach,
        dir: shown(dir),
        status,
        staleClient: stale,
        ...(check ? { check } : {}),
      };
    },
  },

  {
    name: 'xcore_check',
    title: 'Check a game locally before publishing',
    description:
      'Run publish checks on a game folder. By default runs the full headless browser check (desktop, phone, framed as xgames.fun plays it, capturing screenshots and catching runtime/CSP/path errors). Set offlineOnly=true for a fast static preflight (files, secrets, backend origins, server bundle, preview card).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        offlineOnly: {
          type: 'boolean',
          description: 'Run fast offline preflight only (no browser launch). Default: false.',
        },
        noBuild: { type: 'boolean', description: 'Skip running the build script and check existing output.' },
        port: {
          type: 'integer',
          minimum: 0,
          maximum: 65535,
          description: 'Port for the local check server (default: free port).',
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const origin = studioOrigin();
      if (input.offlineOnly) {
        const p = await preflight(dir, { origin });
        const summary = checkSummary(p);
        const issues = [...p.problems, p.secrets, p.names].filter(Boolean);
        const text = summary.ok
          ? `Offline check PASSED for ${shown(dir)} (${summary.files} files, ${Math.round(summary.bytes / 1024)} KB).${summary.card ? ` Card: ${summary.card.status}.` : ''}`
          : `Offline check FAILED for ${shown(dir)}:\n${issues.map(i => `  - ${i}`).join('\n')}`;
        return { text, isError: !summary.ok, ...summary, problems: p.problems, secrets: p.secrets, names: p.names };
      }
      const { pageVerify } = await import('../check.mjs');
      const report = await pageVerify(dir, {
        noBuild: Boolean(input.noBuild),
        port: input.port ?? 0,
      });
      const failed = (report.checks ?? []).filter(c => !c.pass);
      const lines = [
        `Browser check ${report.pass ? 'PASSED' : 'FAILED'} for ${shown(dir)} (${(report.checks ?? []).filter(c => c.pass).length}/${(report.checks ?? []).length} checks passed).`,
      ];
      if (failed.length) {
        lines.push('Failed checks:');
        for (const c of failed) lines.push(`  - ${c.name}: ${c.detail ?? c.error ?? 'failed'}`);
      }
      if (report.warnings?.length) {
        lines.push('Warnings:');
        for (const w of report.warnings) lines.push(`  - ${w}`);
      }
      if (report.out) lines.push(`Evidence & screenshots: ${shown(report.out)}`);
      return {
        text: lines.join('\n'),
        isError: !report.pass,
        ok: report.pass,
        ...report,
      };
    },
  },

  {
    name: 'xcore_card',
    title: 'Generate share preview card (assets/card.jpg)',
    description:
      'Generate the game preview card (assets/card.jpg, 960x960) and wide preview (.gamesfun/card-wide.png, 1200x628) by screenshotting the running game or cropping a supplied image.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        from: { type: 'string', description: 'Path to an existing PNG/JPEG/WebP image to crop into assets/card.jpg.' },
        noBuild: { type: 'boolean', description: 'Skip running the build script before screenshotting.' },
        wait: {
          type: 'integer',
          minimum: 0,
          maximum: 30000,
          description: 'Milliseconds to wait after page load before screenshot.',
        },
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const { makeCard } = await import('../card.mjs');
      const r = await makeCard(dir, {
        from: input.from ? path.resolve(ctx?.cwd ?? process.cwd(), input.from) : null,
        noBuild: Boolean(input.noBuild),
        ...(input.wait !== undefined ? { wait: input.wait } : {}),
      });
      const text = `Wrote ${shown(r.file)} (${r.width}x${r.height}, ${Math.round(r.bytes / 1024)} KB)${r.widePreview ? ` and wide preview ${shown(r.widePreview)}` : ''}.`;
      return { text, ok: true, ...r };
    },
  },

  {
    name: 'xcore_review',
    title: 'Review server and economy code before launch',
    description:
      "Run xcore's pattern-based security and payout review on server/ and economy files: detects leaked keys, unauthenticated routes, trust/payout ceilings, and optionally probes the live game URL as an unauthenticated caller.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        live: {
          type: 'string',
          description: 'Optional live URL (or "auto" to use the folder\'s last published link) to probe as a stranger.',
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      let base = null;
      let liveWhy = 'not asked for';
      if (input.live === 'auto') {
        const known = (await readLinks(dir))[studioOrigin()];
        base = known?.gameUrl ?? null;
        if (!base) liveWhy = `${shown(dir)} has no published link yet`;
      } else if (input.live) {
        try {
          base = new URL(input.live).href;
        } catch {
          return { isError: true, code: 'bad-url', text: `live must be a valid http(s) URL or "auto".` };
        }
      }
      const { reviewGame } = await import('../review.mjs');
      const r = await reviewGame(dir, { live: base, liveWhy });
      const lines = [
        `Review verdict: ${r.verdict} (${r.counts.high} high, ${r.counts.medium} medium, ${r.counts.low} low, ${r.counts.info} info).`,
      ];
      for (const f of r.findings.filter(x => x.severity === 'high' || x.severity === 'medium')) {
        lines.push(`  [${f.severity.toUpperCase()}] ${f.id}${f.route ? ` (${f.route})` : ''}: ${f.message}`);
        if (f.fix) lines.push(`    fix: ${f.fix}`);
      }
      if (r.ask?.length) {
        lines.push('Questions for the human to decide:');
        for (const a of r.ask) lines.push(`  ? ${String(a.text ?? a).replace(/^\?\s*/, '')}`);
      }
      if (r.outDir) lines.push(`Full report: ${shown(r.outDir)}/review.md`);
      return {
        text: lines.join('\n'),
        isError: r.verdict === 'FAIL',
        ok: r.verdict === 'PASS',
        verdict: r.verdict,
        counts: r.counts,
        findings: r.findings,
        ask: r.ask,
        tell: r.tell,
        tradeoffs: r.tradeoffs,
        outDir: r.outDir ? shown(r.outDir) : null,
      };
    },
  },

  {
    name: 'xcore_publish',
    title: 'Publish a game to xgames.fun',
    description:
      "Publish a game folder (static files + optional server/, D1 migrations, and economy) to xgames.fun. On a folder's first publish (or asNew=true), returns planned=true with a one-time confirmation code and account/game/slot details — show that to the human and only call again with confirmCode once they say yes.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        draft: { type: 'boolean', description: 'Publish as a private draft (no public link). Default: false.' },
        asNew: {
          type: 'boolean',
          description: "Create a brand-new game instead of updating this folder's existing game.",
        },
        title: { type: 'string', description: 'Override the game title shown on xgames.fun.' },
        noCard: { type: 'boolean', description: 'Publish without requiring assets/card.jpg.' },
        confirmCode: confirmProp,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const origin = studioOrigin();
      const env = ctx?.env ?? process.env;
      const first = await firstPublish(dir, {
        origin,
        newGame: Boolean(input.asNew),
        title: input.title ?? null,
        env,
      });
      if (first?.full) {
        return { isError: true, code: first.full.code ?? 'game-cap', text: first.full.message };
      }
      if (first) {
        const change = { change: first.code, bind: null };
        if (!input.confirmCode) {
          const code = issueCode(change, { env });
          const text = [
            `This creates a new game on ${first.plan.studio}:`,
            `  account: ${first.plan.account}`,
            `  game:    "${first.plan.game}" (from folder ${first.plan.folder})`,
            `  ${first.plan.tier === 'creator' ? 'plan:' : 'slot:'}    ${first.plan.slot}`,
            '',
            `Nothing was published yet. Show this summary to the user and ask for confirmation. Once they say yes, call xcore_publish again with confirmCode="${code}".`,
          ].join('\n');
          return { text, ok: true, planned: true, code, plan: first.plan };
        }
        if (!takeCode(input.confirmCode, change, { env, keep: true })) {
          return { isError: true, code: 'code', text: wrongCode().message };
        }
      }
      const r = await publishGame(dir, {
        origin,
        env,
        draft: Boolean(input.draft),
        newGame: Boolean(input.asNew),
        title: input.title ?? first?.plan.game ?? null,
        card: !input.noCard,
        ...(first && input.confirmCode ? { onMade: () => spentFirstPublish(first, input.confirmCode) } : {}),
        progress: () => {},
      });
      const text = r.url
        ? `Published "${r.title ?? shown(dir)}" (version ${r.version})!\nUnlisted play link: ${r.url}${r.gameUrl ? `\nDirect game URL: ${r.gameUrl}` : ''}`
        : r.kept
          ? `Version ${r.version} was kept on xgames.fun but did not go live: ${r.kept.why ?? 'see details'}.`
          : `Saved private draft (version ${r.version}) on ${origin}.`;
      return { text, ok: Boolean(r.url || input.draft), ...r };
    },
  },

  {
    name: 'xcore_plan',
    title: 'Inspect xgames.fun plan, limits, and usage',
    description:
      'Show your xgames.fun account tier, game slots, monthly usage, and limits (set all=true for account overview, or pass dir for a specific published game).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        all: { type: 'boolean', description: 'Show the whole account overview instead of one game. Default: false.' },
        verbose: { type: 'boolean', description: 'Include per-unit overage prices.' },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    async handler(input, ctx) {
      const { accountPlan, describeAccount, describeGame, gamePlan } = await import('../publish/plans.mjs');
      const env = ctx?.env ?? process.env;
      const origin = studioOrigin();
      const verbose = Boolean(input.verbose);
      if (input.all) {
        const r = await accountPlan({ origin, env });
        return { text: describeAccount(r, { verbose }), ok: true, ...r };
      }
      const dir = await requireDir(input.dir, ctx);
      const r = await gamePlan(dir, { origin, env });
      const pool = r?.account ? await accountPlan({ origin, env }).catch(() => null) : null;
      return { text: describeGame(r, { pool, verbose }), ok: true, ...r };
    },
  },

  {
    name: 'xcore_db',
    title: 'Inspect, query, or export the game SQLite D1 database',
    description:
      "Work with the game's D1 SQLite database locally (default) or live on xgames.fun (live=true). Supports info, query (read-only by default; live writes require two-step human confirmCode), and export.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['info', 'query', 'export'], description: 'Database operation.' },
        dir: dirProp,
        sql: { type: 'string', description: 'SQL statement (required for action="query").' },
        live: {
          type: 'boolean',
          description: 'Target the live database on xgames.fun instead of local dev D1. Default: false.',
        },
        write: {
          type: 'boolean',
          description: 'Allow a write statement (INSERT/UPDATE/DELETE/DDL). On live=true, requires confirmCode.',
        },
        out: { type: 'string', description: 'Optional output file path for action="export".' },
        confirmCode: confirmProp,
      },
    },
    annotations: { openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const env = ctx?.env ?? process.env;
      const origin = studioOrigin();
      const live = Boolean(input.live);
      const { dbExport, dbInfo, dbQuery, liveChange, queryProblem } = await import('../db.mjs');
      if (input.action === 'info') {
        const r = await dbInfo(dir, { live, origin, env });
        return {
          text: `Database (${live ? 'live' : 'local'}): binding=${r.binding ?? 'DB'}, migrations=${r.migrations?.length ?? 0}, tables=${r.tables?.length ?? 0}.`,
          ok: true,
          ...r,
        };
      }
      if (input.action === 'export') {
        const out = input.out ? path.resolve(ctx?.cwd ?? process.cwd(), input.out) : null;
        const r = await dbExport(dir, { live, out, origin, env });
        return { text: `Exported ${live ? 'live' : 'local'} database to ${shown(r.file)} (${r.bytes} bytes).`, ...r };
      }
      if (!input.sql) return { isError: true, code: 'missing-sql', text: 'action="query" requires sql.' };
      const write = Boolean(input.write);
      const bad = queryProblem(input.sql, { write });
      if (bad) return { isError: true, code: 'bad-sql', text: bad };
      if (live && write) {
        const plan = await liveChange(dir, 'write', { sql: input.sql }, { origin, env });
        const change = { change: Object.values(plan), bind: null };
        if (!input.confirmCode) {
          const code = issueCode(change, { env });
          return {
            ok: true,
            planned: true,
            code,
            plan,
            text: `This writes directly to the LIVE database of ${shown(dir)} (game ${plan.game}):\n  SQL: ${input.sql}\n\nNothing was changed. Show this to the user and only call xcore_db again with confirmCode="${code}" after they approve.`,
          };
        }
        if (!takeCode(input.confirmCode, change, { env, keep: true })) {
          return { isError: true, code: 'code', text: wrongCode().message };
        }
        const r = await dbQuery(dir, input.sql, { live: true, write: true, origin, env });
        spendCode(input.confirmCode, { plan, env });
        return { text: `Executed live SQL write (${r.results?.length ?? 0} row(s) returned).`, ok: true, ...r };
      }
      const r = await dbQuery(dir, input.sql, { live, write, origin, env });
      return {
        text: `Query returned ${r.results?.length ?? 0} row(s).`,
        ok: true,
        ...r,
      };
    },
  },

  {
    name: 'xcore_files',
    title: 'Manage game project files (env.GF.files)',
    description:
      'List, check usage, download, upload, or delete project files stored in env.GF.files (local by default, or live=true on xgames.fun). Live overwrites and deletions require two-step human confirmCode.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'usage', 'get', 'put', 'remove'], description: 'Files operation.' },
        dir: dirProp,
        path: {
          type: 'string',
          description:
            'Remote/stored file path (e.g. "levels/1.json"). Required for get/remove, optional target for put.',
        },
        file: { type: 'string', description: 'Local source file path (required for action="put").' },
        out: { type: 'string', description: 'Local output file path (optional for action="get").' },
        prefix: { type: 'string', description: 'Optional path prefix filter for action="list".' },
        public: {
          type: 'boolean',
          description: 'Serve publicly on the files CDN origin (for action="put"). Default: false.',
        },
        type: { type: 'string', description: 'Explicit MIME type for action="put".' },
        live: {
          type: 'boolean',
          description: 'Target live xgames.fun storage instead of local dev files. Default: false.',
        },
        confirmCode: confirmProp,
      },
    },
    annotations: { openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const env = ctx?.env ?? process.env;
      const origin = studioOrigin();
      const live = Boolean(input.live);
      const { filesGet, filesList, filesPut, filesRemove, filesUsage, liveFile, putOf } = await import('../files.mjs');
      if (input.action === 'list') {
        const r = await filesList(dir, { live, prefix: input.prefix ?? '', origin, env });
        return { text: `Found ${r.files?.length ?? 0} file(s) (${live ? 'live' : 'local'}).`, ok: true, ...r };
      }
      if (input.action === 'usage') {
        const r = await filesUsage(dir, { live, origin, env });
        return {
          text: `Storage usage (${live ? 'live' : 'local'}): ${r.bytes ?? 0} bytes across ${r.count ?? 0} file(s).`,
          ok: true,
          ...r,
        };
      }
      if (input.action === 'get') {
        if (!input.path) return { isError: true, code: 'missing-path', text: 'action="get" requires path.' };
        const out = input.out ? path.resolve(ctx?.cwd ?? process.cwd(), input.out) : null;
        const r = await filesGet(dir, input.path, { live, out, origin, env });
        return {
          text: `Downloaded ${input.path}${r.file ? ` to ${shown(r.file)}` : ''} (${r.bytes ?? 0} bytes).`,
          ok: true,
          ...r,
        };
      }
      if (input.action === 'put') {
        if (!input.file) return { isError: true, code: 'missing-file', text: 'action="put" requires file.' };
        const localFile = path.resolve(ctx?.cwd ?? process.cwd(), input.file);
        const dest = input.path ?? path.basename(localFile);
        const checked = await putOf(localFile, dest, { live, type: input.type ?? null });
        if (live) {
          const existing = await liveFile(dir, checked.path, { origin, env });
          if (existing.file) {
            const plan = { action: 'overwrite-file', origin, game: existing.game, path: checked.path, from: localFile };
            const change = { change: Object.values(plan), bind: null };
            if (!input.confirmCode) {
              const code = issueCode(change, { env });
              return {
                ok: true,
                planned: true,
                code,
                plan,
                text: `Live file "${checked.path}" already exists on game ${existing.game} and would be overwritten permanently. Show this to the user and call xcore_files again with confirmCode="${code}" once approved.`,
              };
            }
            if (!takeCode(input.confirmCode, change, { env, keep: true })) {
              return { isError: true, code: 'code', text: wrongCode().message };
            }
            const r = await filesPut(dir, localFile, checked.path, {
              live: true,
              isPublic: Boolean(input.public),
              type: input.type ?? null,
              origin,
              env,
            });
            spendCode(input.confirmCode, { plan, env });
            return { text: `Replaced live file ${r.path} (${r.bytes} bytes).`, ...r };
          }
        }
        const r = await filesPut(dir, localFile, checked.path, {
          live,
          isPublic: Boolean(input.public),
          type: input.type ?? null,
          origin,
          env,
        });
        return { text: `Uploaded ${r.path} (${r.bytes} bytes, ${live ? 'live' : 'local'}).`, ...r };
      }
      if (input.action === 'remove') {
        if (!input.path) return { isError: true, code: 'missing-path', text: 'action="remove" requires path.' };
        if (live) {
          const existing = await liveFile(dir, input.path, { origin, env });
          if (!existing.file)
            return { text: `Live file "${input.path}" does not exist; nothing to delete.`, ok: true, deleted: false };
          const plan = { action: 'delete-file', origin, game: existing.game, path: input.path };
          const change = { change: Object.values(plan), bind: null };
          if (!input.confirmCode) {
            const code = issueCode(change, { env });
            return {
              ok: true,
              planned: true,
              code,
              plan,
              text: `This permanently deletes live file "${input.path}" from game ${existing.game}. Show this to the user and call xcore_files again with confirmCode="${code}" once approved.`,
            };
          }
          if (!takeCode(input.confirmCode, change, { env, keep: true })) {
            return { isError: true, code: 'code', text: wrongCode().message };
          }
          const r = await filesRemove(dir, input.path, { live: true, origin, env });
          spendCode(input.confirmCode, { plan, env });
          return { text: `Deleted live file ${input.path}.`, ...r };
        }
        const r = await filesRemove(dir, input.path, { live: false, origin, env });
        return { text: `Removed local file ${input.path}.`, ...r };
      }
      return { isError: true, code: 'bad-action', text: `Unknown action: ${input.action}` };
    },
  },

  {
    name: 'xcore_domain',
    title: 'Manage custom domains for a published game',
    description:
      'List, add, verify DNS, or remove custom domains (e.g. play.mygame.com) for a published game on xgames.fun. Adding returns the exact DNS records to configure.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'check', 'remove'], description: 'Domain operation.' },
        domain: { type: 'string', description: 'Hostname like "play.mygame.com" (required for add, check, remove).' },
        dir: dirProp,
      },
    },
    annotations: { openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const origin = studioOrigin();
      const env = ctx?.env ?? process.env;
      const { changeDomain, describeDomain, describeSite, gameSite } = await import('../publish/site.mjs');
      if (input.action === 'list') {
        const site = await gameSite(dir, { origin, env });
        return { text: describeSite(site, origin), ok: true, ...site };
      }
      if (!input.domain)
        return { isError: true, code: 'missing-domain', text: `action="${input.action}" requires domain.` };
      const site = await changeDomain(dir, input.action, input.domain, { origin, env });
      const host = input.domain
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .replace(/\/.*$/, '');
      if (input.action === 'remove') {
        return {
          text: `${host} no longer serves the game; its xgames.fun link still does. You can delete its DNS records.`,
          ok: true,
          ...site,
        };
      }
      const d = site.domains?.find(x => x.hostname === host);
      const stale = await staleClient(dir).catch(() => []);
      const lines = [d ? describeDomain(d) : describeSite(site, origin)];
      if (stale.length)
        lines.push(
          `Note: ${stale.join(', ')} is older than this xcore; call xcore_add(feature="signin") and republish so sign-in works on ${host}.`,
        );
      return { text: lines.join('\n'), ok: true, ...(d ? { domain: d } : {}), ...site };
    },
  },

  {
    name: 'xcore_embed',
    title: 'Manage sites allowed to embed a published game',
    description:
      'List, add, or remove website origins allowed to embed your published game in an <iframe>, and get the ready-to-paste iframe HTML snippet.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'Embed allowlist operation.' },
        site: { type: 'string', description: 'Site origin like "https://mygame.com" (required for add/remove).' },
        dir: dirProp,
      },
    },
    annotations: { openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const origin = studioOrigin();
      const env = ctx?.env ?? process.env;
      const { changeEmbed, describeSite, embedSnippet, gameSite, playUrl } = await import('../publish/site.mjs');
      if (input.action === 'list') {
        const site = await gameSite(dir, { origin, env });
        const url = playUrl(site, origin);
        return {
          text: describeSite(site, origin),
          ok: true,
          ...(url ? { snippet: embedSnippet(url) } : {}),
          ...site,
        };
      }
      if (!input.site) return { isError: true, code: 'missing-site', text: `action="${input.action}" requires site.` };
      const r = await changeEmbed(dir, input.site, input.action === 'add', { origin, env });
      const url = playUrl(r.site, origin);
      const snippet = url ? embedSnippet(url) : null;
      const text =
        input.action === 'add'
          ? `${r.changed ? 'Added' : 'Already allowed'} ${r.origin}.${snippet ? `\n\nEmbed HTML:\n${snippet}` : ''}`
          : `${r.changed ? 'Removed' : 'Was not listed:'} ${r.origin}.`;
      return { text, ok: true, changed: r.changed, origin: r.origin, ...(snippet ? { snippet } : {}), ...r.site };
    },
  },

  {
    name: 'xcore_secrets',
    title: 'List configured server secret names (never values)',
    description:
      'List the names of secrets configured locally in .dev.vars and (if published and signed in) live on xgames.fun. Never reads or returns secret values.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: dirProp,
        live: {
          type: 'boolean',
          description: 'Also query live secret names from xgames.fun (default: true if published).',
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    async handler(input, ctx) {
      const dir = await requireDir(input.dir, ctx);
      const origin = studioOrigin();
      const env = ctx?.env ?? process.env;
      const { readDevVars } = await import('../dev/server.mjs');
      const local = await readDevVars(dir);
      const localNames = [...local.names].sort();
      let liveNames = null;
      let liveError = null;
      const known = (await readLinks(dir))[origin];
      if (input.live !== false && known?.projectId) {
        const { listSecrets } = await import('../publish/secrets.mjs');
        try {
          const r = await listSecrets(dir, { origin, env });
          liveNames = [...(r.names ?? [])].sort();
        } catch (e) {
          liveError = e.message;
        }
      }
      const lines = [
        `Local (.dev.vars) secrets (${localNames.length}): ${localNames.length ? localNames.join(', ') : 'none'}`,
        liveNames !== null
          ? `Live (${origin}) secrets (${liveNames.length}): ${liveNames.length ? liveNames.join(', ') : 'none'}`
          : liveError
            ? `Live secrets: unavailable (${liveError})`
            : `Live secrets: not published to ${origin} yet`,
        `To set or rotate a live secret safely (never paste secrets into chat), run in a terminal: ${CMD} secret set <NAME>`,
      ];
      return {
        text: lines.join('\n'),
        ok: true,
        dir: shown(dir),
        local: localNames,
        ...(liveNames !== null ? { live: liveNames } : {}),
        ...(liveError ? { liveError } : {}),
      };
    },
  },
];
