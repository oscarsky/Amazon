/* LUMEI 亚马逊发货检测：关键词 + 主图一致性匹配，判断是否可发中国（并发加速） */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const jpeg = require('./vendor/jpeg-js');
const { PNG } = require('./vendor/pngjs');

const PORT = process.env.PORT || 8000;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const STATE_FILE = path.join(process.env.TMPDIR || '/tmp', 'lumei-state.json');
const CONCURRENCY = 6;

const state = { products: [], status: { running: false, done: 0, total: 0, message: '就绪' }, updatedAt: '' };
try {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed.json'), 'utf8'));
  state.products = (seed.products || []).map((p) => ({ ...p, amazon: null }));
} catch (e) { /* 无种子 */ }
function saveState() { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { /* ignore */ } }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };
function send(res, code, body, type) {
  res.writeHead(code, { 'content-type': type || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 20e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const COOKIE = 'lc-main=zh_CN; i18n-prefs=CNY';
const STOP = new Set(['the', 'and', 'for', 'with', 'us', 'usa', 'import', 'imported', 'direct', 'mail', 'new', 'original', 'official', 'pack', 'set', 'pcs', 'piece', 'oz', 'ml', 'cm', 'inch', 'size', 'color', 'white', 'black', 'grey', 'gray', 'red', 'blue', 'count', 'free']);

let hasCurl = false;
try { require('child_process').execFileSync('curl', ['--version'], { stdio: 'ignore' }); hasCurl = true; } catch (e) { hasCurl = false; }

function curlBin(url) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sL', '--max-time', '30', '-A', UA, '-H', 'accept-language: zh-CN,zh;q=0.9,en;q=0.8', '-b', COOKIE, url], { maxBuffer: 30 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      if (err) return reject(err);
      let buf = stdout;
      try { if (buf && buf[0] === 0x1f && buf[1] === 0x8b) buf = require('zlib').gunzipSync(buf); } catch (e) { /* ignore */ }
      resolve(Buffer.from(buf).toString('utf8'));
    });
  });
}
async function fetchText(url, retries = 1) {
  let text = '';
  for (let i = 0; i <= retries; i++) {
    if (i) await new Promise((z) => setTimeout(z, 6000));
    try {
      text = hasCurl ? await curlBin(url) : await (await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', cookie: COOKIE } })).text();
    } catch (e) { text = ''; }
    if (text.length >= 60000) return text;
  }
  return text;
}

/* ---------- 图片哈希 ---------- */
function dHash(buf) {
  let img = null;
  try {
    if (buf[0] === 0xff && buf[1] === 0xd8) img = jpeg.decode(buf, { useTArray: true });
    else if (buf[0] === 0x89 && buf[1] === 0x50) img = PNG.sync.read(buf);
  } catch (e) { return null; }
  if (!img || !img.width || !img.height) return null;
  const W = 9, H = 8, g = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / W));
    const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / H));
    const i = (sy * img.width + sx) * 4;
    g.push(0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]);
  }
  let bits = '';
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits += g[y * W + x] > g[y * W + x + 1] ? '1' : '0';
  return bits;
}
function hamming(a, b) { let d = 0; for (let i = 0; i < 64; i++) if (a[i] !== b[i]) d++; return d; }

const hashCache = new Map();
async function imageHash(url) {
  if (!url || !hasCurl) return null;
  const key = String(url).split('._')[0];
  if (hashCache.has(key)) return hashCache.get(key);
  const u = String(url).startsWith('//') ? 'https:' + url : String(url);
  const file = `/tmp/lumi_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  try {
    await new Promise((res, rej) => execFile('curl', ['-sL', '--max-time', '15', '-A', UA, '-e', 'https://lulu-lumei.taobao.com/', '-o', file, u], (e) => (e ? rej(e) : res())));
    const st = fs.statSync(file);
    if (!st.size || st.size > 4 * 1024 * 1024) { hashCache.set(key, null); return null; }
    const buf = fs.readFileSync(file);
    fs.unlink(file, () => {});
    const h = dHash(buf);
    hashCache.set(key, h);
    return h;
  } catch (e) { hashCache.set(key, null); return null; }
}

/* ---------- 文本 ---------- */
function tokens(title) {
  const out = [];
  for (const t of String(title || '').match(/[A-Za-z][A-Za-z0-9+\-.]*/g) || []) {
    const s = t.replace(/^[.\-+]+|[.\-+]+$/g, '');
    if (s.length < 2 || STOP.has(s.toLowerCase())) continue;
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 9);
}
function decode(s) { return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' '); }
function sim(title, toks) {
  const set = new Set((String(title || '').match(/[A-Za-z][A-Za-z0-9+\-.]*/g) || []).map((x) => x.toLowerCase()));
  if (!toks.length) return 0;
  return toks.filter((t) => set.has(t.toLowerCase())).length / toks.length;
}
function parseSearch(html) {
  const cards = [];
  const parts = html.split('data-asin="');
  for (let i = 1; i < parts.length; i++) {
    const asin = parts[i].slice(0, 10);
    if (!/^[A-Z0-9]{10}$/.test(asin)) continue;
    if (cards.some((c) => c.asin === asin)) continue;
    const ctx = parts[i].slice(0, 5000);
    let title = '';
    for (const mm of ctx.matchAll(/alt="([^"]{12,300})"/g)) {
      const t = decode(mm[1]).trim();
      if (t.length > title.length && !/^(Amazon|产品图片|商品图片|Sponsored)/i.test(t)) title = t;
    }
    const img = (ctx.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"'\s]+\.(?:jpg|jpeg|png)/i) || [])[0] || '';
    cards.push({ asin, title, img });
    if (cards.length >= 10) break;
  }
  return cards;
}
function productTitle(html) {
  const m = html.match(/<span id="productTitle"[^>]*>([\s\S]{0,400}?)<\/span>/);
  return m ? decode(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : '';
}
function pageImage(html) {
  const m = html.match(/id="landingImage"[^>]*?src="([^"]+)"/) || html.match(/"hiRes":"(https:[^"]+)"/);
  return m ? m[1].replace(/\\\//g, '/') : '';
}
function priceOf(html) {
  const m = html.match(/<span class="a-offscreen">\s*(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>/);
  if (!m) return null;
  let n = m[2].replace(/,/g, '');
  const cny = /CNY|￥|¥/.test(m[1]);
  if (!n.includes('.') && cny && n.length >= 3) n = n.slice(0, -2) + '.' + n.slice(-2);
  const v = parseFloat(n);
  if (!Number.isFinite(v)) return null;
  return Math.round((cny ? v : v * 7.2) * 100) / 100;
}

/* ---------- 单条检测 ---------- */
const sleep = (ms) => new Promise((z) => setTimeout(z, ms));

async function detect(p) {
  const r = {
    status: 'unmatched', shipsToChina: null, url: '', title: '', img: '', dist: null, sim: 0,
    price: null, note: '', checkedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
  const toks = tokens(p.title);
  if (!toks.length) { r.note = '标题没有可用英文关键词'; return r; }
  const query = toks.join(' ');
  r.query = query;
  const shtml = await fetchText(`https://www.amazon.com/gp/search?keywords=${encodeURIComponent(query).replace(/%20/g, '+')}&language=zh_CN`);
  if (shtml.length < 60000) { r.status = 'error'; r.note = '亚马逊验证页，稍后重试'; return r; }
  const cards = parseSearch(shtml).slice(0, 4);
  if (!cards.length) { r.status = 'error'; r.note = '搜索页未解析到商品'; return r; }

  const tHash = p.img ? await imageHash(p.img) : null;
  const hashes = tHash ? await Promise.all(cards.map((c) => imageHash(c.img))) : [];
  const scored = cards.map((c, i) => {
    const simT = sim(c.title, toks);
    const dist = tHash && hashes[i] ? hamming(tHash, hashes[i]) : null;
    return { ...c, simT, dist, key: (dist != null ? (dist <= 10 ? 100 - dist : 0) : 0) + simT * 10 };
  });
  scored.sort((a, b) => b.key - a.key);

  let pick = null;
  let lowConf = false;
  if (tHash) {
    const exact = scored.find((x) => x.dist != null && x.dist <= 10);
    const weak = scored.find((x) => x.dist != null && x.dist <= 14);
    if (exact) pick = exact;
    else if (weak) { pick = weak; lowConf = true; }
  }
  if (!pick) {
    const byText = scored.find((x) => x.simT >= 0.6);
    if (byText && !tHash) { pick = byText; lowConf = true; }
  }
  if (!pick) {
    const best = scored[0] || {};
    r.status = 'unmatched';
    r.title = best.title || '';
    r.img = best.img || '';
    r.url = best.asin ? `https://www.amazon.com/dp/${best.asin}` : '';
    r.dist = best.dist == null ? null : best.dist;
    r.sim = best.simT || 0;
    r.note = tHash ? `主图不一致（最近差异 ${best.dist == null ? 'n/a' : best.dist}/64），已排除` : '无淘宝主图，按关键词也未找到高相似商品';
    return r;
  }

  r.url = `https://www.amazon.com/dp/${pick.asin}`;
  r.title = pick.title;
  r.img = pick.img;
  r.dist = pick.dist;
  r.sim = pick.simT;
  const phtml = await fetchText(`${r.url}?language=zh_CN`);
  if (phtml.length < 60000) { r.status = 'error'; r.note = '商品页验证页，稍后重试'; return r; }
  const ships = !/无法配送|不能配送|does not ship|cannot be shipped|not available for delivery/i.test(phtml);
  const outOfStock = /目前无法配送|暂时无货|Currently unavailable/i.test(phtml);
  r.shipsToChina = ships;
  r.price = priceOf(phtml);
  r.status = !ships ? 'no_ship' : (lowConf ? 'ship_ok' : 'ship_ok');
  r.note = (pick.dist != null ? `主图差异 ${pick.dist}/64 · ` : '') + `关键词相似度 ${Math.round(pick.simT * 100)}%`
    + (lowConf ? ' · 低置信，建议人工复核' : '') + (outOfStock ? ' · 可能无货' : '');
  return r;
}

let stopFlag = false;
let paused = false;

async function runAll() {
  state.status = { running: true, done: 0, total: state.products.length, message: '开始检测…' };
  saveState();
  const queue = state.products.filter((p) => !(p.amazon && p.amazon.status && p.amazon.status !== 'error'));
  const total = state.products.length;
  let idx = 0;
  let blocked = 0;

  async function worker() {
    while (!stopFlag) {
      const i = idx++;
      if (i >= queue.length) return;
      const p = queue[i];
      p.amazon = await detect(p);
      if (p.amazon.status === 'error') blocked += 1; else blocked = 0;
      state.status.done = state.products.filter((x) => x.amazon && x.amazon.status !== 'error').length;
      state.status.message = `检测中 ${state.status.done}/${total}`;
      state.updatedAt = p.amazon.checkedAt;
      saveState();
      if (blocked >= 5) { paused = true; stopFlag = true; return; }
      await sleep(200 + Math.random() * 300);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  state.status.running = false;
  state.status.message = paused ? '亚马逊风控，已暂停：10 分钟后点「开始检测」会继续补跑' : (stopFlag ? '已停止' : '检测完成');
  paused = false;
  stopFlag = false;
  saveState();
}

function summary() {
  const ps = state.products;
  const done = ps.filter((p) => p.amazon && p.amazon.status && p.amazon.status !== 'error').length;
  const shipOk = ps.filter((p) => p.amazon && p.amazon.status === 'ship_ok').length;
  const noShip = ps.filter((p) => p.amazon && p.amazon.status === 'no_ship').length;
  const unmatched = ps.filter((p) => p.amazon && p.amazon.status === 'unmatched').length;
  return { total: ps.length, done, shipOk, noShip, unmatched };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(PUB, 'index.html')), MIME['.html']);
    if (req.method === 'GET' && p.startsWith('/')) {
      const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(PUB) && fs.existsSync(file) && fs.statSync(file).isFile()) return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, { products: state.products, status: state.status, summary: summary(), updatedAt: state.updatedAt });
    if (req.method === 'POST' && p === '/api/upload') {
      const body = await readBody(req);
      const list = Array.isArray(body.products) ? body.products : [];
      state.products = list.map((x) => ({
        id: String(x.id || ''), title: String(x.title || ''), taobaoPrice: x.price == null ? null : Number(x.price),
        img: String(x.img || ''), url: `https://item.taobao.com/item.htm?id=${x.id}`, amazon: null,
      })).filter((x) => x.id);
      state.status = { running: false, done: 0, total: state.products.length, message: `已导入 ${state.products.length} 个商品` };
      saveState();
      return send(res, 200, { ok: true, total: state.products.length });
    }
    if (req.method === 'POST' && p === '/api/detect') {
      if (state.status.running) return send(res, 409, { ok: false, error: '已有任务在运行' });
      if (!state.products.length) return send(res, 400, { ok: false, error: '请先上传商品表格' });
      stopFlag = false; paused = false;
      runAll();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/stop') { stopFlag = true; return send(res, 200, { ok: true }); }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
});

server.listen(Number(PORT), '0.0.0.0', () => console.log(`listening on ${PORT} curl=${hasCurl}`));
