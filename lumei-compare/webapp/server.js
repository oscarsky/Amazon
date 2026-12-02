/* LUMEI 比价服务：淘宝导出表 → 关键词+图片匹配亚马逊 → 含运费/进口费总价、是否可发中国 */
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
const RATE = 7.2;
const DEFAULT_SHIP = 70;

const state = { products: [], status: { running: false, done: 0, total: 0, message: '就绪' }, updatedAt: '' };
try {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed.json'), 'utf8'));
  state.products = (seed.products || []).map((p) => ({ ...p, amazon: null }));
} catch (e) { /* 无种子数据 */ }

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

function curlText(url) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sL', '--max-time', '45', '-A', UA, '-H', 'accept-language: zh-CN,zh;q=0.9,en;q=0.8', '-b', COOKIE, url], { maxBuffer: 30 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      if (err) return reject(err);
      let buf = stdout;
      try { if (buf && buf[0] === 0x1f && buf[1] === 0x8b) buf = require('zlib').gunzipSync(buf); } catch (e) { /* ignore */ }
      resolve(Buffer.from(buf).toString('utf8'));
    });
  });
}

async function fetchText(url) {
  const once = async () => (hasCurl ? curlText(url) : (await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', cookie: COOKIE } })).text());
  let text = '';
  const waits = [0, 8000, 20000];
  for (const w of waits) {
    if (w) await new Promise((z) => setTimeout(z, w));
    try { text = await once(); } catch (e) { text = ''; }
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
  const W = 9, H = 8, gray = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / W));
    const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / H));
    const i = (sy * img.width + sx) * 4;
    gray.push(0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]);
  }
  let bits = '';
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
  return bits;
}
function hamming(a, b) { let d = 0; for (let i = 0; i < 64; i++) if (a[i] !== b[i]) d++; return d; }

async function imageHash(url) {
  if (!url || !hasCurl) return null;
  const u = String(url).startsWith('//') ? 'https:' + url : String(url);
  const file = `/tmp/lumei_img_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  try {
    await new Promise((res, rej) => execFile('curl', ['-sL', '--max-time', '20', '-A', UA, '-e', 'https://lulu-lumei.taobao.com/', '-o', file, u], (e) => (e ? rej(e) : res())));
    const st = fs.statSync(file);
    if (!st.size || st.size > 5 * 1024 * 1024) return null;
    const buf = fs.readFileSync(file);
    fs.unlink(file, () => {});
    return dHash(buf);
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
    if (cards.length >= 12) break;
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
function amount(s, cur) {
  let n = String(s || '').replace(/[,\s]/g, '');
  if (!n) return null;
  if (!n.includes('.') && cur === 'CNY' && n.length >= 3) n = n.slice(0, -2) + '.' + n.slice(-2);
  const v = parseFloat(n);
  return Number.isFinite(v) ? v : null;
}
function parseProduct(html) {
  const out = { price: null, currency: 'CNY', shipping: null, importFee: null, total: null, shipsToChina: true, inStock: true };
  if (!/CNY/.test(html.slice(0, 200000)) && /US\$|\$\s*\d/.test(html.slice(0, 200000))) out.currency = 'USD';
  const block = html.match(/id="corePriceDisplay_desktop_feature_div"[\s\S]{0,6000}/);
  const scope = block ? block[0] : html;
  const m = scope.match(/apex-pricetopay-value[\s\S]{0,400}?<span class="a-offscreen">\s*(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>/)
    || scope.match(/<span class="a-offscreen">\s*(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>/)
    || html.match(/<span class="a-offscreen">\s*(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>/);
  if (m) { out.currency = /CNY|￥|¥/.test(m[1]) ? 'CNY' : 'USD'; out.price = amount(m[2], out.currency); }
  const tm = html.match(/总计[\s\S]{0,500}?(?:CNY|US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/);
  if (tm) out.total = amount(tm[1], out.currency);
  const ship = html.match(/配送费用为\s*(?:CNY|US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/)
    || html.match(/配送费\s*(?:CNY|US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/);
  if (ship) out.shipping = amount(ship[1], out.currency);
  const fee = html.match(/进口费(?:用)?(?:为)?\s*(?:CNY|US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/);
  if (fee) out.importFee = amount(fee[1], out.currency);
  if (out.total != null) {
    const resid = Math.round((out.total - (out.shipping || 0) - (out.importFee || 0)) * 100) / 100;
    if (resid > 0) out.price = resid;
  }
  out.shipsToChina = !/无法配送|不能配送|does not ship|cannot be shipped|not available for delivery/i.test(html);
  out.inStock = !/目前无法配送|暂时无货|Currently unavailable|无货/i.test(html);
  return out;
}
function toCny(v, cur) { if (v == null) return null; return Math.round((cur === 'CNY' ? v : v * RATE) * 100) / 100; }
function landed(d) {
  if (d.price == null && d.total == null) return null;
  if (d.total != null) return { total: d.total, totalCny: toCny(d.total, d.currency), est: false };
  const p = toCny(d.price, d.currency);
  if (p == null) return null;
  const cny = Math.round((p + DEFAULT_SHIP) * 100) / 100;
  return { total: d.currency === 'CNY' ? cny : Math.round((cny / RATE) * 100) / 100, totalCny: cny, est: true };
}
function buildNote(d, l, extra) {
  const sym = d.currency === 'CNY' ? '¥' : '$';
  let note = (d.price != null ? `商品 ${sym}${d.price.toFixed(2)}` : '')
    + (d.shipping != null && d.shipping > 0 ? ` + 运费 ${sym}${d.shipping.toFixed(2)}` : '')
    + (d.importFee != null && d.importFee > 0 ? ` + 进口费 ${sym}${d.importFee.toFixed(2)}` : '');
  if (l.est) note += ` + 默认运费 ¥${DEFAULT_SHIP}（无总计）`;
  else note += ` = 总计 ${sym}${l.total.toFixed(2)}`;
  if (!d.shipsToChina) note += '（无法配送至中国）';
  return (extra ? extra + '：' : '') + note;
}

const SCRAPER = 'https://37k9e4qxh70lrplucwu.traesite.cn/api/scrape';
async function scrapeDetail(asin) {
  try {
    const res = await fetch(SCRAPER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `https://www.amazon.com/dp/${asin}` }) });
    const j = await res.json();
    if (!j || !j.ok || !j.data) return null;
    const pd = j.data.priceDetail || {};
    const num = (s) => { const m = String(s || '').match(/([\d,]+(?:\.\d{1,2})?)/); return m ? parseFloat(m[1].replace(/,/g, '')) : null; };
    const total = num(pd.total);
    const unit = num(pd.unit);
    const ship = num(pd.shipping);
    const fee = num(pd.importFee);
    if (total == null && unit == null) return null;
    if (ship == null && fee == null) return null; // 没有真实运费/进口费拆分时以页面解析为准
    return { price: unit, shipping: ship, importFee: fee, total, currency: 'CNY', title: String(j.data.title || '').trim() };
  } catch (e) { return null; }
}

async function probeAsin(asin) {
  const url = `https://www.amazon.com/dp/${String(asin).replace(/[^A-Za-z0-9]/g, '')}`;
  const phtml = await fetchText(`${url}?language=zh_CN`);
  const d = parseProduct(phtml);
  const sd = await scrapeDetail(url.split('/dp/')[1]);
  if (sd) {
    if (sd.price != null) d.price = sd.price;
    if (sd.shipping != null) d.shipping = sd.shipping;
    if (sd.importFee != null) d.importFee = sd.importFee;
    if (sd.total != null) d.total = sd.total;
    d.currency = 'CNY';
  }
  if (phtml.length < 60000) return { status: 'error', note: '亚马逊返回验证页，请稍后重试', url, matchedTitle: '', totalCny: null };
  const r = {
    status: 'ok', query: '', matchedTitle: sd && sd.title ? sd.title : productTitle(phtml), url,
    price: d.price, currency: d.currency, shipping: d.shipping, importFee: d.importFee, total: d.total,
    shipsToChina: d.shipsToChina, inStock: d.inStock, note: '',
    updatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
  const l = landed(d);
  if (!l) {
    r.status = d.shipsToChina ? 'unavailable' : 'ok';
    r.note = d.shipsToChina ? '页面未显示价格（可能无货）' : '无法配送至中国';
  } else { r.total = l.total; r.totalCny = l.totalCny; r.note = buildNote(d, l, ''); }
  return r;
}

let stopFlag = false;
let paused = false;

async function compareAll() {
  state.status = { running: true, done: 0, total: state.products.length, message: '正在连接亚马逊…' };
  saveState();
  let blockedRun = 0;
  for (let i = 0; i < state.products.length; i++) {
    if (stopFlag) break;
    const p = state.products[i];
    if (p.amazon && p.amazon.status === 'ok') { state.status.done = i + 1; continue; }
    const toks = tokens(p.title);
    const query = toks.join(' ');
    const r = {
      status: 'error', query, matchedTitle: '', url: '', price: null, currency: 'CNY', shipping: null,
      importFee: null, total: null, totalCny: null, shipsToChina: null, inStock: null, note: '',
      updatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
    };
    try {
      if (!query) {
        r.status = 'not_found'; r.note = '无法提取英文关键词';
      } else {
        state.status.message = `搜索 ${i + 1}/${state.products.length}：${query}`;
        const shtml = await fetchText(`https://www.amazon.com/gp/search?keywords=${encodeURIComponent(query).replace(/%20/g, '+')}&language=zh_CN`);
        if (shtml.length < 60000) {
          r.status = 'error'; r.note = '亚马逊风控验证页，请稍后重试或减少批量';
          blockedRun += 1;
          if (blockedRun >= 3) { paused = true; stopFlag = true; }
        } else {
          const cards = parseSearch(shtml);
          if (!cards.length) {
            r.status = 'not_found'; r.note = `搜索页未解析到商品（${shtml.length} 字节）`;
          } else {
            const tHash = p.img ? await imageHash(p.img) : null;
            const ranked = cards.map((c) => ({ c, s: sim(c.title, toks) })).sort((a, b) => b.s - a.s).slice(0, 3);
            let chosen = null;
            for (const { c } of ranked) {
              const url = `https://www.amazon.com/dp/${c.asin}`;
              const phtml = await fetchText(`${url}?language=zh_CN`);
              if (phtml.length < 60000) continue;
              const pt = productTitle(phtml) || c.title;
              const d = parseProduct(phtml);
              const score = sim(pt, toks);
              let dist = null;
              if (tHash) { const ah = await imageHash(c.img || pageImage(phtml)); if (ah) dist = hamming(tHash, ah); }
              const cur = { url, title: pt, d, score, dist };
              if (!chosen) { chosen = cur; continue; }
              const usable = (x) => x.d.price != null && x.d.shipsToChina;
              const key = (x) => (x.dist != null && x.dist <= 14 ? 1 : 0) * 0.6 + x.score * 0.4;
              if (usable(cur) && (!usable(chosen) || key(cur) > key(chosen))) chosen = cur;
              if (usable(chosen) && key(chosen) >= 0.9) break;
            }
            if (!chosen) {
              r.status = 'error'; r.note = '商品页均被风控拦截，请稍后重试';
            } else {
              r.url = chosen.url; r.matchedTitle = chosen.title;
              const d = chosen.d;
              const asinM = chosen.url.match(/\/dp\/([A-Z0-9]{10})/);
              if (asinM) {
                const sd = await scrapeDetail(asinM[1]);
                if (sd) {
                  if (sd.price != null) d.price = sd.price;
                  if (sd.shipping != null) d.shipping = sd.shipping;
                  if (sd.importFee != null) d.importFee = sd.importFee;
                  if (sd.total != null) d.total = sd.total;
                  d.currency = 'CNY';
                  if (sd.title) r.matchedTitle = sd.title;
                }
              }
              Object.assign(r, d);
              const l = landed(d);
              if (!l) { r.status = 'unavailable'; r.note = d.shipsToChina ? '页面未显示价格（可能无货）' : '无法配送至中国'; }
              else {
                r.status = 'ok'; r.total = l.total; r.totalCny = l.totalCny;
                const imgTag = (p.img && chosen.dist != null) ? (chosen.dist <= 14 ? '图片匹配' : `图片差异 ${chosen.dist}/64`) : '无图比对';
                r.note = buildNote(d, l, `${imgTag}，相似度 ${chosen.score.toFixed(2)}`);
              }
            }
          }
        }
      }
    } catch (e) {
      r.status = 'error'; r.note = String(e.message || e).slice(0, 120);
    }
    p.amazon = r;
    state.status.done = i + 1;
    state.status.message = `已完成 ${i + 1}/${state.products.length}`;
    state.updatedAt = r.updatedAt;
    saveState();
    await new Promise((z) => setTimeout(z, 1500 + Math.random() * 1200));
  }
  state.status.running = false;
  state.status.message = paused ? '亚马逊风控中，已暂停：请 10 分钟后再点「开始对比」，会跳过已完成继续补跑' : (stopFlag ? '已停止' : '对比完成');
  paused = false;
  stopFlag = false;
  saveState();
}

function summary() {
  const ps = state.products;
  const compared = ps.filter((p) => p.amazon && p.amazon.totalCny != null).length;
  const priceAbnormal = ps.filter((p) => p.amazon && p.amazon.totalCny != null && p.taobaoPrice != null && p.taobaoPrice - p.amazon.totalCny < 50).length;
  const notShippable = ps.filter((p) => p.amazon && (p.amazon.shipsToChina === false || p.amazon.status === 'unavailable')).length;
  return { total: ps.length, compared, priceAbnormal, notShippable, rate: RATE };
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
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, { products: state.products, status: state.status, summary: summary(), updatedAt: state.updatedAt, curl: hasCurl });
    if (req.method === 'GET' && p === '/api/probe') {
      const asin = url.searchParams.get('asin') || '';
      if (!/^[A-Za-z0-9]{10}$/.test(asin)) return send(res, 400, { ok: false, error: 'ASIN 需要 10 位' });
      return send(res, 200, { ok: true, data: await probeAsin(asin) });
    }
    if (req.method === 'POST' && p === '/api/upload') {
      const body = await readBody(req);
      const list = Array.isArray(body.products) ? body.products : [];
      state.products = list.map((x) => ({
        id: String(x.id || ''), title: String(x.title || ''), taobaoPrice: x.price == null ? null : Number(x.price),
        img: String(x.img || ''), url: `https://item.taobao.com/item.htm?id=${x.id}`, amazon: null,
      })).filter((x) => x.id);
      state.status = { running: false, done: 0, total: state.products.length, message: `已导入 ${state.products.length} 个商品` };
      state.updatedAt = '';
      saveState();
      return send(res, 200, { ok: true, total: state.products.length });
    }
    if (req.method === 'POST' && p === '/api/pin') {
      const body = await readBody(req);
      const item = state.products.find((x) => x.id === String(body.id || ''));
      const m = String(body.url || body.asin || '').match(/([A-Za-z0-9]{10})/);
      if (!item) return send(res, 404, { ok: false, error: '商品不存在' });
      if (!m) return send(res, 400, { ok: false, error: '请提供亚马逊链接或 10 位 ASIN' });
      item.amazon = await probeAsin(m[1]);
      saveState();
      return send(res, 200, { ok: true, amazon: item.amazon });
    }
    if (req.method === 'POST' && p === '/api/compare') {
      if (state.status.running) return send(res, 409, { ok: false, error: '已有任务在运行' });
      if (!state.products.length) return send(res, 400, { ok: false, error: '请先上传商品表格' });
      stopFlag = false;
      compareAll();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/stop') { stopFlag = true; return send(res, 200, { ok: true }); }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, 500, { ok: false, error: String(e.message || e) });
  }
});

server.listen(Number(PORT), '0.0.0.0', () => console.log(`listening on ${PORT} curl=${hasCurl}`));
