// The xcore MCP server (stdio, newline-delimited JSON-RPC 2.0, zero external dependencies).
// Plug xcore into any MCP-compatible AI system (Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Cline,
// Codex, OpenCode, Antigravity) so agents can adopt, add sign-in/database/multiplayer, verify, generate share cards,
// review, and publish web games to xgames.fun with zero external infrastructure.
//
// stdout is reserved strictly for JSON-RPC frames; all logs go to stderr.
import { PACKAGE_VERSION, tools, validateInput } from './tools.mjs';

export const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const INSTRUCTIONS = [
  `xcore ${PACKAGE_VERSION} hosts web games (HTML5, Vite, Next.js static export, Astro, SvelteKit, Godot 4, Unity WebGL) on xgames.fun with zero external backends, databases, or auth providers to provision.`,
  'Built-in features added via xcore_add: player sign-in + cloud saves + leaderboards (signin), D1 SQLite database + GamesFun.db (database), real-time WebSocket multiplayer rooms (multiplayer), dedicated Solana RPC proxy (rpc), and server-signed economy payouts (vouchers).',
  'Recommended flow: xcore_guide -> xcore_init (for a new game) or xcore_adopt (for an existing game) -> xcore_add (as needed) -> xcore_check -> xcore_card -> xcore_review (if server/ or economy exists) -> xcore_publish -> xcore_domain / xcore_embed (optional).',
  'Always check xcore_status before publishing: if not signed in, ask the user to run `xcore login` in a terminal (never ask for passwords or tokens).',
  'Consent rule: xcore_publish (first publish / asNew), live xcore_db writes, and live xcore_files overwrites/deletes return planned=true with a one-time confirmCode. Present that summary to the human user and wait for their explicit approval before calling again with confirmCode.',
].join(' ');

function listed(t) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, ...t.annotations },
  };
}

const jsonable = value =>
  JSON.parse(
    JSON.stringify(value, (_, v) =>
      typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v,
    ),
  );

/** Run one MCP tool by name with schema validation. */
export async function runTool(name, input = {}, ctx = {}) {
  const tool = typeof name === 'string' ? tools.find(t => t.name === name) : null;
  if (!tool) {
    const all = `Tools: ${tools.map(t => t.name).join(', ')}.`;
    if (typeof name !== 'string' || !name)
      return { isError: true, text: `The call names no tool: give the tool's name as "name". ${all}` };
    const needle = name.replace(/^xcore_/, '');
    const near = tools.filter(t => t.name.includes(needle)).map(t => t.name);
    return {
      isError: true,
      text: `No tool ${name}.${near.length ? ` Did you mean ${near.join(', ')}?` : ''} ${all}`,
    };
  }
  const problems = validateInput(tool.inputSchema, input);
  if (problems.length) return { isError: true, code: 'invalid-arguments', text: problems.join('; ') };
  try {
    return await tool.handler(input, ctx);
  } catch (e) {
    return {
      isError: true,
      ...(e?.code ? { code: e.code } : {}),
      ...(e?.next ? { next: e.next } : {}),
      text: e?.message ? String(e.message) : String(e),
    };
  }
}

/** Handle one JSON-RPC 2.0 message, returning the response object or null for notifications. */
export async function handle(message, ctx = {}) {
  const { id, method, params } = message ?? {};
  const reply = result => (id === undefined ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, text) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message: text } });
  if (typeof method !== 'string') {
    if (message && typeof message === 'object' && ('result' in message || 'error' in message)) return null;
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Not a request: it names no method.' } };
  }
  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'xcore', version: PACKAGE_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: tools.map(listed) });
    case 'tools/call': {
      const input = params?.arguments ?? {};
      const result = await runTool(params?.name, input, { ...ctx, cwd: ctx.cwd ?? process.cwd() });
      const { text, isError, ...data } = jsonable(result);
      return reply({
        ...(isError ? { isError: true } : {}),
        content: [{ type: 'text', text: String(text ?? '') }],
        ...(Object.keys(data).length ? { structuredContent: data } : {}),
      });
    }
    default:
      if (method.startsWith('notifications/')) return null;
      return fail(-32601, `No method ${method}.`);
  }
}

/** Standard mcpServers JSON config for Cursor, Claude Desktop, Windsurf, VS Code, Antigravity, and .mcp.json. */
export function mcpConfig({ withSolana = false, version = PACKAGE_VERSION, solanaVersion = null } = {}) {
  const mcpServers = {
    xcore: {
      command: 'npx',
      args: ['-y', `@xgamesfun/xcore@${version}`, 'mcp'],
    },
  };
  if (withSolana) {
    mcpServers.xsolana = {
      command: 'npx',
      args: ['-y', `--package=@xgamesfun/solana${solanaVersion ? `@${solanaVersion}` : ''}`, 'xsolana', 'mcp'],
    };
  }
  return { mcpServers };
}

/** Serve the MCP protocol over stdio until stdin closes, draining in-flight requests cleanly. */
export async function serveStdio({
  input = process.stdin,
  output = process.stdout,
  exit = () => process.exit(0),
  ctx = {},
} = {}) {
  console.log = (...a) => console.error(...a);
  console.info = (...a) => console.error(...a);
  let buffer = '';
  const write = m => m && output.write(`${JSON.stringify(m)}\n`);
  const pending = new Set();
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not JSON.' } });
        continue;
      }
      for (const m of Array.isArray(message) ? message : [message]) {
        const done = handle(m, ctx)
          .then(write, e =>
            write({ jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32603, message: e?.message ?? String(e) } }),
          )
          .finally(() => pending.delete(done));
        pending.add(done);
      }
    }
  });
  input.on('end', async () => {
    while (pending.size) await Promise.allSettled([...pending]);
    output.write('', () => exit());
  });
  console.error(`xcore MCP server ${PACKAGE_VERSION}: ${tools.length} tools (${tools.map(t => t.name).join(', ')})`);
}
