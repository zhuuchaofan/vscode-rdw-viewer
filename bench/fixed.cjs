// npm run compile && node --expose-gc bench/fixed.cjs [compiled src directory] [records] [runs]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const src = path.resolve(process.argv[2] || 'out/src');
const n = Number(process.argv[3] || 1000000);
const runs = Number(process.argv[4] || 5);
const { scanRdw } = require(path.join(src, 'rdw'));
const { RdwSession } = require(path.join(src, 'session'));
const { CompareSession } = require(path.join(src, 'compare'));
const { PagedFileSource } = require(path.join(src, 'source'));
const { parseCopybook } = require(path.join(src, 'copybook'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdw-bench-'));
const example = fs.readFileSync('examples/01-customer.dat');
const ref = {name:'CUSTOMER.cpy', copybook:parseCopybook(fs.readFileSync('examples/copybooks/CUSTOMER.cpy','utf8'))};
const len = 120;
assert.equal(ref.copybook.totalLength, len);
function create(file, crlf, changes) {
  const fd = fs.openSync(file, 'w');
  const chunk = Buffer.alloc(8192 * (crlf ? 122 : 120));
  for (let i = 0; i < n; i += 8192) {
    let off = 0;
    for (let j = i; j < Math.min(n,i+8192); j++) {
      const start = (j % 12) * 128 + 4;
      example.copy(chunk,off,start,start+len);
      chunk.write(String(j % 100000000).padStart(8,'0'),off);
      if (changes && j % 10000 === 0) chunk[off+66] ^= 1;
      off += len;
      if (crlf) {chunk.write('\r\n',off); off+=2;}
    }
    fs.writeSync(fd,chunk,0,off);
  }
  fs.closeSync(fd);
}
function open(file, crlf, withCopy = true) {
  const source = PagedFileSource.open(file);
  const idx = scanRdw(source, {length:len, crlf});
  const s = new RdwSession(source, file, withCopy ? {initialCopybook:ref} : {}, idx);
  if (withCopy && !s.groups[0].copybook) s.setCopybook(len,ref);
  const g = s.init().groups[0];
  assert.equal(g.count,n);
  const rows = s.getRows(g.key,0,64);
  assert.equal(rows.length,64);
  if (withCopy) assert.equal(rows[0].c[0],'00000000');
  return s;
}
function median(name, fn) {
  const ms = [];
  for (let i = 0; i <= runs; i++) {
    global.gc?.();
    const t = performance.now();
    fn();
    if (i) ms.push(performance.now()-t);
  }
  console.log(name,ms.sort((a,b)=>a-b)[Math.floor(runs/2)].toFixed(2),'ms',ms.map(x=>+x.toFixed(2)));
}
try {
  console.log({src,n,runs,node:process.version});
  const a = path.join(root,'a'), b = path.join(root,'b');
  create(a,false,false);
  median('fixed-open+64',()=>open(a,false).close());
  median('fixed-no-copy+64',()=>open(a,false,false).close());
  const left = open(a,false);
  median('50-pages',()=> {
    for (let i=0;i<50;i++) {
      const start = Math.floor(i*n/50);
      assert.equal(left.getRows(left.groups[0].key,start,64)[0].c[0],String(start).padStart(8,'0'));
    }
  });
  create(b,false,true);
  const right = open(b,false);
  median('index-compare',()=>assert.equal(new CompareSession(left,right).getStats().chg,Math.ceil(n/10000)));
  left.close();
  right.close();
  create(b,true,false);
  median('crlf-open+64',()=>open(b,true).close());
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
