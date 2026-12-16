/**
 * 一个已打开文件的数据模型：持有字节数据源（内存或分页大文件）、RDW 索引、按长度分组的结果，
 * 并按需（虚拟滚动）解码出行数据。不依赖 VS Code，便于测试。
 */
import { t } from './i18n';
import { ByteSource, toByteSource } from './source';
import { RdwIndex, ScanProgress, scanRdw, scanRdwAsync, fixedOffset, RDW_SIZE } from './rdw';
import { LayoutSelection } from './copybook';
import { Column, MismatchMode, buildColumns, displayWidth } from './layout';
import { SUPPORTED_ENCODINGS, createDecoder, dumpChars, sanitize, toHex } from './decode';
import { decodePacked, decodeNumeric, decodeZoned, NumericOptions } from './numeric';
import { segmentBody, formatSegments, plainSegments } from './autodetect';
import { Discriminator, CopybookRef, SessionOptions, Group, InitPayload, RecRow, ErrRow, Row, CellInfo, DumpField, DumpInfo, DUMP_ERROR_LIMIT, ERR_VIEW, ORDER_VIEW } from './sessionTypes';
import { DiscValueCache } from './discValue';

export function discriminatorLabel(d: Discriminator): string {
  return t('disc.label', { from: d.start, to: d.start + d.length - 1, type: d.type === 'comp3' ? 'COMP-3' : t('disc.text') });
}

const fmtOffset = (n: number): string => '0x' + n.toString(16).toUpperCase().padStart(8, '0');

function sequentialEntries(count: number): Uint32Array {
  const entries = new Uint32Array(count);
  for (let i = 0; i < count; i++) entries[i] = i;
  return entries;
}

export class RdwSession {
  readonly source: ByteSource;
  readonly index: RdwIndex;
  readonly groups: Group[] = [];
  /** 长度 → 判别字段 */
  private discriminators = new Map<number, Discriminator>();
  /** 分组键 → 已指定的 copybook（重新分组后保留） */
  private assigned = new Map<string, { ref: CopybookRef | null; loadError?: string; auto?: boolean }>();
  /** 分组键 → 布局选择（重新分组后保留） */
  private selections = new Map<string, LayoutSelection>();
  private errorEntries: Uint32Array = new Uint32Array(0);
  private entryGroup: Int32Array = new Int32Array(0);
  private readonly validCount: number;
  private direct = false;
  private displayRows: Int32Array = new Int32Array(0);
  private decoder: TextDecoder;
  private encoding: string;
  private mismatch: MismatchMode;
  private numOpts: NumericOptions;
  private autoPacked: boolean;
  /**
   * 「整条正文」列宽的测量结果（分组键、位置、编码、COMP-3 自动识别 → 列宽）。
   * 打开文件时同一个分组会因分组、布局、copybook 的设置被刷新好几次，抽样解码每次要几十毫秒。
   */
  private bodyWidths = new Map<string, number>();

  constructor(
    input: Uint8Array | ByteSource,
    private readonly fileName: string,
    opts: SessionOptions = {},
    precomputedIndex?: RdwIndex
  ) {
    this.source = toByteSource(input);
    this.encoding = opts.encoding ?? 'shift_jis';
    this.decoder = createDecoder(this.encoding) ?? createDecoder('shift_jis')!;
    if (!createDecoder(this.encoding)) {
      this.encoding = 'shift_jis';
    }
    this.mismatch = opts.mismatch ?? 'lenient';
    const binaryLittle = opts.binaryEndian === 'little';
    this.numOpts = {
      binaryLittleEndian: binaryLittle,
      comp5LittleEndian: opts.comp5Endian ? opts.comp5Endian === 'little' : binaryLittle,
      floatFormat: opts.floatFormat ?? 'ieee',
    };
    this.autoPacked = opts.autoPacked ?? true;
    this.index = precomputedIndex ?? scanRdw(this.source);
    this.validCount = this.index.count - this.index.errors.size;
    if (this.index.fixed && opts.initialCopybook) {
      this.assigned.set(RdwSession.groupKey(this.index.fixed.length), { ref: opts.initialCopybook });
    }
    this.buildGroups();
  }

  /**
   * 异步创建会话（在扫描超大文件时定期交还事件循环、支持进度显示与取消）。
   * 若取消则返回 undefined（注意调用方应自行 close 传入的 ByteSource）。
   */
  static async createAsync(
    input: Uint8Array | ByteSource,
    fileName: string,
    opts: SessionOptions = {},
    progress: ScanProgress = {}
  ): Promise<RdwSession | undefined> {
    const src = toByteSource(input);
    const index = await scanRdwAsync(src, progress);
    if (!index) {
      return undefined;
    }
    return new RdwSession(src, fileName, opts, index);
  }

  /** 界面上可以切换的设置（文字编码、长度不一致时的处理、COMP-3 自动识别）的当前值 */
  currentOptions(): Pick<SessionOptions, 'encoding' | 'mismatch' | 'autoPacked'> {
    return { encoding: this.encoding, mismatch: this.mismatch, autoPacked: this.autoPacked };
  }

  /** 关闭底层文件句柄（内存模式下无操作） */
  close(): void {
    this.source.close();
  }

  static groupKey(length: number, value?: string): string {
    return value === undefined ? `L${length}` : `L${length}=${value}`;
  }

  private discCaches(): Map<number, DiscValueCache> {
    const caches = new Map<number, DiscValueCache>();
    for (const [len, d] of this.discriminators) {
      caches.set(len, new DiscValueCache(d, this.decoder));
    }
    return caches;
  }

  /** 读取判别字段的值（优先走字节哈希缓存，避免大量记录重复解码） */
  private discValue(entry: number, d: Discriminator, cache?: DiscValueCache): string {
    const bodyLen = this.bodyLength(entry);
    if (d.start - 1 + d.length > bodyLen) {
      return t('disc.outOfRange');
    }
    const base = this.bodyOffset(entry) + d.start - 1;
    const bytes = this.source.read(base, d.length);
    if (cache) {
      return cache.get(bytes);
    }
    if (d.type === 'comp3') {
      const signed = (bytes[bytes.length - 1] & 0x0f) !== 0xf;
      const r = decodePacked(bytes, 0, signed);
      return r.ok ? r.text : t('disc.invalid', { hex: toHex(bytes) });
    }
    return sanitize(this.decoder.decode(bytes)).trimEnd() || t('disc.blank');
  }

  private buildGroups(): void {
    const { index } = this;
    const total = index.count;
    this.direct = !!index.fixed && !this.discriminators.has(index.fixed.length);
    if (index.fixed && this.direct) {
      this.entryGroup = new Int32Array(0);
      this.displayRows = new Int32Array(0);
      this.errorEntries = Uint32Array.from(index.errors.keys());
      const n = this.validCount;
      if (n) {
        const length = index.fixed.length;
        const key = RdwSession.groupKey(length);
        const a = this.assigned.get(key);
        let entries: Uint32Array | undefined;
        const group: Group = {
          key, length,
          get entries() { return entries ??= sequentialEntries(n); },
          copybook: a?.ref ?? null, loadError: a?.loadError, auto: !!a?.auto,
          columns: [], banner: { level: 'warn', text: '' },
          layoutSel: this.selections.get(key) ?? {}, choices: [],
        };
        this.groups.push(group);
        this.refreshGroup(group);
      }
      return;
    }
    if (this.entryGroup.length !== total) this.entryGroup = new Int32Array(total);
    const caches = this.discriminators.size > 0 ? this.discCaches() : undefined;

    // 第一遍：确定每个条目的分组下标与各分组容量（用 TypedArray 代替巨型 number[] 列表）
    const byKey = new Map<string, { gi: number; length: number; value?: string; count: number }>();
    let errCount = 0;
    for (let e = 0; e < total; e++) {
      if (this.isError(e)) {
        this.entryGroup[e] = -1;
        errCount++;
        continue;
      }
      const length = this.bodyLength(e);
      const d = this.discriminators.get(length);
      const value = d ? this.discValue(e, d, caches?.get(length)) : undefined;
      const key = RdwSession.groupKey(length, value);
      let slot = byKey.get(key);
      if (!slot) {
        slot = { gi: byKey.size, length, value, count: 0 };
        byKey.set(key, slot);
      }
      slot.count++;
      this.entryGroup[e] = slot.gi;
    }

    // 预分配精确大小的 TypedArray
    this.errorEntries = new Uint32Array(errCount);
    const groupEntries: Uint32Array[] = [];
    const groupCursors = new Uint32Array(byKey.size);
    for (const [, slot] of byKey) {
      groupEntries.push(new Uint32Array(slot.count));
    }

    // 第二遍：填充 entries 与计算 ORDER 视图的总行数
    let errPos = 0;
    let orderLen = 0;
    let lastGi = -1;
    for (let e = 0; e < total; e++) {
      const gi = this.entryGroup[e];
      if (gi < 0) {
        this.errorEntries[errPos++] = e;
      } else {
        groupEntries[gi][groupCursors[gi]++] = e;
        if (gi !== lastGi) {
          orderLen += 3;
          lastGi = gi;
        }
      }
      orderLen++;
    }

    for (const [key, slot] of byKey) {
      const a = this.assigned.get(key);
      const g: Group = {
        key,
        length: slot.length,
        value: slot.value,
        entries: groupEntries[slot.gi],
        copybook: a?.ref ?? null,
        loadError: a?.loadError,
        auto: !!a?.auto,
        columns: [],
        banner: { level: 'warn', text: '' },
        layoutSel: this.selections.get(key) ?? {},
        choices: [],
      };
      this.groups.push(g);
      this.refreshGroup(g);
    }

    // 文件顺序视图：分组（即 copybook）切换时插入 3 行表头（直接写入 Int32Array，零中间数组）
    const display = new Int32Array(orderLen);
    let dp = 0;
    lastGi = -1;
    for (let e = 0; e < total; e++) {
      const gi = this.entryGroup[e];
      if (gi >= 0 && gi !== lastGi) {
        for (let k = 0; k < 3; k++) {
          display[dp++] = -1 - (gi * 3 + k);
        }
        lastGi = gi;
      }
      display[dp++] = e;
    }
    this.displayRows = display;
  }

  private rebuild(): void {
    this.groups.length = 0;
    this.buildGroups();
  }

  private refreshGroup(g: Group): void {
    const set = buildColumns(g.length, g.copybook, this.mismatch, g.loadError, g.layoutSel);
    g.columns = set.columns;
    g.banner = set.banner;
    g.choices = set.choices;
    const d = this.discriminators.get(g.length);
    if (g.auto && g.copybook) {
      g.banner = { ...g.banner, text: t('banner.autoPrefix', { name: g.copybook.name }) + g.banner.text };
    }
    if (g.value !== undefined && d) {
      g.banner = { ...g.banner, text: t('disc.bannerPrefix', { label: discriminatorLabel(d), value: g.value }) + g.banner.text };
    }
    this.fitBodyWidth(g);
  }

  /**
   * 「整条正文」列：按抽样记录的实际显示内容确定列宽。
   * 自动识别 COMP-3 后显示文字可能比字节数长（[+11850] 比 3 字节长），末尾空格则不显示，
   * 所以按字节数估算会截断或留下大片空白。抽样（开头 100 条 + 均匀分布 100 条）可让列宽稳定，不随滚动变化。
   */
  private fitBodyWidth(g: Group): void {
    const col = g.columns.find((c) => c.kind === 'body');
    if (!col) {
      return;
    }
    const n = this.direct ? this.validCount : g.entries.length;
    const key = `${g.key}|${n}|${col.start}|${col.len}|${col.pic}|${this.encoding}|${this.autoPacked}`;
    const known = this.bodyWidths.get(key);
    if (known !== undefined) {
      col.width = known;
      return;
    }
    const picks = new Set<number>();
    for (let i = 0; i < Math.min(n, 100); i++) {
      picks.add(i);
    }
    const step = Math.max(1, Math.floor(n / 100));
    for (let i = 0; i < n; i += step) {
      picks.add(i);
    }
    // 远距离抽样只读记录本身，避免为 100 个样本载入 100 个整页。
    const sample = this.index.fixed && this.source.readInto ? new Uint8Array(col.len) : undefined;
    let max = 0;
    for (const i of picks) {
      const entry = this.direct ? i : g.entries[i];
      if (sample) this.source.readInto!(this.bodyOffset(entry) + col.start - 1, sample);
      const text = plainSegments(this.decodeCell(col, sample ?? this.slice(entry, col)).text);
      max = Math.max(max, displayWidth(text));
    }
    col.width = Math.min(Math.max(max + 2, displayWidth(col.pic) + 2, 6), 3000);
    this.bodyWidths.set(key, col.width);
  }

  groupByKey(key: string): Group | undefined {
    return this.groups.find((g) => g.key === key);
  }

  /**
   * 为某个分组指定 copybook。value 为判别字段的值；未按字段值区分时省略。
   * 指定结果按分组键记住，重新分组后仍然有效。
   * auto=true 表示没有保存的设置、按长度自动选择（提示条中注明）。
   */
  setCopybook(length: number, ref: CopybookRef | null, loadError?: string, value?: string, auto = false): void {
    const key = RdwSession.groupKey(length, value);
    this.assigned.set(key, { ref, loadError, auto });
    const g = this.groupByKey(key);
    if (!g) {
      return;
    }
    g.copybook = ref;
    g.loadError = loadError;
    g.auto = auto && !!ref;
    this.refreshGroup(g);
  }

  /**
   * 切换布局（REDEFINES 或同长度的多个 01）。value 为判别字段的值；未按字段值区分时省略。
   * option 为 undefined 时恢复默认。
   */
  setLayout(length: number, id: string, option: string | undefined, value?: string): void {
    const key = RdwSession.groupKey(length, value);
    const sel = { ...(this.selections.get(key) ?? {}) };
    if (option === undefined) {
      delete sel[id];
    } else {
      sel[id] = option;
    }
    this.selections.set(key, sel);
    const g = this.groupByKey(key);
    if (g) {
      g.layoutSel = sel;
      this.refreshGroup(g);
    }
  }

  /** 一次设置某个分组的全部布局选择（从配置恢复时使用） */
  setLayoutSelection(length: number, sel: LayoutSelection, value?: string): void {
    const key = RdwSession.groupKey(length, value);
    this.selections.set(key, { ...sel });
    const g = this.groupByKey(key);
    if (g) {
      g.layoutSel = { ...sel };
      this.refreshGroup(g);
    }
  }

  getDiscriminator(length: number): Discriminator | undefined {
    return this.discriminators.get(length);
  }

  /** 按判别字段区分（d=null 取消）；会重新分组 */
  setDiscriminator(length: number, d: Discriminator | null): void {
    const cur = this.discriminators.get(length);
    if (JSON.stringify(cur ?? null) === JSON.stringify(d)) {
      return;
    }
    if (d) {
      this.discriminators.set(length, d);
    } else {
      this.discriminators.delete(length);
    }
    this.rebuild();
  }

  /** 预览：某个长度的记录在判别字段上有哪些值、各多少条（按条数从多到少） */
  discriminatorValues(length: number, d: Discriminator): Array<{ value: string; count: number }> {
    const counts = new Map<string, number>();
    const cache = new DiscValueCache(d, this.decoder);
    for (let e = 0; e < this.index.count; e++) {
      if (!this.isError(e) && this.bodyLength(e) === length) {
        const v = this.discValue(e, d, cache);
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    return [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
  }

  setEncoding(label: string): boolean {
    const d = createDecoder(label);
    if (!d) {
      return false;
    }
    this.decoder = d;
    this.encoding = label;
    if ([...this.discriminators.values()].some((x) => x.type === 'text')) {
      this.rebuild();
    } else {
      this.groups.forEach((g) => this.fitBodyWidth(g));
    }
    return true;
  }

  setAutoPacked(on: boolean): void {
    this.autoPacked = on;
    this.groups.forEach((g) => this.fitBodyWidth(g));
  }

  setMismatchMode(mode: MismatchMode): void {
    this.mismatch = mode;
    for (const g of this.groups) {
      this.refreshGroup(g);
    }
  }

  init(): InitPayload {
    return {
      type: 'init',
      fileName: this.fileName,
      ...(this.index.fixed && { fixed: this.index.fixed }),
      size: this.index.size,
      encoding: this.encoding,
      encodings: SUPPORTED_ENCODINGS,
      total: this.index.count,
      errorCount: this.errorEntries.length,
      orderCount: this.orderCount(),
      mismatch: this.mismatch,
      autoPacked: this.autoPacked,
      groups: this.groups.map((g) => ({
        key: g.key,
        length: g.length,
        value: g.value ?? null,
        discLabel: g.value !== undefined && this.discriminators.has(g.length) ? discriminatorLabel(this.discriminators.get(g.length)!) : null,
        count: this.direct ? this.validCount : g.entries.length,
        copybookName: g.copybook ? g.copybook.name : null,
        auto: g.auto,
        banner: g.banner,
        columns: g.columns,
        choices: g.choices,
      })),
    };
  }

  /** 某条记录中某一列的字节 */
  slice(entry: number, col: Column): Uint8Array {
    const base = this.bodyOffset(entry) + (col.start - 1);
    return this.source.read(base, col.len);
  }

  /** 单元格的显示文字和是否标橙 */
  cell(entry: number, col: Column): { text: string; warn: boolean; zoned?: string } {
    return this.decodeCell(col, this.slice(entry, col));
  }

  private decodeCell(col: Column, bytes: Uint8Array): { text: string; warn: boolean; zoned?: string } {
    if (col.kind === 'missing') {
      return { text: '—', warn: true };
    }
    if (col.type === 'bin') {
      if (col.kind === 'partial') {
        return { text: toHex(bytes), warn: true };
      }
      // COMP-3 / COMP 等解码成数值。非法 → 十六进制并标橙；可疑（超出 PIC 位数等）→ 数值并标橙
      const d = decodeNumeric(bytes, col, this.numOpts);
      if (!d) {
        return { text: toHex(bytes), warn: false };
      }
      return d.ok ? { text: d.text, warn: !!d.suspect } : { text: toHex(bytes), warn: true };
    }
    if (col.kind === 'body' && this.autoPacked) {
      // 没有 copybook：自动识别 COMP-3，其余按文字 / 十六进制显示
      const sjis = /shift|sjis|31j/i.test(this.encoding);
      return { text: formatSegments(bytes, segmentBody(bytes, sjis), this.decoder).trimEnd(), warn: false };
    }
    const raw = this.decoder.decode(bytes);
    let warn = col.kind === 'partial' || col.kind === 'extra' || raw.includes('\ufffd');
    const zoned = col.type === 'num' && col.kind === 'field' ? decodeZoned(bytes, col) : undefined;
    if (zoned && !zoned.ok) {
      // 外部十进制：空格、符号位置错误等都视为非法（原样显示并标橙）
      warn = true;
    }
    // 整条正文（关闭自动识别时）去掉末尾空格，避免右侧大片空白；拆分的字段保留原始长度以便看清补位
    const text = sanitize(raw);
    if (zoned?.ok && (col.signed || col.scale)) return { text, warn, zoned: zoned.text };
    return { text: col.kind === 'body' ? text.trimEnd() : text, warn };
  }

  private recRow(g: Group, entry: number, body?: Uint8Array): RecRow {
    const c: string[] = [];
    const w: number[] = [];
    let zoned: RecRow["zoned"];
    g.columns.forEach((col, i) => {
      const r = body
        ? this.decodeCell(col, body.subarray(col.start - 1, col.start - 1 + col.len))
        : this.cell(entry, col);
      c.push(r.text);
      if (r.zoned !== undefined) (zoned ??= {})[i] = r.zoned;
      if (r.warn) {
        w.push(i);
      }
    });
    return { t: 'rec', ...(zoned && { zoned }), e: entry, o: this.recordOffset(entry), g: g.key, c, w };
  }

  private errRow(entry: number): ErrRow {
    return {
      t: 'err',
      e: entry,
      o: this.recordOffset(entry),
      g: ERR_VIEW,
      c: [fmtOffset(this.recordOffset(entry)), String(this.bodyLength(entry)), this.index.errors.get(entry) ?? ''],
    };
  }

  /** 某个条目的行数据（正常记录或错误条目） */
  entryRow(entry: number): Row {
    if (this.isError(entry)) {
      return this.errRow(entry);
    }
    return this.recRow(this.groups[this.direct ? 0 : this.entryGroup[entry]], entry);
  }

  private orderCount(): number {
    return this.direct ? this.index.count + (this.validCount ? 3 : 0) : this.displayRows.length;
  }

  count(view: string): number {
    if (view === ORDER_VIEW) {
      return this.orderCount();
    }
    if (view === ERR_VIEW) {
      return this.errorEntries.length;
    }
    const g = this.groupByKey(view);
    return g ? (this.direct ? this.validCount : g.entries.length) : 0;
  }

  getRows(view: string, start: number, count: number): Row[] {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count <= 0) return [];
    const total = this.count(view);
    const end = Math.min(total, start + count);
    const rows: Row[] = [];
    const first = Math.max(0, start);
    const fixed = this.index.fixed;
    // 固定长分组内的请求是连续区间。一次读取整屏，避免跳页时读入无关的 1 MiB。
    if (this.direct && fixed && this.source.readInto && view === this.groups[0]?.key) {
      const stop = Math.min(end, this.validCount);
      const stride = fixed.length + (fixed.crlf ? 2 : 0);
      const size = (stop - first - 1) * stride + fixed.length;
      if (stop > first && size <= 262144) {
        const block = new Uint8Array(size);
        this.source.readInto(first * stride, block);
        for (let i = first, pos = 0; i < stop; i++, pos += stride) {
          rows.push(this.recRow(this.groups[0], i, block.subarray(pos, pos + fixed.length)));
        }
        return rows;
      }
    }
    for (let i = first; i < end; i++) {
      if (view === ORDER_VIEW) {
        // 单分组顺序视图开头三行是表头，空文件和只有错误的文件没有表头。
        const v = this.direct ? (this.validCount ? (i < 3 ? -1 - i : i - 3) : i) : this.displayRows[i];
        if (v >= 0) {
          rows.push(this.entryRow(v));
        } else {
          const code = -1 - v;
          rows.push({ t: 'hdr', g: this.groups[Math.floor(code / 3)].key, k: code % 3 });
        }
      } else if (view === ERR_VIEW) {
        rows.push(this.errRow(this.errorEntries[i]));
      } else {
        const g = this.groupByKey(view);
        if (g) {
          rows.push(this.recRow(g, this.direct ? i : g.entries[i]));
        }
      }
    }
    return rows;
  }

  cellInfo(groupKey: string, entry: number, colIndex: number): CellInfo | undefined {
    const g = this.groupByKey(groupKey);
    if (!g || !Number.isSafeInteger(colIndex) || this.groupOfEntry(entry) !== g) {
      return undefined;
    }
    const col = g.columns[colIndex];
    if (!col) {
      return undefined;
    }
    const r = this.cell(entry, col);
    return {
      name: col.name,
      pic: col.pic,
      start: col.start,
      len: col.len,
      value: col.type === 'num' && col.kind === 'field' ? decodeZoned(this.slice(entry, col), col).text || undefined : undefined,
      text: plainSegments(r.text),
      hex: toHex(this.slice(entry, col)),
      warn: r.warn,
    };
  }

  /** 条目所属的分组（错误条目为 undefined） */
  groupOfEntry(entry: number): Group | undefined {
    if (!Number.isSafeInteger(entry) || entry < 0 || entry >= this.index.count) return undefined;
    if (this.direct) return entry < this.validCount ? this.groups[0] : undefined;
    const gi = this.entryGroup[entry];
    return gi >= 0 ? this.groups[gi] : undefined;
  }

  /** 若数据源为完整内存缓冲区则直接返回（供零拷贝加速），分页文件模式下为 undefined */
  get raw(): Uint8Array | undefined {
    return this.source.raw;
  }

  private isError(entry: number): boolean {
    return this.index.fixed ? entry >= this.validCount : !!this.index.isError[entry];
  }

  private recordOffset(entry: number): number {
    return this.index.fixed ? fixedOffset(this.index.fixed, this.validCount, entry) : this.index.offsets[entry];
  }

  /** 记录正文在文件中的起始偏移 */
  bodyOffset(entry: number): number {
    return this.recordOffset(entry) + (this.index.fixed ? 0 : RDW_SIZE);
  }

  /** 记录正文的长度 */
  bodyLength(entry: number): number {
    if (!this.index.fixed) return this.index.lengths[entry];
    return entry < this.validCount ? this.index.fixed.length : Math.min(0xffffffff, this.index.size - this.recordOffset(entry));
  }

  /** 记录正文 */
  body(entry: number): Uint8Array {
    return this.source.read(this.bodyOffset(entry), this.bodyLength(entry));
  }

  /** 正常记录（非错误条目）的条目序号，按文件顺序返回紧凑的 Uint32Array */
  recordEntries(): Uint32Array {
    if (this.index.fixed) return sequentialEntries(this.validCount);
    const total = this.index.count;
    const okCount = total - this.errorEntries.length;
    const out = new Uint32Array(okCount);
    let p = 0;
    for (let e = 0; e < total; e++) {
      if (!this.isError(e)) {
        out[p++] = e;
      }
    }
    return out;
  }

  /** 十六进制 dump：正常记录为正文（另附前后 RDW），错误条目为跳过的字节 */
  recordDump(entry: number): DumpInfo | undefined {
    if (!Number.isSafeInteger(entry) || entry < 0 || entry >= this.index.count) {
      return undefined;
    }
    const offset = this.recordOffset(entry);
    if (this.isError(entry)) {
      const len = Math.min(this.bodyLength(entry), DUMP_ERROR_LIMIT);
      const bytes = this.source.read(offset, len).slice();
      return {
        entry,
        offset,
        groupKey: null,
        error: this.index.errors.get(entry) ?? '',
        front: null,
        back: null,
        bytes: Array.from(bytes),
        chars: dumpChars(bytes, this.decoder),
        fields: [],
        truncated: this.bodyLength(entry) > len,
      };
    }
    const g = this.groupOfEntry(entry)!;
    const bodyLen = this.bodyLength(entry);
    // 先分别拷贝前后 RDW 与正文，避免跨页读取时共享暂存缓冲区互相覆盖
    const front = this.index.fixed ? null : toHex(this.source.read(offset, RDW_SIZE));
    const end = offset + RDW_SIZE + bodyLen;
    const back = this.index.fixed ? null : toHex(this.source.read(end, RDW_SIZE));
    const body = this.body(entry).slice();
    const fields: DumpField[] = [];
    g.columns.forEach((c, i) => {
      if (c.kind !== 'missing' && c.len > 0) {
        fields.push({ name: c.name, start: c.start, len: c.len, col: i });
      }
    });
    return {
      entry,
      offset,
      groupKey: g.key,
      error: null,
      front,
      back,
      bytes: Array.from(body),
      chars: dumpChars(body, this.decoder),
      fields,
      truncated: false,
    };
  }
}

export * from './sessionTypes';
