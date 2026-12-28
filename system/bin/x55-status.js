// x55-status.js — 汇总 X55 模组状态，输出单行 JSON（供 LuCI 面板使用）
const fs = require('fs');
const tty = require('tty');
const cp = require('child_process');

const CACHE = '/var/run/x55.port';
const CANDIDATES = ['/dev/x55-at', '/dev/ttyUSB0', '/dev/ttyUSB1', '/dev/ttyUSB2',
  '/dev/ttyUSB3', '/dev/ttyUSB4', '/dev/ttyUSB5'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

function openPort(p) {
  try {
    const fd = fs.openSync(p, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
    const st = { fd, buf: '' };
    try {
      const s = new tty.ReadStream(fd);
      s.setRawMode(true);
      s.on('data', d => { st.buf += d.toString('latin1'); });
    } catch (e) {}
    return st;
  } catch (e) { return null; }
}

async function at(st, cmd, wait) {
  st.buf = '';
  try { fs.writeSync(st.fd, cmd + '\r'); } catch (e) { return ''; }
  const t0 = Date.now();
  const limit = wait || 700;
  while (Date.now() - t0 < limit) {
    await sleep(60);
    const b = st.buf.replace(/\r/g, '').replace(/\0/g, '');
    if (/(^|\n)(OK|ERROR)\s*$/i.test(b)) return b;
  }
  return st.buf.replace(/\r/g, '').replace(/\0/g, '');
}

async function detect() {
  let cached = '';
  try { cached = fs.readFileSync(CACHE, 'utf8').trim(); } catch (e) {}
  const list = cached ? [cached].concat(CANDIDATES) : CANDIDATES;
  for (const p of list) {
    if (!fs.existsSync(p)) continue;
    const st = openPort(p);
    if (!st) continue;
    const r = await at(st, 'AT', 400);
    if (/OK/.test(r)) {
      try { fs.writeFileSync(CACHE, p); } catch (e) {}
      return { path: p, st };
    }
    try { fs.closeSync(st.fd); } catch (e) {}
  }
  return null;
}

function num(re, s) { const m = s.match(re); return m ? m[1].trim() : ''; }

function readIp(dev) {
  try {
    const out = cp.execSync(`ip -4 -o addr show ${dev} 2>/dev/null`, { encoding: 'utf8', timeout: 3000 });
    const m = out.match(/inet\s+([0-9.]+)/);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

async function main() {
const det = await detect();
const out = {
  present: !!det,
  at_port: det ? det.path : '',
  model: '',
  firmware: '',
  imei: '',
  sim: 'unknown',
  cfun: '',
  radio_on: null,
  rssi: '',
  rssi_dbm: '',
  creg: '',
  reg_state: '',
  operator: '',
  act: '',
  ppp0_ip: readIp('ppp0'),
  usb0_ip: readIp('usb0'),
  data_iface: '',
  error: '',
};

if (!det) {
  out.error = '未发现可用的 AT 端口（模组未插好或驱动未绑定）';
  console.log(JSON.stringify(out));
  process.exit(0);
}

const st = det.st;
await at(st, 'AT');
out.model = num(/\+CGMR:\s*([^\r\n]+)/, await at(st, 'AT+CGMR')) || '';
if (!out.model) out.model = num(/([A-Za-z0-9_]+_[^\r\n]*)/, await at(st, 'ATI'));
out.firmware = out.model;
const cgsn = await at(st, 'AT+CGSN');
out.imei = num(/\+CGSN:\s*([0-9]+)/, cgsn) || num(/^([0-9]{10,})/m, cgsn);

const cpin = await at(st, 'AT+CPIN?');
if (/READY/.test(cpin)) out.sim = 'ready';
else if (/SIM PIN|SIM PUK|PH-SIM/.test(cpin)) out.sim = 'locked';
else if (/ERROR|not inserted|absent/i.test(cpin)) out.sim = 'absent';
else out.sim = 'unknown';

const cfun = await at(st, 'AT+CFUN?');
out.cfun = num(/\+CFUN:\s*([0-9]+)/, cfun);
out.radio_on = out.cfun === '1' ? true : out.cfun === '0' ? false : null;

const csq = await at(st, 'AT+CSQ');
const r = num(/\+CSQ:\s*([0-9]+)/, csq);
out.rssi = r;
const rn = Number(r);
if (r !== '' && rn >= 0 && rn <= 31) out.rssi_dbm = String(-113 + 2 * rn);

const creg = await at(st, 'AT+CREG?');
out.creg = (creg.match(/\+CREG:\s*([0-9],[0-9])/) || ['', ''])[1];
const cm = creg.match(/\+CREG:\s*[0-9],\s*([0-9])/);
if (cm) {
  const map = { '0': '未注册', '1': '已注册(本地)', '2': '搜索中', '3': '注册被拒', '4': '未知', '5': '已注册(漫游)' };
  out.reg_state = map[cm[1]] || cm[1];
}

const cops = await at(st, 'AT+COPS?');
const copm = cops.match(/\+COPS:\s*[0-9],\s*[0-9],\s*"([^"]*)"(?:,\s*([0-9]+))?/);
if (copm) {
  out.operator = copm[1];
  const acts = { '0': 'GSM', '2': 'WCDMA', '3': 'LTE', '7': 'LTE', '11': 'NR', '13': 'NR' };
  out.act = acts[copm[2]] || '';
}

if (out.ppp0_ip) out.data_iface = 'ppp0';
else if (out.usb0_ip) out.data_iface = 'usb0';

try { fs.closeSync(st.fd); } catch (e) {}
console.log(JSON.stringify(out));
}
main().then(()=>process.exit(0), e=>{ console.log(JSON.stringify({present:false,error:String(e)})); process.exit(0); });
