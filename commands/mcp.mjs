// `xcore mcp`: run xcore's stdio MCP server for any AI coding tool (Claude Code, Claude Desktop, Cursor, Windsurf,
// VS Code, Cline, Codex, OpenCode, Antigravity), or print ready-to-paste MCP client configuration.
import { createRequire } from 'node:module';
import { guard, parse, printJson, tooMany, UsageError } from '../lib/cli.mjs';
import { mcpConfig, serveStdio } from '../lib/mcp/server.mjs';
import { PACKAGE_VERSION, tools } from '../lib/mcp/tools.mjs';

const require = createRequire(import.meta.url);
function solanaVersion() {
  try {
    return require('@xgamesfun/solana/package.json').version;
  } catch {
    return null;
  }
}

const usage = `Usage: xcore mcp [--print-config] [--with-solana] [--tools] [--json]

Run xcore's built-in Model Context Protocol (MCP) server over stdio so any AI agent (Claude Code, Claude Desktop,
Cursor, Windsurf, VS Code, Cline, Codex, OpenCode, Antigravity) can adopt, add sign-in/database/multiplayer, check,
generate preview cards, review, and publish web games to xgames.fun with zero external infrastructure.

Options:
  --print-config  print ready-to-paste mcpServers JSON (for .mcp.json, Cursor, Claude Desktop, Windsurf, etc.)
  --with-solana   with --print-config: also include the xsolana economy MCP server alongside xcore
  --tools         list the MCP tools this server exposes and exit
  --json          with --tools: print the tools list as JSON`;

export default {
  name: 'mcp',
  summary: 'run the MCP server over stdio for any AI agent (or print MCP client config)',
  usage,
  run: args =>
    guard(async () => {
      const { values, positionals } = parse(
        args,
        {
          'print-config': { type: 'boolean' },
          'with-solana': { type: 'boolean' },
          tools: { type: 'boolean' },
        },
        usage,
      );
      if (positionals.length) throw new UsageError(`${tooMany(positionals)}\n\n${usage}`);
      if (values['with-solana'] && !values['print-config'])
        throw new UsageError(`--with-solana is used with --print-config\n\n${usage}`);
      if (values['print-config']) {
        printJson(mcpConfig({ withSolana: Boolean(values['with-solana']), solanaVersion: solanaVersion() }));
        return 0;
      }
      if (values.tools) {
        if (values.json) {
          printJson({
            ok: true,
            version: PACKAGE_VERSION,
            tools: tools.map(t => ({ name: t.name, title: t.title, description: t.description })),
          });
        } else {
          console.log(`xcore MCP server ${PACKAGE_VERSION} (${tools.length} tools):`);
          for (const t of tools) console.log(`  ${t.name.padEnd(22)} ${t.title}`);
        }
        return 0;
      }
      await new Promise(resolve => {
        serveStdio({ exit: () => resolve(0) });
      });
      return 0;
    }, args),
};
