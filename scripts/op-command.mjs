// Runs one server command as an operator account, then disconnects.
//   node scripts/op-command.mjs <operator name> "time set day" ["another command" ...] [--wait]
// The server is in offline mode, so this logs in under the operator's name. If that player is
// online, the server kicks their session, so the script refuses unless --even-if-online is given.
// With --wait it waits, checking every half minute for up to six hours, until that player has left.
import net from 'node:net';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const mineflayer = require('mineflayer');
const args = process.argv.slice(2);
const force = args.includes('--even-if-online');
const wait = args.includes('--wait');
const [operator, ...commands] = args.filter((a) => !a.startsWith('--'));
if (!operator || !commands.length) {
  console.error('usage: node scripts/op-command.mjs <operator name> "<command without the slash>" [--even-if-online]');
  process.exit(2);
}
const server = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'config', 'server.json'), 'utf8'));

/** Names in the server's status reply (a sample; enough for a small server). */
function onlinePlayers() {
  return new Promise((resolve) => {
    const varint = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x); } while (n); return Buffer.from(b); };
    const str = (s) => { const d = Buffer.from(s, 'utf8'); return Buffer.concat([varint(d.length), d]); };
    const packet = (id, body) => { const p = Buffer.concat([varint(id), body]); return Buffer.concat([varint(p.length), p]); };
    const sock = net.connect({ host: server.host, port: server.port, timeout: 6000 }, () => {
      const port = Buffer.alloc(2); port.writeUInt16BE(server.port);
      sock.write(packet(0, Buffer.concat([varint(777), str(server.host), port, varint(1)])));
      sock.write(packet(0, Buffer.alloc(0)));
    });
    let buf = Buffer.alloc(0);
    const done = (names) => { sock.destroy(); resolve(names); };
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const text = buf.toString('utf8');
      const start = text.indexOf('{');
      try { done((JSON.parse(text.slice(start)).players?.sample ?? []).map((p) => p.name)); } catch { /* wait for the rest */ }
    });
    sock.on('timeout', () => done([]));
    sock.on('error', () => done([]));
  });
}

const isOnline = async () => (await onlinePlayers()).some((n) => n.toLowerCase() === operator.toLowerCase());
if (wait) {
  const until = Date.now() + 6 * 3600_000;
  let told = false;
  // Gone on two checks half a minute apart, so a brief drop does not count as leaving.
  for (let away = 0; away < 2 && Date.now() < until;) {
    if (await isOnline()) { away = 0; if (!told) { console.log(`${operator} is online: waiting for them to leave`); told = true; } } else away++;
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
if ((await isOnline()) && !force) {
  console.log(`${operator} is online right now. Running this would kick that session. Add --even-if-online to do it anyway.`);
  process.exit(3);
}

const bot = mineflayer.createBot({ host: server.host, port: server.port, version: server.version, username: operator, auth: 'offline' });
const replies = [];
bot.on('messagestr', (message) => { if (message.trim()) replies.push(message.trim()); });
bot.once('spawn', async () => {
  await bot.waitForTicks(20);
  replies.length = 0;
  for (const command of commands) {
    replies.length = 0;
    bot.chat(`/${command}`);
    await bot.waitForTicks(15);
    console.log(`ran "/${command}" as ${operator}: ${replies.slice(-2).join(' | ') || '(no reply seen)'}`);
  }
  bot.quit();
  setTimeout(() => process.exit(0), 500);
});
bot.on('kicked', (reason) => { console.log(`kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`); process.exit(1); });
bot.on('error', (err) => { console.log(`error: ${err.message}`); });
setTimeout(() => { console.log('timed out'); process.exit(1); }, 60_000 + (wait ? 6 * 3600_000 : 0));
