import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadExtension } from './support/load-extension';
import { InitPayload } from '../src/session';

const { vscode, ext } = loadExtension();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-open-'));
const uri = (name: string) => vscode.Uri.file(path.join(root, name));
const open = () => vscode.state.commands.get('rdwViewer.openFixed')!(uri('file.dat'));

before(() => {
  ext.activate(vscode.fakeContext(path.resolve(__dirname, '../..')));
  fs.writeFileSync(uri('file.dat').fsPath, 'AAAABBCC');
  fs.writeFileSync(uri('record.cpy').fsPath, '01 R. 05 KEY1 PIC X(2). 05 VAL PIC X(2).');
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(path.join(root, '.vscode/rdw-viewer.json'), JSON.stringify({ copybooks: { 4: '' } }));
});
beforeEach(() => {
  vscode.state.reset();
  vscode.state.workspaceRoot = root;
});
after(() => fs.rmSync(root, { recursive:true, force:true }));

test('取消固定长打开流程不创建面板', async () => {
  await open();
  assert.equal(vscode.state.panels.length, 0);
  assert.deepEqual(vscode.state.errors, []);
});

for (const manual of [true,false]) {
  test('右键按固定长打开，' + (manual ? '手动指定字节数' : '根据 Copybook 确定长度'), async () => {
    let step = 0;
    vscode.state.answers.quickPick = items => items[step++ === 0 || manual ? 0 : 1];
    vscode.state.answers.input = '4';
    vscode.state.answers.openDialog = () => [uri('record.cpy')];
    await open();
    assert.deepEqual(vscode.state.errors, []);
    const panel = vscode.state.panels[0];
    await panel.receive({ type: 'ready' });
    const init = panel.posted.find(m => m.type === 'init') as InitPayload;
    assert.deepEqual(init.fixed, {length:4,crlf:false});
    assert.equal(init.total, 2);
    assert.equal(init.groups[0].copybookName, 'record.cpy');
    await panel.receive({ type:'cellInfo', g:init.groups[0].key, e:1, col:1 });
    const msg = panel.posted.at(-1) as { info: {text:string} };
    assert.equal(msg.info.text, 'CC');
    vscode.state.answers.openDialog = () => [uri('file.dat')];
    await panel.receive({ type:'compare' });
    const comparison = vscode.state.panels[1];
    await comparison.receive({type:'ready'});
    const cmp = comparison.posted.find(m => m.type === 'cinit') as {stats:{same:number}};
    assert.equal(cmp.stats.same,2);
    comparison.dispose();
    panel.dispose();
  });
}
