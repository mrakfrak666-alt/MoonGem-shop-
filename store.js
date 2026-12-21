'use strict';
/* Хранилище. Два варианта с одним и тем же SQL:
   1) локальный файл SQLite (по умолчанию) — для своего компьютера/VPS с диском;
   2) Turso (бесплатная облачная SQLite-база) по HTTP — когда на хостинге нет постоянного диска.
   Включается, если заданы TURSO_URL и TURSO_TOKEN. */
const fs = require('node:fs');
const path = require('node:path');

function sqliteBackend(dir) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'starshop.db'));
  db.exec('PRAGMA journal_mode=WAL');
  return {
    name: 'sqlite',
    async batch(list) {
      return list.map(([sql, args]) => {
        const st = db.prepare(sql);
        if (/^\s*(select|pragma|with)/i.test(sql)) return { rows: st.all(...(args || [])), changes: 0 };
        const r = st.run(...(args || []));
        return { rows: [], changes: Number(r.changes) };
      });
    },
    close() { try { db.close(); } catch (e) {} },
  };
}

function tursoBackend(url, token) {
  const base = url.replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '');
  const enc = v => v === null || v === undefined ? { type: 'null' }
    : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v })
    : typeof v === 'bigint' ? { type: 'integer', value: String(v) }
    : { type: 'text', value: String(v) };
  const dec = c => !c || c.type === 'null' ? null : (c.type === 'integer' || c.type === 'float') ? Number(c.value) : c.value;
  async function once(list) {
    const body = { requests: list.map(([sql, args]) => ({ type: 'execute', stmt: { sql, args: (args || []).map(enc) } })).concat([{ type: 'close' }]) };
    const r = await fetch(base + '/v2/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('turso http ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const j = await r.json();
    return list.map((_, i) => {
      const x = j.results[i];
      if (!x || x.type !== 'ok') throw new Error('turso: ' + JSON.stringify((x && x.error) || x).slice(0, 300));
      const res = x.response.result, cols = res.cols.map(c => c.name);
      return { rows: res.rows.map(row => Object.fromEntries(row.map((c, k) => [cols[k], dec(c)]))), changes: res.affected_row_count || 0 };
    });
  }
  return {
    name: 'turso',
    async batch(list) {
      try { return await once(list); }
      catch (e) { if (/turso http 4/.test(e.message)) throw e; await new Promise(r => setTimeout(r, 400)); return once(list); } /* одна повторная попытка при сетевой ошибке */
    },
    close() {},
  };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT, username TEXT, created INTEGER NOT NULL, last_seen INTEGER NOT NULL, banned INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, user TEXT NOT NULL, stars INTEGER NOT NULL, recipient TEXT NOT NULL, usd REAL NOT NULL, status TEXT NOT NULL, invoice_id TEXT, pay_url TEXT, created INTEGER NOT NULL, paid_at INTEGER, done_at INTEGER, note TEXT)`,
  `CREATE INDEX IF NOT EXISTS orders_user ON orders(user, created)`,
  `CREATE INDEX IF NOT EXISTS orders_status ON orders(status)`,
  `CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, admin TEXT, action TEXT, target TEXT, details TEXT)`,
];

async function open(env) {
  const be = env.TURSO_URL && env.TURSO_TOKEN ? tursoBackend(env.TURSO_URL, env.TURSO_TOKEN) : sqliteBackend(env.DATA_DIR);
  await be.batch(SCHEMA.map(s => [s, []]));
  for (const c of ["method TEXT NOT NULL DEFAULT 'crypto'", 'uah INTEGER', 'sender TEXT', 'bank TEXT', 'ton REAL']) { try { await be.batch([['ALTER TABLE orders ADD COLUMN ' + c, []]]); } catch (e) { /* колонка уже есть */ } }
  return be;
}
module.exports = { open, sqliteBackend, tursoBackend };
