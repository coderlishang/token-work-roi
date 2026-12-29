import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runChanges } from '../src/run-changes.ts';

test('采集记录与未知事件交错提交不会漏掉事件变化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-changes-'));
  const path = join(dir, 'test.db');
  const reader = new DatabaseSync(path);
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      PRAGMA page_size=4096;
      PRAGMA journal_mode=WAL;
      CREATE TABLE collection_runs(message TEXT);
      CREATE TABLE token_events(tokens INTEGER);
      INSERT INTO token_events VALUES(1);
      INSERT INTO collection_runs VALUES('a');
    `);
    const inspect = runChanges(reader);
    const revision = () => reader.prepare('PRAGMA data_version').get()!.data_version + ':'
      + reader.prepare('SELECT total_changes() n').get()!.n;
    const check = () => inspect(revision(), revision);
    const event = 'UPDATE token_events SET tokens=tokens+1;';
    const run = "UPDATE collection_runs SET message=message||'b';";
    const first = revision();
    assert.equal(check(), undefined);
    writer.exec(run);
    const result = check();
    if (result !== undefined) assert.equal(result.previous, first);
    for (const sql of [event, event + run, run + event, 'BEGIN;' + event + run + 'COMMIT;',
      'PRAGMA wal_checkpoint(TRUNCATE);' + run, 'DROP TABLE token_events;']) {
      writer.exec(sql);
      assert.equal(check(), undefined);
    }
    reader.exec(run);
    assert.equal(check(), undefined);
  } finally {
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true });
  }
});

test('仅在单页事件更正时定位会话，混合提交和移除索引回退', () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-page-'));
  const file = join(dir, 'events.db');
  const db = new DatabaseSync(file);
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      PRAGMA page_size=4096;
      PRAGMA journal_mode=WAL;
      CREATE TABLE collection_runs(message TEXT);
      INSERT INTO collection_runs VALUES('a');
      CREATE TABLE token_events(device TEXT, source TEXT, session_id TEXT, timestamp TEXT, input_tokens INTEGER);
      CREATE INDEX idx_token_events_session ON token_events(device, source, session_id);
      CREATE INDEX idx_token_events_time ON token_events(timestamp DESC);
      INSERT INTO token_events VALUES('dev','source','会话','2026-12-01',10);
    `);
    const rev = () => String(db.prepare('PRAGMA data_version').get()!.data_version) + ':0';
    const inspect = runChanges(db);
    const check = () => inspect(rev(), rev);
    assert.equal(check(), undefined);
    const update = 'UPDATE token_events SET input_tokens = input_tokens + 1;';
    writer.exec(update);
    const result = check();
    if (db.prepare('EXPLAIN PRAGMA main.wal_checkpoint(NOOP)').all().some(r => r.opcode === 'Checkpoint' && r.p2 === -1)
      && db.prepare("SELECT 1 FROM pragma_module_list WHERE name='dbstat'").get()) {
      assert.equal(result?.changed?.[0].session_id, '会话');
    }
    writer.exec("UPDATE token_events SET timestamp='2026-12-02';");
    assert.equal(check(), undefined);
    writer.exec(update + "UPDATE collection_runs SET message='b';");
    assert.equal(check(), undefined);
    writer.exec('DROP INDEX idx_token_events_time');
    assert.equal(check(), undefined);
    writer.exec(update);
    assert.equal(check(), undefined);
  } finally {
    writer.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});
