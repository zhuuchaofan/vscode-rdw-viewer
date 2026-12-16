import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompareSession } from '../src/compare';
import { parseCopybook } from '../src/copybook';
import { scanRdw, scanRdwAsync } from '../src/rdw';
import { ByteSource, PagedFileSource } from '../src/source';
import { ERR_VIEW, ORDER_VIEW, RdwSession } from '../src/session';
import { exportChunks } from '../src/export';
import { rec } from './helpers';

const copy = { name: 'r.cpy', copybook: parseCopybook('01 R. 05 KEY1 PIC X. 05 N PIC S9(3)V99.') };
function session(data: Uint8Array | ByteSource, crlf = false) {
  return new RdwSession(data, 'test.dat', { initialCopybook: copy }, scanRdw(data, {length: 6, crlf}));
}

function paged(t: import('node:test').TestContext, data: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), 'fixed-page-'));
  const file = join(dir, 'data.dat');
  writeFileSync(file, data);
  const source = PagedFileSource.open(file, {pageSize: 512, maxPages: 2});
  t.after(() => { source.close(); rmSync(dir, {recursive:true, force:true}); });
  return { source, file };
}

test('十亿条虚拟记录：打开不读正文，末行定位不展开索引，偏移超过 4 GiB', () => {
  const count = 1_000_000_000;
  const calls: number[] = [];
  const source = {
    size: count * 6 + 1,
    read(pos: number, n: number) {
      calls.push(pos);
      return Buffer.from('A1234P').subarray(0, n);
    },
    close() {},
  };
  const index = scanRdw(source, {length:6, crlf:false});
  for (const key of ['offsets','lengths','isError']) {
    Object.defineProperty(index, key, {get: () => assert.fail('展开了 ' + key)});
  }
  const s = new RdwSession(source, 'large.dat', {initialCopybook:copy}, index);
  Object.defineProperty(s.groups[0], 'entries', { get: () => assert.fail('展开了分组下标') });
  assert.equal(s.init().groups[0].count, count);
  assert.equal(s.count(ORDER_VIEW), count + 4);
  assert.deepEqual(calls, []);
  const last = s.getRows('L6', count-1, 2);
  assert.equal(last.length, 1);
  assert.deepEqual(calls, [count*6-6, count*6-5]);
  assert.equal(s.recordDump(count-1)?.offset, 5999999994);
  assert.equal(s.recordDump(count)?.offset, 6000000000);
  assert.deepEqual(s.getRows(ORDER_VIEW, count+2, 2), [...last, ...s.getRows(ERR_VIEW,0,1)]);
});

test('兼容数组与直接寻址一致，外部修改格式对象不影响索引', () => {
  const format = {length:6, crlf:true};
  const data = Buffer.from('A1234P\r\nB1234P\r\nXY');
  const index = scanRdw(data,format);
  format.length = 1;
  assert.deepEqual([...index.offsets],[0,8,16]);
  assert.deepEqual([...index.lengths],[6,6,2]);
  assert.deepEqual([...index.isError],[0,0,1]);
  const s = new RdwSession(data,'x',{},index);
  assert.deepEqual([...s.groups[0].entries],[0,1]);
  assert.deepEqual([...s.recordEntries()],[0,1]);
  assert.equal(s.bodyOffset(1),8);
});

test('判别字段开启、变更、关闭后，列定义、顺序表头和尾部错误不丢失', () => {
  const s = session(Buffer.from('A1234PB1234PA1234PX'));
  const original = s.getRows(ORDER_VIEW,0,100);
  assert.deepEqual(original.map(r=>r.t), ['hdr','hdr','hdr','rec','rec','rec','err']);
  s.setDiscriminator(6,{start:1,length:1,type:'text'});
  assert.deepEqual(s.groups.map(g=>[...g.entries]), [[0,2],[1]]);
  assert.equal(s.count(ORDER_VIEW),13);
  s.setDiscriminator(6,{start:2,length:1,type:'text'});
  assert.equal(s.count('L6=1'),3);
  s.setDiscriminator(6,null);
  assert.deepEqual(s.getRows(ORDER_VIEW,0,100),original);
  assert.equal(s.groups[0].copybook?.name,copy.name);
});

test('空文件和仅有残片的文件不产生空分组或多余表头', () => {
  for (const file of ['', 'x', '12345']) {
    const s = session(Buffer.from(file));
    assert.equal(s.groups.length,0);
    assert.equal(s.count(ORDER_VIEW), file ? 1 : 0);
    assert.deepEqual(s.getRows(ORDER_VIEW,0,8),s.getRows(ERR_VIEW,0,8));
  }
});

for (const crlf of [false, true]) {
  const mode = crlf ? 'CRLF' : '连续';
  const sep = crlf ? '\r\n' : '';
  test(mode + '：跨页批量解码、导出、错误数值及 HEX 与逐行读取一致', t => {
    const data = Buffer.from(Array.from({length:257}, (_,i) => ['A1234P','B0000@','C?????'][i%3]).join(sep));
    const {source} = paged(t,data);
    const s = session(source,crlf);
    const reference = session(data,crlf);
    let reads = 0;
    const read = source.readInto.bind(source);
    source.readInto = (pos, target) => { reads++; read(pos,target); };
    for (const start of [0,1,63,64,85,128,193,256,257]) {
      const before = reads;
      assert.deepEqual(s.getRows('L6',start,64), reference.getRows('L6',start,64));
      assert.equal(reads - before, start < 257 ? 1 : 0);
      assert.deepEqual(s.recordDump(start),reference.recordDump(start));
    }
    const opts = {format:'csv' as const, header:true, meta:true, position:true};
    assert.deepEqual([...exportChunks(s,'L6',opts,63)],[...exportChunks(reference,'L6',opts,63)]);
  });

  test(mode + '：跨块首尾差异、密集差异、可选末尾分隔符和单侧多余记录', t => {
    const n = 32771;
    const line = 'A1234P' + sep;
    const data = Buffer.from(line.repeat(n));
    const other = Buffer.from(line.repeat(n - 1).slice(0, (n-1)*line.length-sep.length));
    const changes = [0,16383,16384,32767,32768,n-2];
    for (const i of changes) other[i*line.length+5] = 64;
    const a = session(paged(t,data).source,crlf);
    const b = session(paged(t,other).source,crlf);
    for (const reverse of [false,true]) {
      const cmp = reverse ? new CompareSession(b,a) : new CompareSession(a,b);
      assert.equal(cmp.getStats().chg,changes.length);
      assert.equal(cmp.getStats().same,n-1-changes.length);
      assert.equal(cmp.getStats()[reverse?'b':'a'],1);
      assert.deepEqual(cmp.getRows(true,0,20).map(r=>r.t==='pair' && r.p), [...changes,n-1]);
      assert.equal(cmp.findDiff(false,0,1),16383);
      assert.deepEqual(cmp.dumpPair(16384).a?.bytes, (reverse?b:a).recordDump(16384)?.bytes);
      assert.equal(cmp.cellPair(16384,'a',1).a?.text,reverse?'1234@':'1234P');
    }
    const dense = session(Buffer.from(('B1234P'+sep).repeat(n)),crlf);
    assert.equal(new CompareSession(a,dense).count(true),n);
  });

  test(mode + '：随机长度、字节和差异集合与普通 RDW 逐条比较一致', () => {
    let seed = 1024;
    const random = () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0);
    for (let trial=0;trial<25;trial++) {
      const width = 1 + random()%48;
      const left = Array.from({length:random()%25},()=>Buffer.from(Array.from({length:width},()=>random()%256)));
      const right = left.map(b=>Buffer.from(b));
      if (trial%3===0) right.push(Buffer.alloc(width,65));
      if (trial%3===1) right.pop();
      for (const b of right) if (random()%3===0) b[random()%width]^=1;
      const make = (rows:Buffer[], fixed:boolean) => {
        const data = Buffer.concat(rows.map(b=>fixed?Buffer.concat([b,Buffer.from(sep)]):rec(b)));
        return new RdwSession(data,'test',{},fixed?scanRdw(data,{length:width,crlf}):undefined);
      };
      const actual = new CompareSession(make(left,true),make(right,true));
      const expected = new CompareSession(make(left,false),make(right,false));
      assert.deepEqual(actual.getStats(),expected.getStats());
      const statuses = (c:CompareSession) => c.getRows(false,0,50).map(r=>r.t==='pair'&&[r.st,r.da,r.db]);
      assert.deepEqual(statuses(actual),statuses(expected));
    }
  });
}

test('CRLF 批量校验在缓冲区边界检测首个错误，快照正确且可取消', async t => {
  const data = Buffer.from('A1234P\r\n'.repeat(50000));
  data[32768*8+7] = 0;
  const {source} = paged(t,data);
  const format = { length:6, crlf:true };
  const idx = await scanRdwAsync(source,{sliceMs:0},format);
  assert.equal(idx?.count,32769);
  assert.equal(idx?.errors.size,1);
  assert.equal(idx?.offsets[32768],32768*8);
  let partial = 0;
  const cancelled = await scanRdwAsync(source,{
    sliceMs:0, onSnapshot: snap=>{partial=snap.count;}, isCancelled:()=>partial>0,
  },format);
  assert.equal(cancelled,undefined);
  assert.equal(partial,16384);
});

test('取消重新比较时保留旧的过滤结果和比较方式', async () => {
  const a = session(Buffer.from('A1234P'.repeat(20000)));
  const b = session(Buffer.from('A1234@'.repeat(20000)));
  const c = new CompareSession(a,b,false);
  c.configure('index',[],['N']);
  assert.equal(c.count(true),0);
  let stop = false;
  assert.equal(await c.configureAsync('index',[],{
    sliceMs:0, onProgress:()=>{stop=true;}, isCancelled:()=>stop,
  },[]),false);
  assert.equal(c.count(true),0);
  assert.deepEqual(c.ignore,['N']);
});

test('文件读取期间被截断或关闭时不会返回旧缓冲内容', t => {
  const {source,file} = paged(t,Buffer.from('A1234P'.repeat(10)));
  const s = session(source);
  truncateSync(file,10);
  assert.throws(()=>s.getRows('L6',0,10),/Unexpected end/);
  assert.throws(()=>source.readInto(-1,new Uint8Array(1)),RangeError);
  source.close();
  assert.throws(()=>source.readInto(0,new Uint8Array(1)),/closed/);
});
