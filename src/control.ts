// Local control API for one actor: POST /tool/<name> with a JSON body. Bound to localhost only.
// The CLI uses it now; the per-actor MCP server will be a second client of the same endpoint.
import http from 'node:http';
import type { Tool } from './tools.ts';
import { callTool } from './tools.ts';

export function startControlServer(tools: Map<string, Tool>, port: number, onError?: (line: string) => void): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const match = /^\/tool\/([a-z_]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) return reply(404, { ok: false, error: { message: 'use POST /tool/<name>' } });
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let input: unknown;
      try {
        input = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        return reply(400, { ok: false, error: { operation: match[1], message: 'the request body is not valid JSON', observed: { body: raw.slice(0, 200) }, recovery: 'Send a JSON object.' } });
      }
      void callTool(tools, match[1]!, input, onError).then((out) => reply(200, out));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

export async function callControl(port: number, tool: string, input: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}/tool/${tool}`, { method: 'POST', body: JSON.stringify(input ?? {}), headers: { 'content-type': 'application/json' } });
  return res.json();
}
