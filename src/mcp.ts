#!/usr/bin/env node
// MCP server for one actor, spoken over stdio. A Claude conversation started for an actor gets
// this as its only tool source, so everything it can do goes through the same tool registry the
// pilot CLI uses. It is bound to a single actor: there is no way to name another one.
//
//   node src/mcp.ts <actor-id>
//
// MCP only carries tool calls. Delivering events to the conversation is the harness's job.
import { createInterface } from 'node:readline';
import { loadActorConfig } from './config.ts';
import { callControl } from './control.ts';

const actorId = process.argv[2];
if (!actorId) {
  console.error('usage: node src/mcp.ts <actor-id>');
  process.exit(2);
}
const { control_port: port, name } = loadActorConfig(actorId);

/** Operator controls and listing helpers are not the character's to use. */
const HIDDEN = new Set(['stop', 'resume', 'tools', 'events']);

interface ToolInfo { name: string; summary: string; params: string }

async function listTools() {
  const out = (await callControl(port, 'tools', {})) as { ok: boolean; result: ToolInfo[] };
  return out.result.filter((t) => !HIDDEN.has(t.name)).map((t) => ({
    name: t.name,
    description: `${t.summary}\nInput: ${t.params}`,
    // start_task gets a real shape so the nested params arrive as an object, not as text.
    inputSchema: t.name === 'start_task'
      ? { type: 'object', required: ['routine'], properties: { routine: { type: 'string' }, params: { type: 'object', additionalProperties: true }, mode: { type: 'string', enum: ['interrupt', 'queue', 'replace'] } }, additionalProperties: true }
      : t.name === 'save_schematic'
        ? { type: 'object', required: ['name', 'design'], properties: { name: { type: 'string' }, design: { type: 'object', required: ['size', 'palette', 'layers'], properties: { name: { type: 'string' }, description: { type: 'string' }, minecraft: { type: 'string' }, size: { type: 'object', required: ['x', 'y', 'z'], properties: { x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' } } }, palette: { type: 'object', additionalProperties: { type: 'string' } }, layers: { type: 'array', items: { type: 'array', items: { type: 'string' } } } } } } }
        : { type: 'object', additionalProperties: true },
  }));
}

async function handle(method: string, params: any): Promise<unknown> {
  if (method === 'initialize') {
    return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `mc-actor-${name}`, version: '0.1.0' } };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: await listTools() };
  if (method === 'tools/call') {
    if (HIDDEN.has(params?.name)) return { isError: true, content: [{ type: 'text', text: `"${params.name}" is an operator control, not available to the character.` }] };
    let reply: { ok: boolean; result?: unknown; error?: unknown };
    try {
      reply = (await callControl(port, params.name, params.arguments ?? {})) as typeof reply;
    } catch {
      reply = { ok: false, error: { operation: params?.name, message: `${name}'s worker is not running`, observed: {}, recovery: 'Nothing can be done from here; end the turn.' } };
    }
    return { isError: !reply.ok, content: [{ type: 'text', text: JSON.stringify(reply.ok ? reply.result : reply.error) }] };
  }
  throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let request: { id?: number | string; method: string; params?: unknown };
  try {
    request = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  }
  if (request.id === undefined) return; // notifications need no reply
  handle(request.method, request.params).then(
    (result) => send({ jsonrpc: '2.0', id: request.id, result }),
    (err) => send({ jsonrpc: '2.0', id: request.id, error: { code: err.code ?? -32603, message: err.message } }),
  );
});
