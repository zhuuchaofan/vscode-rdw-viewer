/** 用本机 Chromium 渲染实际 Webview。模拟 VS Code 消息通道，数据来自真实会话。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { scanRdw } from '../src/rdw';
import { RdwSession } from '../src/session';
import { CompareSession } from '../src/compare';
import { parseCopybook } from '../src/copybook';
import { uiStrings } from '../src/i18n';
import { ascii, rec } from './helpers';

function session(name: string, pad: string, fixed = false) {
  const body = ascii('20240229' + pad + '1234P');
  const s = fixed ? new RdwSession(body, name, {}, scanRdw(body, { length: 14, crlf: false }))
    : new RdwSession(rec(body), name);
  const copybook = parseCopybook(`
    01 REC.
      05 INFO.
        10 ORDER-DATE PIC 9(8).
        10 FILLER PIC X.
      05 AMOUNT PIC S9(3)V99.
  `);
  s.setCopybook(14, { name: 'test.cpy', copybook });
  return s;
}

const a = session('a.dat', 'A');
const b = session('b.dat', 'B');
const compare = new CompareSession(a, b);
const shared = { gen: 1, hiddenPattern: '^FILLER$', strings: uiStrings() };
const fixed = session('fixed.dat', 'F', true);
const fixtures = {
  fixed: {
    init: { ...fixed.init(), ...shared }, rows: fixed.getRows(fixed.groups[0].key, 0, 64),
    dump: fixed.recordDump(0),
  },
  main: {
    init: { ...a.init(), ...shared }, rows: a.getRows(a.groups[0].key, 0, 64),
    dump: a.recordDump(0), empty: { ...new RdwSession(Buffer.alloc(0), 'empty.dat').init(), ...shared, gen: 2 },
  },
  compare: {
    init: { ...compare.init(), ...shared, fileA: 'a.dat', fileB: 'b.dat' },
    rows: compare.getRows(false, 0, 64),
  },
};

for (const view of ['main', 'fixed', 'compare'] as const) {
  test(`Chromium Webview / ${view}`, async () => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/chromium' });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      page.setDefaultTimeout(4000);
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.setContent('<style>:root{--vscode-editor-background:white;--vscode-foreground:#222;--vscode-panel-border:#ccc}</style><div id="app"></div>');
      await page.addStyleTag({ path: 'media/main.css' });
      await page.evaluate(fixture => {
        Object.assign(window, { acquireVsCodeApi: () => ({
          getState: () => ({}),
          setState() {},
          postMessage(m: { type: string }) {
            if (m.type === 'ready') window.postMessage(fixture.init, '*');
            if (m.type === 'getRows') window.postMessage({ ...m, type: 'rows', rows: fixture.rows }, '*');
            if (m.type === 'dump' && 'dump' in fixture) window.postMessage({ type: 'dump', info: fixture.dump }, '*');
          },
        }) });
      }, fixtures[view]);
      await page.addScriptTag({ path: 'media/common.js' });
      await page.addScriptTag({ path: view === 'compare' ? 'media/compare.js' : 'media/main.js' });
      await page.waitForSelector('.row .c.f');
      const filler = page.locator('.k0 [title="FILLER"]');
      const main = view !== 'compare';
      const width = (selector: string) => page.locator(selector).first().evaluate(el => el.getBoundingClientRect().width);
      assert.equal(await page.isChecked('#hideFiller'), false);
      assert.equal(await filler.count(), main ? 1 : 2);
      if (main) {
        assert.equal(await width('.group-name'), await width('[data-c="0"]') + await width('[data-c="1"]'));
        assert.equal(await page.textContent('[data-c="0"]'), '2024-02-29');
        assert.equal(await page.textContent('[data-c="2"]'), '-123.40');
      }
      await page.check('#hideFiller');
      assert.equal(await filler.count(), 0);
      if (main) assert.equal(await width('.group-name'), await width('[data-c="0"]'));
      await page.uncheck('#hideFiller');
      assert.equal(await filler.count(), main ? 1 : 2);
      if (main) {
        assert.equal(await page.isVisible('#dump'), false);
        const alpha = (selector: string) => page.locator(selector).first().evaluate(el => {
          const color = getComputedStyle(el).backgroundColor;
          return Number(color.match(/(?:,|\/)\s*([\d.]+)\)$/)?.[1]);
        });
        for (const background of ['white', '#1e1e1e']) {
          await page.evaluate(bg => document.documentElement.style.setProperty('--vscode-editor-background', bg), background);
          await page.click('[data-c="1"]');
          await page.waitForSelector('.dhex .fb.fs');
          assert.equal(await page.locator('.drdw').count(), view === 'fixed' ? 0 : 1);
          assert.equal(await page.locator('.active-field').count(), 3);
          assert.equal(await page.getAttribute('.dhex .fs', 'data-i'), '8');
          assert.equal(await page.getAttribute('.dtxt .fs', 'data-i'), '8');
          const orange = await alpha('.dhex .fb.fs');
          const blue = await alpha('.dhex .fa');
          await page.click('[data-c="2"]');
          assert.ok(orange > await alpha('.dhex .fb') && await alpha('.dhex .fb') > 0);
          assert.ok(await alpha('.dhex .fa.fs') > blue && blue > 0);
          assert.equal(await page.locator('.dhex .fs').count(), 5);
          assert.equal(await page.locator('.fb.fs').count(), 0);
        }
        await page.uncheck('#showDump');
        assert.equal(await page.isVisible('#dump'), false);
        await page.check('#showDump');
        await page.waitForSelector('#dump');
        await page.evaluate(data => window.postMessage(data, '*'), fixtures.main.empty);
        await page.waitForSelector('#empty');
        assert.equal(await page.isVisible('#dump'), false);
        assert.equal(await page.locator('.active-field').count(), 0);
      }
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}
