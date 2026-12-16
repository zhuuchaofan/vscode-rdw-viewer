import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCopybook } from '../src/copybook';
import { RdwSession, DUMP_ERROR_LIMIT, ERR_VIEW } from '../src/session';
import { CompareSession } from '../src/compare';
import { scanRdw, scanRdwAsync } from '../src/rdw';
import { ascii, rec } from './helpers';

test('RDW 正文长度 0 和 65535 与相邻记录的偏移完全一致', async () => {
  const bodies = [Buffer.alloc(0), Buffer.alloc(65535, 0x41), ascii('Z')];
  const file = Buffer.concat(bodies.map(b => rec(b)));
  const index = scanRdw(file);
  assert.deepEqual(Array.from(index.offsets).slice(0, index.count), [0, 8, 65551]);
  assert.equal(index.errors.size, 0);
  assert.deepEqual(await scanRdwAsync(file), index);
  const s = new RdwSession(file, 'limits.dat');
  bodies.forEach((body, i) => {
    const d = s.recordDump(i)!;
    assert.deepEqual(Buffer.from(d.bytes), body);
    assert.equal(d.front, d.back);
    assert.equal(d.chars.length, body.length);
  });
});

test('末尾仅余 1–7 字节，错误区不能吞掉上一条记录', () => {
  const good = rec(ascii('OK'));
  for (let n = 1; n < 8; n++) {
    const tail = Buffer.alloc(n, 0xff);
    const s = new RdwSession(Buffer.concat([good, tail]), 'tail.dat');
    assert.equal(s.getRows(ERR_VIEW, 0, 2).length, 1);
    assert.deepEqual(s.recordDump(0)?.bytes, [79, 75]);
    const error = s.recordDump(1)!;
    assert.equal(error.offset, good.length);
    assert.deepEqual(error.bytes, [...tail]);
    assert.equal(error.groupKey, null);
    assert.deepEqual(error.fields, []);
  }
});

for (const n of [DUMP_ERROR_LIMIT - 1, DUMP_ERROR_LIMIT, DUMP_ERROR_LIMIT + 1]) {
  test(`损坏区 ${n} 字节的 HEX 截断标记和显示上限`, () => {
    const s = new RdwSession(Buffer.alloc(n, 0xff), 'damaged.dat');
    const d = s.recordDump(0)!;
    assert.ok(d.error);
    assert.equal(d.truncated, n > DUMP_ERROR_LIMIT);
    assert.equal(d.bytes.length, Math.min(n, DUMP_ERROR_LIMIT));
    assert.equal(d.chars.length, d.bytes.length);
  });
}

test('跨第 64、128 行分页，无重复或漏行，越界和空区间返回空列表', () => {
  const file = Buffer.concat(Array.from({ length: 129 }, (_, i) => rec([i])));
  const s = new RdwSession(file, 'pages.dat');
  const key = s.groups[0].key;
  const pages = [0, 64, 128].flatMap(start => s.getRows(key, start, 64));
  assert.deepEqual(pages.map(r => r.t === 'rec' && r.e), Array.from({length:129}, (_, i) => i));
  assert.deepEqual(s.getRows(key, 129, 1), []);
  assert.deepEqual(s.getRows(key, 0, 0), []);
  assert.deepEqual(s.getRows('unknown', 0, 1), []);
});

const mixed = () => new RdwSession(Buffer.concat([rec([65]), rec([66, 67]), Buffer.from([255])]), 'mixed.dat');

test('切换分组后旧的单元格请求不得读取其他组或错误条目', () => {
  const s = mixed();
  const key = s.groupOfEntry(0)!.key;
  assert.equal(s.cellInfo(key, 0, 0)?.hex, '41');
  assert.equal(s.cellInfo(key, 1, 0), undefined);
  assert.equal(s.cellInfo(key, 2, 0), undefined);
  assert.equal(s.cellInfo('unknown', 0, 0), undefined);
});

test('单元格和 HEX 请求拒绝负数、越界、非整数和非有限下标', () => {
  const s = mixed();
  const key = s.groupOfEntry(0)!.key;
  for (const i of [-1, 3, 0.5, NaN, Infinity]) {
    assert.equal(s.recordDump(i), undefined);
    assert.equal(s.cellInfo(key, i, 0), undefined);
    assert.equal(s.cellInfo(key, 0, i), undefined);
  }
});

test('损坏的分页请求不能产生虚构的记录行', () => {
  const s = mixed();
  const compare = new CompareSession(s, mixed());
  for (const [start, count] of [[0.5, 1], [0, 0.5], [0, Infinity], [NaN, 1], [0, -1]]) {
    assert.deepEqual(s.getRows(s.groups[0].key, start, count), []);
    assert.deepEqual(compare.getRows(false, start, count), []);
  }
});

test('截断数值不补零，缺失字段不产生 HEX 选区', () => {
  const s = new RdwSession(rec(ascii('A123')), 'partial.dat');
  const copybook = parseCopybook('01 R. 05 ID PIC X. 05 AMOUNT PIC 9(4)V99. 05 FLAG PIC X.');
  s.setCopybook(4, { name: 'r.cpy', copybook });
  const g = s.groups[0];
  assert.deepEqual(g.columns.map(c => c.kind), ['field','partial','missing']);
  const row = s.getRows(g.key, 0, 1)[0];
  assert.ok(row.t === 'rec');
  assert.deepEqual(row.w, [1, 2]);
  assert.equal(row.zoned, undefined);
  assert.deepEqual(s.recordDump(0)?.fields.map(f => [f.col, f.start, f.len]), [[0,1,1],[1,2,3]]);
});

test('非法区域十进制不复用上一行的结果，原始字节不变', () => {
  const data = Buffer.concat(['1234P', '12?4P', '     ', '0000@'].map(v => rec(ascii(v))));
  const before = Buffer.from(data);
  const s = new RdwSession(data, 'amount.dat');
  s.setCopybook(5, { name: 'r.cpy', copybook: parseCopybook('01 R. 05 AMOUNT PIC S9(3)V99.') });
  const rows = s.getRows(s.groups[0].key, 0, 4);
  assert.deepEqual(rows.map(r => r.t === 'rec' && r.zoned?.[0]), ['-123.40', undefined, undefined, '+0.00']);
  assert.deepEqual(rows.map(r => r.t === 'rec' && r.w), [[], [0], [0], []]);
  assert.deepEqual(data, before);
});
