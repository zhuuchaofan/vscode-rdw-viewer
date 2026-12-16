import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanRdw, scanRdwAsync } from '../src/rdw';
import { RdwSession, ERR_VIEW } from '../src/session';
import { CompareSession } from '../src/compare';
import { parseCopybook } from '../src/copybook';
import { exportChunks } from '../src/export';
import { ascii, rec } from './helpers';

function fixed(data: Buffer, length: number, crlf = false) {
  return new RdwSession(data, 'fixed.dat', {}, scanRdw(data, { length, crlf }));
}

test('固定长按字节切分，Shift_JIS 和 COMP-3 从正文首字节读取', () => {
  const data = Buffer.from([0x82, 0xa0, 0x12, 0x3c, 0x82, 0xa2, 0x45, 0x6d]);
  const s = fixed(data, 4);
  s.setCopybook(4, {name: 'r.cpy', copybook: parseCopybook('01 R. 05 TXT PIC X(2). 05 N PIC S9(3) COMP-3.')});
  const g = s.groups[0];
  assert.deepEqual(s.getRows(g.key,0,2).map(r => r.t === 'rec' && r.c), [['あ','+123'],['い','-456']]);
  assert.equal(s.bodyOffset(0), 0);
  assert.equal(s.bodyOffset(1), 4);
  assert.equal(s.cellInfo(g.key, 1, 1)?.hex, '45 6D');
  const d = s.recordDump(1)!;
  assert.deepEqual(d.bytes, [...data.subarray(4)]);
  assert.equal(d.front, null);
  assert.equal(d.back, null);
});

test('无换行模式不跳过 CRLF 或看似 RDW 的字节', () => {
  const data = rec(ascii('A\r\nB'));
  const s = fixed(data, 4);
  assert.equal(s.index.count, 3);
  assert.deepEqual(s.recordDump(0)?.bytes, [4,0,0,0]);
  assert.equal(Buffer.from(s.body(1)).toString(), 'A\r\nB');
});

test('空文件、单字节、短尾部和无效长度', () => {
  assert.equal(fixed(Buffer.alloc(0), 10).index.count, 0);
  assert.equal(fixed(ascii('ABC'),1).index.count, 3);
  for (const length of [0, -1, 2.5, NaN, Infinity, 2**32]) {
    assert.throws(() => fixed(ascii('abc'), length), RangeError);
  }
  const s = fixed(ascii('ABCDE'), 3);
  assert.equal(s.count(ERR_VIEW), 1);
  assert.deepEqual(s.recordDump(1)?.bytes, [68,69]);
  assert.equal(s.recordDump(1)?.offset, 3);
  assert.equal(fixed(ascii('X'), 10).groups.length, 0);
});

test('CRLF 仅在边界生效，最后一条允许没有换行，导出不带分隔字节', () => {
  for (const tail of ['', '\r\n']) {
    const s = fixed(ascii('ABC\r\nXYZ' + tail), 3, true);
    assert.equal(s.index.count, 2);
    assert.equal(s.count(ERR_VIEW), 0);
    assert.equal(s.bodyOffset(1), 5);
    assert.deepEqual(s.recordDump(1)?.bytes, [88,89,90]);
    const chunks = exportChunks(s, s.groups[0].key, {format:'csv', header:false, meta:false, position:false});
    assert.equal([...chunks].map(c => c.text).join(''), 'ABC\r\nXYZ\r\n');
  }
  const s = fixed(ascii('A\r\nB\r\nCDEF'),4,true);
  assert.equal(s.bodyOffset(1), 6);
  assert.deepEqual(s.recordDump(0)?.bytes, [65,13,10,66]);
});

test('CRLF 分隔符损坏时保留前面的正常记录，不把错位数据当记录', () => {
  for (const tail of ['X', 'XYZ\r', 'XYZ\nABC', 'XYZ--ABC']) {
    const s = fixed(ascii('ABC\r\n'+tail),3,true);
    assert.equal(s.count(ERR_VIEW), 1);
    assert.equal(s.recordEntries().length, 1);
    assert.deepEqual(s.recordDump(1)?.bytes, [...ascii(tail)]);
  }
});

test('判别字段和比较从实际正文偏移取值', () => {
  const a = fixed(ascii('A01B02'), 3);
  a.setDiscriminator(3,{ start:1, length:1, type:'text' });
  assert.deepEqual(a.groups.map(g=>g.value), ['A','B']);
  const b = fixed(ascii('A01\r\nB02\r\n'),3,true);
  assert.equal(new CompareSession(a,b).getStats().same, 2);
  const c = fixed(ascii('A01B03'),3);
  assert.equal(new CompareSession(a,c).getStats().chg, 1);
});

test('固定长异步扫描保留快照格式，支持取消', async () => {
  const data = Buffer.alloc(40000,65);
  const format = { length:2, crlf:false };
  let partial = 0;
  const idx = await scanRdwAsync(data, {sliceMs:0, onSnapshot: snapshot => {
    assert.deepEqual(snapshot.fixed, format);
    partial = snapshot.count;
  }}, format);
  assert.ok(partial > 0 && partial < 20000);
  assert.deepEqual(idx, scanRdw(data, format));
  let cancel = false;
  assert.equal(await scanRdwAsync(data, {sliceMs:0, isCancelled:()=>cancel, onProgress:()=>{cancel=true;}}, format), undefined);
});

test('固定长无需读取正文建立索引，CRLF 模式只读取分隔符', () => {
  const calls: number[] = [];
  const source = {
    size: 1026,
    read(offset: number, n: number) {
      calls.push(offset);
      assert.equal(n, 2);
      return Uint8Array.of(13, 10);
    },
    close() {},
  };
  assert.equal(scanRdw(source, {length:513, crlf:false}).count, 2);
  assert.deepEqual(calls, []);
  const index = scanRdw(source, {length:511, crlf:true});
  assert.deepEqual(calls, [511, 1024]);
  assert.deepEqual([...index.offsets], [0, 513]);
});
