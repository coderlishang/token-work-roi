import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

// 只认可同一代 WAL 中已提交的连续帧。未识别页、日志重置和不支持 NOOP 的版本都回退。
export function runChanges(db: DatabaseSync) {
  let supported: boolean | undefined;
  const sql = 'PRAGMA main.wal_checkpoint(NOOP)';
  function inspect(previous?: { identity: string; end: number; marker: string }) {
    supported ??= db.prepare('EXPLAIN ' + sql).all().some(op => op.opcode === 'Checkpoint' && op.p2 === -1);
    if (!supported) return;
    const { busy, log } = db.prepare(sql).get()!;
    if (busy !== 0 || typeof log !== 'number' || log <= 0) return;
    const path = db.location();
    if (!path) return;
    const fd = openSync(path + '-wal', 'r');
    try {
      const stat = fstatSync(fd, { bigint: true });
      const header = Buffer.alloc(32);
      if (readSync(fd, header, 0, 32, 0) !== 32 || (header.readUInt32BE() & ~1) !== 0x377f0682
        || header.readUInt32BE(4) !== 3007000 || header.readUInt32BE(8) !== 4096) return;
      const identity = stat.dev + '/' + stat.ino + '/' + header.toString('hex');
      // WAL 头占 32 字节，每帧为 24 字节帧头加 4096 字节页。
      const frame = Buffer.alloc(24);
      function read(index: number) {
        return readSync(fd, frame, 0, 24, 32 + (index - 1) * 4120) === 24
          && frame.compare(header, 16, 24, 8, 16) === 0 && frame.readUInt32BE() > 1;
      }
      if (!read(log) || !frame.readUInt32BE(4)) return;
      const marker = frame.toString('hex');
      const pages = new Set<number>();
      if (previous && previous.identity === identity && log > previous.end && log - previous.end <= 64
        && read(previous.end) && frame.toString('hex') === previous.marker) {
        for (let i = previous.end + 1; i <= log; i++) {
          if (!read(i)) return;
          pages.add(frame.readUInt32BE());
        }
      }
      let leaf: Buffer | undefined;
      if (previous && log === previous.end + 1 && pages.size === 1) {
        const data = Buffer.alloc(4096);
        if (readSync(fd, data, 0, 4096, 56 + (log - 1) * 4120) === 4096 && data[0] === 13) leaf = data;
      }
      return { identity, end: log, marker, pages, leaf };
    } finally {
      closeSync(fd);
    }
  }
  let anchor: { revision: string; identity: string; end: number; marker: string } | undefined;
  return (revision: string, current: () => string) => {
    const before = anchor;
    anchor = undefined;
    try {
      const next = inspect(before);
      if (!next) return;
      const pages = next.pages;
      const eligible = pages.size && before && before.revision.split(':')[1] === revision.split(':')[1];
      if (eligible) {
        // 页归属由 SQLite 判断。限制遍历量，索引页、结构变化和未知页一律回退。
        for (const row of db.prepare("SELECT pageno FROM dbstat WHERE name='collection_runs' AND pagetype='leaf' LIMIT 4096").iterate()) {
          pages.delete(Number(row.pageno));
          if (!pages.size) break;
        }
      }
      const changed = eligible && pages.size && next.leaf
        ? changedSessions(db, next.leaf, [...pages][0]) : undefined;
      if (current() !== revision) return;
      anchor = { revision, identity: next.identity, end: next.end, marker: next.marker };
      if (eligible && (!pages.size || changed)) return { previous: before.revision, changed };
    } catch {
      // 缺少 dbstat、只读权限或日志切换不影响正常查询。
    }
  };
}

// 只接受单个表叶页。时间和会话索引都未被改写，行号集合与分片归属不变。
// 只解码行号，业务字段和小计始终由 SQLite 读取。
function changedSessions(db: DatabaseSync, page: Buffer, number: number) {
  const count = page.readUInt16BE(3);
  if (!count || count > 128) return;
  if (!db.prepare("SELECT 1 FROM dbstat WHERE name='token_events' AND pagetype='leaf' AND pageno=? LIMIT 1").get(number)) return;
  for (const [index, fields] of [['idx_token_events_time', 'timestamp'], ['idx_token_events_session', 'device,source,session_id']]) {
    if (!db.prepare("SELECT 1 FROM pragma_index_list('token_events') WHERE name=? AND partial=0").get(index)
      || db.prepare("SELECT group_concat(name, ',') AS fields FROM pragma_index_info(?)").get(index)?.fields !== fields) return;
  }
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    let offset = page.readUInt16BE(8 + i * 2);
    // SQLite 变长整数。超出 7 字节直接回退，不转换不安全的整数。
    const integer = () => {
      let value = 0;
      for (let n = 0; n < 7; n++) {
        const byte = page.readUInt8(offset++);
        value = value * 128 + (byte & 127);
        if (byte < 128) return value;
      }
      throw new RangeError('rowid');
    };
    integer();
    ids.push(integer());
  }
  const rows = db.prepare(`SELECT rowid, device, source, session_id, timestamp FROM token_events
    WHERE rowid BETWEEN ? AND ? ORDER BY rowid LIMIT 129`).all(ids[0], ids.at(-1));
  if (rows.length !== count || rows.some((r, i) => r.rowid !== ids[i]
    || [r.device, r.source, r.session_id, r.timestamp].some(s => typeof s !== 'string' || !s || /[\0\uFFFD]/.test(s)))) return;
  return rows;
}
