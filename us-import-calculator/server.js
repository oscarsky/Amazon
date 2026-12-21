'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const PORT = Number(process.env.PORT || 8000);
const INDEX_HTML = path.join(__dirname, 'index.html');

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const ALLOW_HOST = /(^|\.)(amazon\.[a-z.]{2,10}|a\.co|amzn\.to|amzn\.eu)$/i;

const WEIGHT_UNITS = [
  { re: /(\d+(?:[.,]\d+)?)\s*(?:pounds?|lbs?\.?)\b/i, toGram: 453.59237 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:ounces?|oz\.?)\b/i, toGram: 28.349523125 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:kilograms?|kgs?)\b/i, toGram: 1000 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:grams?|gr|g)\b/i, toGram: 1 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:磅)/, toGram: 453.59237 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:盎司)/, toGram: 28.349523125 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:千克|公斤)/, toGram: 1000 },
  { re: /(\d+(?:[.,]\d+)?)\s*(?:克)/, toGram: 1 }
];

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lrm;|&rlm;|&#8206;|&#8207;/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripTags(s) {
  return decodeEntities(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parsePriceText(raw) {
  if (!raw) return null;
  const text = decodeEntities(String(raw).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
  const m = text.match(/(\d[\d,]*(?:\.\d+)?)/);
  if (!m) return null;
  const amount = parseFloat(m[1].replace(/,/g, ''));
  if (!isFinite(amount) || amount <= 0) return null;

  let currency = null;
  if (/CNY|RMB|人民币/i.test(text) || /[￥¥]/.test(text)) currency = 'CNY';
  if (/US\$|\bUSD\b/i.test(text)) currency = 'USD';
  else if (/CDN\$|CA\$|\bCAD\b/i.test(text)) currency = 'CAD';
  else if (/A\$|\bAUD\b/i.test(text)) currency = 'AUD';
  else if (/£|\bGBP\b/i.test(text)) currency = 'GBP';
  else if (/€|\bEUR\b/i.test(text)) currency = 'EUR';
  else if (/^\s*\$/.test(text) && !currency) currency = 'USD';

  return { amount: Math.round(amount * 100) / 100, currency, text };
}

function extractPrice(html) {
  const core = html.match(/id="corePriceDisplay_desktop_feature_div"[\s\S]{0,6000}/i)
    || html.match(/id="corePrice_desktop"[\s\S]{0,6000}/i);
  const scope = core ? core[0] : html;

  const listPatterns = [
    /class="basisPrice"[\s\S]{0,500}?<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /id="listPrice"[\s\S]{0,300}?<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /data-a-strike="true"[\s\S]{0,300}?<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /a-text-price[\s\S]{0,200}?<span class="a-offscreen">([^<]{1,32})<\/span>/i
  ];

  const currentPatterns = [
    /<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /id="price_inside_buybox"[^>]*>\s*([^<]{1,32})</i
  ];

  const tryPatterns = (source, patterns) => {
    for (const re of patterns) {
      const m = source.match(re);
      if (!m) continue;
      const p = parsePriceText(m[1]);
      if (p && p.amount > 0) return p;
    }
    return null;
  };

  const fallbackPatterns = [
    /id="price_inside_buybox"[^>]*>\s*([^<]{1,32})</i,
    /id="priceblock_ourprice"[^>]*>\s*([^<]{1,32})</i,
    /id="priceblock_dealprice"[^>]*>\s*([^<]{1,32})</i,
    /id="tp_price_block_total_price_ww"[\s\S]{0,800}?<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /<span class="a-price[^"]*"[^>]*data-a-color="price"[^>]*>[\s\S]{0,220}?<span class="a-offscreen">([^<]{1,32})<\/span>/i,
    /id="buybox"[\s\S]{0,6000}?<span class="a-offscreen">([$£€¥￥][^<]{0,20})<\/span>/i,
    /property="og:price:amount"\s+content="([^"]{1,24})"/i
  ];

  if (core) {
    const hit = tryPatterns(scope, listPatterns) || tryPatterns(scope, currentPatterns);
    if (hit) return hit;
  }
  return tryPatterns(html, fallbackPatterns);
}

function detailsRegion(html) {
  const markers = [
    'id="productDetails_feature_div"',
    'id="prodDetails"',
    'id="productDetails_techSpec_section_1"',
    'id="productDetails_detailBullets_sections1"',
    'id="detailBullets_feature_div"',
    'id="productOverview_feature_div"',
    'id="productDetails_db_sections"',
    'id="productDetails_techSpec_section_2"'
  ];
  let start = -1;
  for (const m of markers) {
    const i = html.indexOf(m);
    if (i >= 0 && (start < 0 || i < start)) start = i;
  }
  return start >= 0 ? html.slice(start, start + 60000) : '';
}

function parseWeightText(text) {
  if (!text) return null;
  for (const u of WEIGHT_UNITS) {
    const m = text.match(u.re);
    if (!m) continue;
    const n = parseFloat(m[1].replace(/,/g, ''));
    if (!isFinite(n) || n <= 0) continue;
    return { grams: Math.round(n * u.toGram * 100) / 100, raw: m[0].trim() };
  }
  return null;
}

function segmentAfter(html, label, size) {
  const i = html.search(label);
  if (i < 0) return null;
  return stripTags(html.slice(i, i + (size || 320)));
}

function toGrams(numberText, unitText) {
  const n = parseFloat(String(numberText).replace(/,/g, ''));
  if (!isFinite(n) || n <= 0) return null;
  const u = String(unitText).toLowerCase();
  let factor = 1;
  if (/^(pound|pounds|lb|lbs)/.test(u) || u === '磅') factor = 453.59237;
  else if (/^(ounce|ounces|oz)/.test(u) || u === '盎司') factor = 28.349523125;
  else if (/^(kilogram|kilograms|kg|kgs)/.test(u) || u === '千克' || u === '公斤') factor = 1000;
  return { grams: Math.round(n * factor * 100) / 100, raw: (numberText + ' ' + unitText).trim() };
}

function pageText(html) {
  return stripTags(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  );
}

function weightInRegion(region) {
  let m = region.match(/Item\s*Weight\s*<\/th>\s*<td[^>]*>([\s\S]{0,160}?)<\/td>/i);
  if (m) {
    const w = parseWeightText(stripTags(m[1]));
    if (w) return w;
  }

  m = region.match(/Item\s*Weight[^<]{0,30}<\/span>\s*(?:<\/div>)?\s*<span[^>]*>([\s\S]{0,160}?)<\/span>/i);
  if (m) {
    const w = parseWeightText(stripTags(m[1]));
    if (w) return w;
  }

  const i = region.search(/Item\s*Weight/i);
  if (i >= 0) {
    const w = parseWeightText(stripTags(region.slice(i, i + 300)));
    if (w) return w;
  }
  return null;
}

function extractWeight(html) {
  const region = detailsRegion(html);
  if (region) {
    const w = weightInRegion(region);
    if (w) return w;
  }

  const measured = segmentAfter(html, /Measurements/i, 700);
  if (measured) {
    const w = parseWeightText(measured);
    if (w) return w;
  }

  const labels = [
    /Item\s*Weight/i,
    /Shipping\s*Weight/i,
    /Product\s*Weight/i,
    /商品重量/,
    /Product\s*Dimensions/i,
    /商品尺寸/
  ];
  for (const label of labels) {
    const seg = segmentAfter(html, label);
    if (!seg) continue;
    const w = parseWeightText(seg);
    if (w) return w;
  }

  const bullets = html.match(/id="detailBullets_feature_div"[\s\S]{0,8000}/i);
  if (bullets) {
    const w = parseWeightText(stripTags(bullets[0]));
    if (w) return w;
  }

  const text = pageText(html);
  const unit = '(pounds?|lbs?\\.?|ounces?|oz\\.?|kilograms?|kgs?|grams?|gr|g)';
  const patterns = [
    new RegExp('(?:item|product|shipping|net|商品)\\s*weight\\s*[:：]?\\s*(\\d+(?:[.,]\\d+)?)\\s*' + unit, 'i'),
    new RegExp('\\bweight\\b\\s*[:：]?\\s*(\\d+(?:[.,]\\d+)?)\\s*' + unit, 'i'),
    new RegExp('weighs?\\s*(?:approximately|approx\\.?|about|around)?\\s*(\\d+(?:[.,]\\d+)?)\\s*' + unit, 'i')
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const w = toGrams(m[1], m[2]);
    if (w) return w;
  }
  return null;
}

function extractTitle(html) {
  const m = html.match(/id="productTitle"[^>]*>([\s\S]{1,600}?)<\/span>/i);
  if (m) {
    const t = stripTags(m[1]);
    if (t) return t;
  }
  const og = html.match(/property="og:title"\s+content="([^"]{1,400})"/i);
  return og ? decodeEntities(og[1]).trim() : null;
}

function extractAsin(url) {
  const m = String(url).match(/\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})\b/i);
  if (m) return m[1].toUpperCase();
  const raw = String(url).match(/^[A-Z0-9]{10}$/i);
  return raw ? raw[0].toUpperCase() : null;
}

function normalizeInputUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try {
    u = new URL(raw);
  } catch (e) {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!ALLOW_HOST.test(u.hostname)) return null;
  return u;
}

function productUrl(u) {
  const next = new URL(u.toString());
  next.searchParams.set('language', 'en_US');
  next.searchParams.set('currency', 'USD');
  return next.toString();
}

function isChallenge(html) {
  return /validateCaptcha|Enter the characters you see below|Click the button below to continue shopping/i.test(html);
}

function curlFetch(target) {
  return new Promise((resolve) => {
    const args = [
      '-sS', '-L', '--max-time', '25', '--compressed',
      '-A', UA_DESKTOP,
      '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      '-H', 'Accept-Language: en-US,en;q=0.9',
      '-H', 'Cookie: i18n-prefs=USD; lc-main=en_US',
      '-w', '\n__STATUS__%{http_code}',
      target
    ];
    execFile('curl', args, { maxBuffer: 16 * 1024 * 1024, timeout: 30000 }, (err, stdout) => {
      if (!stdout) return resolve(null);
      const at = stdout.lastIndexOf('__STATUS__');
      if (at < 0) return resolve(null);
      const status = Number(stdout.slice(at + 10).trim());
      resolve({ status, html: stdout.slice(0, at) });
    });
  });
}

async function fetchPage(target) {
  const viaCurl = await curlFetch(target);
  if (viaCurl) {
    if (viaCurl.status === 200 && viaCurl.html.length > 20000 && !isChallenge(viaCurl.html)) {
      return { ok: true, html: viaCurl.html, finalUrl: target };
    }
    if (viaCurl.status === 404) {
      return { ok: false, message: '亚马逊返回 404，链接可能无效或商品已下架' };
    }
    if (viaCurl.status === 200 && isChallenge(viaCurl.html)) {
      return { ok: false, message: '被亚马逊反爬验证拦截，请稍后重试或手动填写' };
    }
  }

  const attempts = [
    { ua: UA_DESKTOP, cookie: 'i18n-prefs=USD; lc-main=en_US' },
    { ua: UA_MAC, cookie: 'lc-main=en_US' }
  ];
  let status = 0;
  let html = '';

  for (const a of attempts) {
    try {
      const res = await fetch(target, {
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
        headers: {
          'User-Agent': a.ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          'Upgrade-Insecure-Requests': '1',
          'Cookie': a.cookie
        }
      });
      status = res.status;
      html = await res.text();
      if (res.ok && html.length > 20000 && !isChallenge(html)) {
        return { ok: true, html, finalUrl: res.url || target };
      }
    } catch (e) {
      status = 0;
    }
  }

  if (status === 404) return { ok: false, message: '亚马逊返回 404，链接可能无效或商品已下架' };
  if (status === 503 || status === 403) return { ok: false, message: '亚马逊返回 ' + status + '（反爬拦截），请稍后重试' };
  if (status === 0) return { ok: false, message: '请求亚马逊超时或网络不可达' };
  return { ok: false, message: '亚马逊返回异常状态 ' + status };
}

const PEER_API = 'https://37k9e4qxh70lrplucwu.traesite.cn/api/scrape';

async function peerScrape(target) {
  try {
    const res = await fetch(PEER_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: target }),
      signal: AbortSignal.timeout(50000)
    });
    if (!res.ok) return null;
    const j = await res.json();
    return j && j.ok && j.data ? j.data : null;
  } catch (e) {
    return null;
  }
}

function weightFromBullets(bullets) {
  if (!Array.isArray(bullets)) return null;
  for (const b of bullets) {
    if (!/重量|weight/i.test(String(b))) continue;
    const w = parseWeightText(String(b));
    if (w) return w;
  }
  return null;
}

function priceFromPeer(data) {
  const detail = data.priceDetail || {};
  const raw = detail.unit || detail.total || data.price;
  return parsePriceText(raw);
}

async function handleParse(input) {
  const u = normalizeInputUrl(input);
  if (!u) return { ok: false, message: '链接无效，请填写 amazon.com 等亚马逊商品链接' };

  const asin = extractAsin(u.toString());
  const cached = asin ? cache.get(asin) : null;
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.data;

  const desktop = await fetchPage(productUrl(u));
  let result = null;
  const diag = { desktop: desktop.ok ? 'ok' : desktop.message };

  if (desktop.ok) {
    const title = extractTitle(desktop.html);
    if (title) {
      const price = extractPrice(desktop.html);
      const weight = extractWeight(desktop.html);
      result = {
        source: 'desktop',
        title,
        price: price ? price.amount : null,
        currency: price ? price.currency : null,
        priceText: price ? price.text : null,
        weightGram: weight ? weight.grams : null,
        weightText: weight ? weight.raw : null,
        unavailable: /outOfStockBuyBox_feature_div|Currently unavailable/i.test(desktop.html)
      };
    }
  }

  if (!result && asin) {
    const mobile = await fetchPage('https://www.amazon.com/gp/aw/d/' + asin + '?language=en_US');
    diag.mobile = mobile.ok ? 'ok' : mobile.message;
    if (mobile.ok) {
      const title = extractTitle(mobile.html);
      if (title) {
        result = {
          source: 'mobile',
          blocked: true,
          title,
          price: null,
          currency: null,
          priceText: null,
          weightGram: null,
          weightText: null
        };
      }
    }
  }

  if (!result || !result.price || !result.weightGram) {
    const peer = await peerScrape(productUrl(u));
    diag.peer = peer ? 'ok' : 'failed';
    if (peer && peer.title) {
      if (!result) {
        result = {
          source: 'peer',
          title: peer.title,
          price: null,
          currency: null,
          priceText: null,
          weightGram: null,
          weightText: null
        };
      }
      if (!result.title) result.title = peer.title;
      if (!result.weightGram) {
        const w = weightFromBullets(peer.bullets);
        if (w) {
          result.weightGram = w.grams;
          result.weightText = w.raw;
        }
      }
      if (!result.price) {
        const p = priceFromPeer(peer);
        if (p) {
          result.price = p.amount;
          result.currency = p.currency;
          result.priceText = p.text;
          result.note = '价格为亚马逊展示的当前售价，非 List Price 原价，需要时请手动改成原价';
        }
      }
      result.blocked = false;
      result.source = 'peer';
    }
  }

  if (result) return finish(asin, result);
  return {
    ok: false,
    message: (desktop && desktop.message) || '抓取失败，请手动填写',
    diag
  };
}

const cache = new Map();

function finish(asin, data) {
  const result = {
    ok: true,
    asin: asin || null,
    source: data.source || 'desktop',
    blocked: !!data.blocked,
    title: data.title,
    price: data.price,
    currency: data.currency,
    priceText: data.priceText,
    weightGram: data.weightGram,
    weightText: data.weightText,
    unavailable: !!data.unavailable,
    hint: data.note || (data.blocked
      ? '亚马逊拦截了详情页抓取，仅取到商品名，价格与重量请手动填写'
      : (data.price ? null : '亚马逊未对该地区返回价格（常见于不直邮中国的商品），请手动填写货值'))
  };
  if (asin && !data.blocked) {
    if (cache.size > 200) cache.clear();
    cache.set(asin, { at: Date.now(), data: result });
  }
  return result;
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch (e) {
    res.writeHead(400);
    return res.end('Bad Request');
  }

  if (url.pathname === '/api/parse') {
    const target = url.searchParams.get('url');
    if (!target) return sendJson(res, 400, { ok: false, message: '缺少 url 参数' });
    try {
      const data = await handleParse(target);
      return sendJson(res, data.ok ? 200 : 200, data);
    } catch (e) {
      return sendJson(res, 500, { ok: false, message: '抓取失败：' + (e && e.message ? e.message : '未知错误') });
    }
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    fs.readFile(INDEX_HTML, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('页面加载失败');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(buf);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('calculator server listening on ' + PORT);
});

module.exports = { extractPrice, extractWeight, extractTitle, extractAsin, parseWeightText, handleParse };
