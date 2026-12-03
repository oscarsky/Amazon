/* LUMEI 亚马逊发货检测 v22：关键词 + SKU 级主图匹配，判断该 SKU 是否可发中国 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const jpeg = require('./vendor/jpeg-js');
const { PNG } = require('./vendor/pngjs');

const PORT = process.env.PORT || 8000;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const JAR = '/tmp/amz_jar.txt';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };
function send(res, code, body, type) {
  res.writeHead(code, { 'content-type': type || 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 30e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}

const UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
];
const STOP = new Set(['the', 'and', 'for', 'with', 'us', 'usa', 'import', 'imported', 'direct', 'mail', 'new', 'original', 'official', 'pack', 'set', 'pcs', 'piece', 'oz', 'ml', 'cm', 'inch', 'size', 'color', 'white', 'black', 'grey', 'gray', 'red', 'blue', 'count', 'free', 'ounce', 'pound']);

let hasCurl = false;
try { require('child_process').execFileSync('curl', ['--version'], { stdio: 'ignore' }); hasCurl = true; } catch (e) { hasCurl = false; }

function curlRun(url, binary) {
  const ua = UAS[Math.floor(Math.random() * UAS.length)];
  const args = ['-sL', '--compressed', '--max-time', '35', '-A', ua,
    '-H', 'accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    '-H', 'accept-language: zh-CN,zh;q=0.9,en;q=0.8',
    '-H', 'sec-ch-ua: "Chromium";v="122", "Not(A:Brand";v="24"',
    '-H', 'sec-ch-ua-platform: "Windows"',
    '-H', 'sec-fetch-dest: document', '-H', 'sec-fetch-mode: navigate', '-H', 'sec-fetch-site: none',
    '-H', 'upgrade-insecure-requests: 1',
    '-c', JAR, '-b', JAR,
    url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 30 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      if (err) return reject(err);
      if (binary) return resolve(Buffer.from(stdout));
      let buf = stdout;
      try { if (buf && buf[0] === 0x1f && buf[1] === 0x8b) buf = require('zlib').gunzipSync(buf); } catch (e) { /* ignore */ }
      resolve(Buffer.from(buf).toString('utf8'));
    });
  });
}

async function fetchText(url) {
  const waits = [0, 8000, 20000];
  let text = '';
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) await new Promise((z) => setTimeout(z, waits[i]));
    if (!fs.existsSync(JAR)) { try { await curlRun('https://www.amazon.com/', false); } catch (e) { /* ignore */ } }
    try { text = hasCurl ? await curlRun(url, false) : await (await fetch(url, { headers: { 'user-agent': UAS[0], 'accept-language': 'zh-CN,zh;q=0.9' } })).text(); } catch (e) { text = ''; }
    if (text.length >= 60000) return text;
  }
  return text;
}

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

async function imageHash(url) {
  if (!url || !hasCurl) return null;
  try {
    let u = String(url).trim();
    if (u.startsWith('//')) u = 'https:' + u;
    if (u.startsWith('http://')) u = 'https://' + u.slice(7);
    u = u.replace(/\.webp(\?|$)/i, '.jpg$1');
    const buf = await curlRun(u, true);
    return buf && buf.length && buf.length < 4 * 1024 * 1024 ? dHash(buf) : null;
  } catch (e) { return null; }
}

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
function words(s) { return (String(s || '').match(/[A-Za-z][A-Za-z0-9+\-.]*/g) || []).map((x) => x.toLowerCase()); }
function sim(title, toks) {
  const set = new Set(words(title));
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

/* 变体：颜色/尺码/规格，含只有文字规格的变体 */
function parseVariants(html, parentAsin, parentImg) {
  const swatch = new Map();
  for (const m of html.matchAll(/data-defaultasin="([A-Z0-9]{10})"[\s\S]{0,600}?<img[^>]+src="([^"]+)"/g)) {
    const img = m[2].replace(/\\\//g, '/');
    if (/m\.media-amazon\.com\/images\/I\//.test(img) && !swatch.get(m[1])) swatch.set(m[1], img);
  }
  const dims = new Map();
  const dv = html.match(/"dimensionValuesDisplayData":\{([\s\S]{0,6000}?)\}\s*,\s*"/);
  if (dv) {
    for (const m of dv[1].matchAll(/"([A-Z0-9]{10})":\s*\[([^\]]*)\]/g)) {
      dims.set(m[1], m[2].replace(/"/g, '').split(',').map((s) => s.trim()).filter(Boolean).join(' '));
    }
  }
  const asins = new Set([parentAsin, ...swatch.keys(), ...dims.keys()]);
  const out = [];
  for (const a of asins) {
    if (!/^[A-Z0-9]{10}$/.test(a)) continue;
    out.push({ asin: a, img: swatch.get(a) || parentImg || '', label: dims.get(a) || '' });
  }
  return out.slice(0, 12);
}

function priceOf(html) {
  const m = html.match(/<span class="a-offscreen">\s*(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>/);
  if (!m) return null;
  let n = m[2].replace(/,/g, '');
  const cny = /CNY|￥|¥/.test(m[1]);
  if (!n.includes('.') && cny && n.length >= 3) n = n.slice(0, -2) + '.' + n.slice(-2);
  const v = parseFloat(n);
  return Number.isFinite(v) ? Math.round((cny ? v : v * 7.2) * 100) / 100 : null;
}
function ships(html) { return !/无法配送|不能配送|does not ship|cannot be shipped|not available for delivery/i.test(html); }

/* 品牌：标题里第一个大写开头的英文词 */
function extractBrand(title) {
  for (const t of String(title || '').match(/[A-Za-z][A-Za-z0-9'&.\-]{2,}/g) || []) {
    const s = t.replace(/[.\-]+$/, '');
    if (/^[A-Z]/.test(s) && !STOP.has(s.toLowerCase())) return s;
  }
  return '';
}
/* 商品页图库（主图 + altImages 多角度图） */
function gallery(html) {
  const out = new Set();
  const block = (html.match(/id="altImages"[\s\S]{0,30000}/) || [''])[0];
  for (const m of block.matchAll(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"'\s]+?\.(?:jpg|png)/g)) out.add(m[0]);
  const main = (html.match(/id="landingImage"[^>]*?src="([^"]+)"/) || [])[1];
  if (main) out.add(main.replace(/\\\//g, '/'));
  return [...out].slice(0, 6);
}

const sleep = (ms) => new Promise((z) => setTimeout(z, ms));

async function detect(p) {
  const r = {
    id: p.id, status: 'unmatched', shipsToChina: null, url: '', title: '', img: '', dist: null, sim: 0,
    price: null, note: '', sku: '', checkedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
  const toks = tokens(p.title);
  if (!toks.length) { r.note = '标题没有可用英文关键词'; return r; }
  const brand = extractBrand(p.title);
  const queries = [...new Set([
    [brand, ...toks.slice(0, 3)].filter(Boolean).join(' '),
    brand,
    toks.slice(0, 4).join(' '),
  ].filter(Boolean))].slice(0, 2);

  let cards = [];
  for (const q of queries) {
    const shtml = await fetchText(`https://www.amazon.com/gp/search?keywords=${encodeURIComponent(q).replace(/%20/g, '+')}&language=zh_CN`);
    if (shtml.length < 60000) { r.status = 'error'; r.note = '亚马逊验证页（风控），请稍后重试'; return r; }
    const got = parseSearch(shtml).slice(0, 10);
    if (got.length) { cards = got; break; }
  }
  if (!cards.length) { r.status = 'error'; r.note = '搜索没有结果'; return r; }

  const tHash = (p.hash && String(p.hash).length === 64) ? String(p.hash) : (p.img ? await imageHash(p.img) : null);
  const ranked = cards.map((c) => ({
    ...c,
    simT: sim(c.title, toks),
    hasBrand: brand ? new RegExp(brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(c.title) : false,
  })).sort((a, b) => (b.hasBrand - a.hasBrand) || (b.simT - a.simT));

  let best = null;
  for (const cand of ranked.slice(0, 4)) {
    if (best && best.dist != null && best.dist <= 4) break;
    const page = await fetchText(`https://www.amazon.com/dp/${cand.asin}?th=1&psc=1&language=zh_CN`);
    if (page.length < 60000) continue;
    const variants = parseVariants(page, cand.asin, cand.img);
    const imgs = [...new Set([...variants.map((v) => v.img).filter(Boolean), ...gallery(page)].filter(Boolean))].slice(0, 8);
    const hashes = tHash ? await Promise.all(imgs.map((u) => imageHash(u))) : [];
    if (tHash) {
      imgs.forEach((u, i) => {
        if (!hashes[i]) return;
        const d = hamming(tHash, hashes[i]);
        if (d > 18) return;
        const lsim = Math.max(...variants.map((v) => (v.label ? sim(v.label, toks) : 0)), 0);
        const key = (d <= 12 ? 300 - d : 200 - d) + lsim * 5 + (cand.hasBrand ? 10 : 0);
        if (!best || key > best.key) {
          const v = variants.find((x) => x.img === u) || variants[0] || {};
          best = { key, asin: v.asin || cand.asin, img: u, dist: d, page, simT: cand.simT, parent: cand.asin, label: v.label || '', hasBrand: cand.hasBrand };
        }
      });
    }
    if (cand.hasBrand && cand.simT >= 0.55) {
      const key = 50 + cand.simT * 20;
      if (!best || key > (best.key || 0)) {
        best = { key, asin: cand.asin, img: cand.img, dist: null, page, simT: cand.simT, parent: cand.asin, label: '', hasBrand: true };
      }
    }
  }

  if (!best) {
    const top = ranked[0] || {};
    r.title = top.title || ''; r.img = top.img || '';
    r.url = top.asin ? `https://www.amazon.com/dp/${top.asin}` : '';
    r.dist = null; r.sim = top.simT || 0;
    r.note = brand ? `按品牌「${brand}」搜索后，主图与所有 SKU 都无法对齐` : '未找到匹配商品（标题缺少品牌词）';
    return r;
  }

  const vhtml = best.asin === best.parent ? best.page : await fetchText(`https://www.amazon.com/dp/${best.asin}?th=1&psc=1&language=zh_CN`);
  if (vhtml.length < 60000) { r.status = 'error'; r.note = 'SKU 页验证页（风控），请稍后重试'; return r; }
  const titleM = vhtml.match(/<span id="productTitle"[^>]*>([\s\S]{0,300}?)<\/span>/);
  r.title = titleM ? decode(titleM[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : best.label;
  r.url = `https://www.amazon.com/dp/${best.asin}?th=1&psc=1`;
  r.img = best.img; r.dist = best.dist; r.sim = best.simT; r.sku = best.asin;
  r.price = priceOf(vhtml);
  r.shipsToChina = ships(vhtml);
  r.status = r.shipsToChina ? 'ship_ok' : 'no_ship';
  const bits = [];
  if (best.label) bits.push(best.label);
  if (best.dist != null) bits.push(`主图差异 ${best.dist}/64`);
  bits.push(`关键词相似度 ${Math.round(best.simT * 100)}%`);
  if (best.asin !== best.parent) bits.push('按变体 SKU 判定');
  if (best.dist == null || best.dist > 12) bits.push('图片置信度较低，建议复核');
  r.note = bits.join(' · ');
  return r;
}

async function runBatch(items) {
  const out = [];
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      try { out.push(await detect(items[i])); } catch (e) { out.push({ id: items[i].id, status: 'error', note: String(e.message || e).slice(0, 80) }); }
      await sleep(150);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/img') {
      const u0 = url.searchParams.get('u') || '';
      if (!u0) return send(res, 400, 'bad url', 'text/plain');
      let u = u0.trim();
      if (u.startsWith('//')) u = 'https:' + u;
      if (u.startsWith('http://')) u = 'https://' + u.slice(7);
      u = u.replace(/\.webp(\?|$)/i, '.jpg$1');
      let host = '';
      try { host = new URL(u).hostname; } catch (e) { return send(res, 400, 'bad url', 'text/plain'); }
      if (!/(^|\.)(alicdn|tbcdn|taobao|taobaocdn)\.com$/.test(host)) return send(res, 403, 'forbidden', 'text/plain');
      const buf = await curlRun(u, true);
      if (!buf || !buf.length) return send(res, 404, 'not found', 'text/plain');
      const type = buf[0] === 0x89 ? 'image/png' : (buf.toString('latin1', 0, 4) === 'RIFF' ? 'image/webp' : 'image/jpeg');
      return send(res, 200, buf, type);
    }
    if (req.method === 'POST' && p === '/api/batch') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items.slice(0, 6) : [];
      if (!items.length) return send(res, 400, { ok: false, error: 'no items' });
      return send(res, 200, { ok: true, results: await runBatch(items) });
    }
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(PUB, 'index.html')), MIME['.html']);
    if (req.method === 'GET' && p.startsWith('/')) {
      const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(PUB) && fs.existsSync(file) && fs.statSync(file).isFile()) return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
});

server.listen(Number(PORT), '0.0.0.0', () => console.log(`listening on ${PORT} curl=${hasCurl}`));
