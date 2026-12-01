// Machine-critical per-actor state: tasks, events, stop flag. One SQLite file per actor.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,          -- idempotency key: a repeated start returns the same task
  routine TEXT NOT NULL,
  params TEXT NOT NULL,
  goal TEXT NOT NULL,                -- truthful human description of the activity
  until TEXT NOT NULL,               -- completion condition
  state TEXT NOT NULL,
  parent_id TEXT,                    -- set for prerequisite tasks started by another task
  stack_pos INTEGER,                 -- set for root tasks; highest position runs first
  pause_reason TEXT,
  progress TEXT NOT NULL DEFAULT '{}',
  outcome TEXT,
  requester TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,              -- "saw" (firsthand) or "told by <name>"
  x REAL, y REAL, z REAL             -- where the actor stood when it noted this
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,            -- a repeated observation of the same thing is dropped
  data TEXT NOT NULL
);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
  }

  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : fallback;
  }

  set(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  close(): void {
    this.db.close();
  }
}
