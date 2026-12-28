// x55-at.js — 向 X55 的 AT 串口写命令并返回原始响应
// 用法: node x55-at.js <port> <cmd...>
// 输出(每行一条 JSON): {"cmd":"AT","resp":"OK"}
const fs = require('fs');
const tty = require('tty');

const port = process.argv[2];
const cmds = process.argv.slice(3);
let fd, cur = '', i = 0;

try {
  fd = fs.openSync(port, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
} catch (e) {
  console.log(JSON.stringify({ error: 'open: ' + e.message }));
  process.exit(2);
}
try {
  const s = new tty.ReadStream(fd);
  s.setRawMode(true);
  s.on('data', d => { cur += d.toString('latin1'); });
} catch (e) { /* 继续，读不到就返回空 */ }

function next() {
  if (i >= cmds.length) process.exit(0);
  const c = cmds[i++];
  cur = '';
  try { fs.writeSync(fd, c === '@CTRLZ' ? '\x1a' : c + '\r'); } catch (e) {
    console.log(JSON.stringify({ cmd: c, error: e.message }));
    return next();
  }
  const t0 = Date.now();
  const poll = () => {
    const raw = cur.replace(/\r/g, '').replace(/\0/g, '');
    const done = /(^|\n)(OK|ERROR|CONNECT)\s*$/i.test(raw);
    if (!done && Date.now() - t0 < 3000) { setTimeout(poll, 80); return; }
    let out = raw.trim();
    if (out.length > 4000) out = out.slice(0, 4000);
    console.log(JSON.stringify({ cmd: c, resp: out }));
    next();
  };
  setTimeout(poll, 120);
}
setTimeout(next, 120);
