// A minimal MCP server (Model Context Protocol, Streamable HTTP transport, tools only),
// so AI agents such as Claude Code can ask CodeGlass for the codebase graph instead of
// grepping and reading whole files. Plain Node, no SDK dependency, unit-tested.
//
// Security: listens on 127.0.0.1 only, requires a bearer token, and rejects requests
// whose Host header isn't the loopback address (a web page can't reach it via DNS rebinding).
import * as http from 'node:http';

export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  /** Returns plain text for the agent. Throw an Error to report a tool error. */
  run(args: Record<string, unknown>): Promise<string>;
}

export interface McpServerOptions {
  port: number;
  token: string;
  name: string;
  version: string;
  /** Shown to the agent on connect: when to use these tools. */
  instructions: string;
  tools: () => McpTool[];
}

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

const LATEST_PROTOCOL = '2025-06-18';
const MAX_BODY = 1_000_000;

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

type RpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const reply = (id: RpcRequest['id'], result: unknown): RpcResponse => ({ jsonrpc: '2.0', id: id ?? null, result });
const fail = (id: RpcRequest['id'], code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Handle one JSON-RPC message. Notifications (no id) return undefined. */
export async function handleRpc(msg: RpcRequest, opts: Pick<McpServerOptions, 'name' | 'version' | 'instructions' | 'tools'>): Promise<RpcResponse | undefined> {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return fail(msg?.id, -32600, 'Invalid request');
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      // Tools-only servers behave the same across protocol versions: agree to the client's.
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : LATEST_PROTOCOL;
      return reply(msg.id, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: opts.name, version: opts.version },
        instructions: opts.instructions,
      });
    }
    case 'ping':
      return reply(msg.id, {});
    case 'tools/list':
      return reply(msg.id, {
        tools: opts.tools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      });
    case 'tools/call': {
      const name = msg.params?.name;
      const tool = opts.tools().find((t) => t.name === name);
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${String(name)}`);
      const args = (msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) as Record<string, unknown>;
      try {
        const text = await tool.run(args);
        return reply(msg.id, { content: [{ type: 'text', text }] });
      } catch (err) {
        // Tool errors are results the agent can read and act on, not protocol errors.
        return reply(msg.id, { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    default:
      if (isNotification) return undefined; // notifications/initialized, notifications/cancelled…
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Start the server. Rejects if the port is taken. */
export function startMcpServer(opts: McpServerOptions): Promise<RunningServer> {
  const server = http.createServer(async (req, res) => {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const port = (server.address() as { port: number }).port;
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, { error: 'Forbidden host' });
    if (req.headers.authorization !== `Bearer ${opts.token}`) return send(401, { error: 'Missing or wrong token' }, { 'WWW-Authenticate': 'Bearer' });
    const url = (req.url ?? '').split('?')[0];
    if (url !== '/mcp') return send(404, { error: 'Not found' });
    if (req.method === 'DELETE') return send(200, {});
    // No server-initiated streams: answers come back on the POST.
    if (req.method !== 'POST') return send(405, { error: 'Method not allowed' }, { Allow: 'POST, DELETE' });

    let body = '';
    let tooBig = false;
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) {
        tooBig = true;
        break;
      }
    }
    if (tooBig) return send(413, fail(null, -32600, 'Request too large'));
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return send(400, fail(null, -32700, 'Parse error'));
    }
    const batch = Array.isArray(parsed);
    const messages = (batch ? parsed : [parsed]) as RpcRequest[];
    const responses = (await Promise.all(messages.map((m) => handleRpc(m, opts)))).filter((r): r is RpcResponse => !!r);
    if (!responses.length) return send(202);
    send(200, batch ? responses : responses[0]);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** A stable port per workspace (so agent configs keep working across restarts), in 41000–42999. */
export function portFor(workspacePath: string): number {
  let h = 0;
  for (let i = 0; i < workspacePath.length; i++) h = (h * 31 + workspacePath.charCodeAt(i)) | 0;
  return 41000 + (Math.abs(h) % 2000);
}
