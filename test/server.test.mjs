// 知らせの WebSocket（OBSの画面が使う）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createServer } from '../src/server.mjs';

/** kind の知らせが届くまで待つ（まとめて届いても取り逃がさない。5秒で失敗にする） */
const next = (ws, kind) => new Promise((ok, fail) => {
  const timer = setTimeout(() => fail(new Error(kind + ' が届かない')), 5000);
  const on = raw => { const m = JSON.parse(raw); if (m.kind === kind) { clearTimeout(timer); ws.off('message', on); ok(m); } };
  ws.on('message', on); ws.on('error', fail);
});

test('知らせの WebSocket：役割ごとに届き、ほかのサイトからはつなげない', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'livedeck-s-')), port = 20000 + Math.floor(Math.random() * 20000);
  const app = await createServer({ dir, port, updateCheck: false });
  const open = (role, headers = { origin: `http://127.0.0.1:${port}` }) => new WebSocket(`ws://127.0.0.1:${port}/events?role=${role}`, { headers });
  try {
    const jar = open('jar'), alerts = open('alerts');
    await Promise.all([next(jar, 'hello'), next(alerts, 'hello')]);
    assert.equal(app.engine.overlayClientCount(), 1);
    const got = next(jar, 'event');
    await fetch(`http://127.0.0.1:${port}/api/test-event`, { method: 'POST', headers: { 'x-livedeck': '1', 'content-type': 'application/json' }, body: JSON.stringify({ type: 'gift', giftName: 'バラ', coins: 1 }) });
    assert.equal((await got).event.giftName, 'バラ');
    alerts.close(); await once(alerts, 'close');
    for (let i = 0; i < 50 && app.engine.overlayClientCount(); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(app.engine.overlayClientCount(), 0);
    for (const ws of [open('jar', { origin: 'https://example.com' }), new WebSocket(`ws://127.0.0.1:${port}/other`)]) {
      const [e] = await once(ws, 'error'); assert.match(e.message, /403/);
    }
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});
