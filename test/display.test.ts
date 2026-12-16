import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseCopybook } from '../src/copybook';
import { RdwSession } from '../src/session';
import { ascii, rec } from './helpers';

const web = { window: {} as any, document: { createElement: () => ({ getContext: () => ({}) }) } };
runInNewContext(readFileSync('media/common.js', 'utf8'), web);
const { displayText, cellHtml } = web.window.RdwCommon;
const prefs = { numbers: true, dates: true };
const field = { kind: 'field', type: 'num', name: 'ORDER-DATE' };

test('日期格式验证闰日、时间范围，保留编号和无效值', () => {
  assert.equal(displayText('20240229', field, prefs), '2024-02-29');
  assert.equal(displayText('20240229235959', field, prefs), '2024-02-29 23:59:59');
  for (const s of ['20230229', '20241301', '20240101240000', '00000000']) {
    assert.equal(displayText(s, field, prefs), s);
  }
  assert.equal(displayText('20240229', { ...field, name: 'CUST-ID' }, prefs), '20240229');
});

test('千分位不丢失精度，空白标记只处理末尾', () => {
  const col = { ...field, name: 'AMOUNT' };
  assert.equal(displayText('-123456789012345678.00', col, prefs), '-123,456,789,012,345,678.00');
  assert.equal(displayText('0001234', col, {}), '0001234');
  assert.equal(displayText('0001234', { ...field, name: 'ID' }, prefs), '0001234');
  assert.equal(cellHtml('A B 　', field, false), 'A B');
  assert.match(cellHtml('A B 　', field, true), /·□/);
});

test('分组路径区分 OCCURS，区域十进制保留原文', () => {
  const s = new RdwSession(rec(ascii('1234P1234@X')), 'sample.dat');
  const copybook = parseCopybook(`
    01 ROOT-REC.
      05 ITEM OCCURS 2.
        10 COST.
          15 AMOUNT PIC S9(3)V99.
      05 FLAG PIC X.
  `);
  s.setCopybook(11, { name: 'sample.cpy', copybook });
  const g = s.groups[0];
  assert.deepEqual(g.columns.map(c => c.groupPath), ['ITEM(1) › COST', 'ITEM(2) › COST', undefined]);
  const row = s.getRows(g.key, 0, 1)[0];
  assert.ok(row.t === 'rec');
  assert.equal(row.c[0], '1234P');
  assert.equal(displayText(row.c[0], g.columns[0], prefs, row.zoned?.[0]), '-123.40');
});

test('世纪闰年、大小月和年末边界', () => {
  for (const [date, expected] of [
    ['19000229', '19000229'], ['20000229', '2000-02-29'], ['21000229', '21000229'],
    ['20240430', '2024-04-30'], ['20240431', '20240431'], ['20240001', '20240001'],
    ['20240100', '20240100'], ['99991231235959', '9999-12-31 23:59:59'],
    ['20240101000000', '2024-01-01 00:00:00'],
  ]) assert.equal(displayText(date, field, prefs), expected, date);
});

test('异常时间、非数字、缺位、超长和日期开关关闭时不改写', () => {
  for (const s of ['20240101236000', '20240101235960', '2024010', '202401010', '202401010000000',
    '2024O101', ' 20240101', '', '        ', '２０２４０１０１']) {
    assert.equal(displayText(s, field, prefs), s);
  }
  assert.equal(displayText('20240101', field, { dates: false }), '20240101');
  assert.equal(displayText('20240101', { ...field, name: '生年月日' }, prefs), '2024-01-01');
  assert.equal(displayText('20240101', { ...field, name: 'ITEM-DATE(2,3)' }, prefs), '2024-01-01');
});

test('千分位边界、符号、零和小数末尾零', () => {
  const amount = { ...field, name: 'TOTAL' };
  for (const [text, expected] of [
    ['000','0'], ['-0.00','-0.00'], ['+000999.90','+999.90'], ['1000','1,000'],
    ['999999','999,999'], ['1000000','1,000,000'], ['0.0000001','0.0000001'],
    ['123.4.5','123.4.5'], ['1.2e+9','1.2e+9'], ['??','??'], ['12 34','12 34'],
  ]) assert.equal(displayText(text, amount, prefs), expected);
});

test('缺失、截断、可疑、无定义列不使用数值或日期格式', () => {
  for (const override of [{ kind: 'missing' }, { kind: 'partial' }, { kind: 'body' },
    { kind: 'extra' }, { suspect: true }]) {
    assert.equal(displayText('20240229', { ...field, ...override }, prefs), '20240229');
    assert.equal(displayText('0001P', { ...field, name: 'AMT', ...override }, prefs, '-0.10'), '0001P');
  }
});

test('字符列保留中间空格，HTML 特殊字符和控制字符安全显示', () => {
  const col = { ...field, type: 'alnum' };
  assert.equal(cellHtml(' 　', col, false), '');
  assert.equal(cellHtml('A　B  ', col, false), 'A　B');
  assert.equal(cellHtml('<b>&"', col), '&lt;b&gt;&amp;&quot;');
  assert.match(cellHtml('␀', col), /class="cc"/);
});

test('隐藏字段表达式无效或为空时保留所有列，有效时不误伤相似名称', () => {
  const { compileHide } = web.window.RdwCommon;
  assert.equal(compileHide('['), null);
  assert.equal(compileHide(''), null);
  const re = compileHide('^FILLER$');
  assert.ok(re.test('filler'));
  assert.ok(!re.test('NON-FILLER'));
});

const { dumpHtml } = web.window.RdwCommon;
const dump = (bytes: number[]) => new RdwSession(rec(bytes), 'dump.dat').recordDump(0)!;

test('HEX 行宽边界不丢字节、不生成重复的可点击字节', () => {
  for (const n of [0, 1, 7, 8, 9, 15, 16, 17, 31, 32, 33]) {
    const bytes = Array.from({ length:n }, (_, i) => 255 - i);
    const html = dumpHtml(dump(bytes));
    const cells = [...html.matchAll(/class="b[^"]*" data-i="(\d+)">([A-F0-9]{2})</g)];
    assert.deepEqual(cells.map(m => Number(m[1])), bytes.map((_, i) => i));
    assert.deepEqual(cells.map(m => parseInt(m[2],16)), bytes);
    assert.equal((html.match(/class="dline"/g) || []).length, Math.ceil(n / 16));
  }
});

test('HEX 第 8 字节分隔、跨行选区、单字节字段和两侧长度差异', () => {
  const d = dump(Array(18).fill(65));
  d.fields = [
    { name: 'A', col: 0, start: 1, len: 8 },
    { name: 'B', col: 2, start: 9, len: 9 },
    { name: 'C', col: 3, start: 18, len: 1 },
  ];
  const html = dumpHtml(d, { selCol: 2, other: d.bytes.slice(0,17) });
  assert.match(html, /class="b fb fst fs g8" data-i="8"/);
  assert.match(html, /class="b fb fen fs" data-i="16"/);
  assert.match(html, /class="b fa fst fen dd" data-i="17"/);
  assert.equal((html.match(/\bfs\b/g) || []).length, 18);
  assert.doesNotMatch(dumpHtml(d, { selCol: 1 }), /\bfs\b/);
  assert.match(dumpHtml(dump(Array(9).fill(65))), /g8c" data-i="8"/);
});

test('Shift_JIS 字符跨 16 字节换行时只显示一次，下一行留出续字节', () => {
  const html = dumpHtml(dump([...Array(15).fill(65), 0x82, 0xa0, 66]));
  assert.equal((html.match(/あ/g) || []).length, 1);
  assert.match(html, /class="t w1[^"]*" data-i="16"><\/span>/);
  assert.match(html, /data-i="17">B</);
});

test('HEX 空提示、损坏信息和正文中的特殊字符均转义', () => {
  assert.match(dumpHtml(null, { empty: '<empty>' }), /&lt;empty&gt;/);
  const d = dump([...ascii('<>&')]);
  d.error = '<invalid>';
  const html = dumpHtml(d);
  assert.match(html, /&lt;invalid&gt;/);
  assert.doesNotMatch(html, /<invalid>/);
  assert.match(html, /data-i="0">&lt;</);
});
