/**
 * 亚马逊商品信息采集工具 - Node.js 版
 * 支持：主图/视频下载、标题、SKU、价格、关于此商品、品牌名称
 * 繁体自动转简体（品牌名除外），文字可复制，图片视频可下载
 */
const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const OpenCC = require('opencc-js');
const archiver = require('archiver');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const url = require('url');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PORT || 8000;
const TMP_DIR = process.env.TMPDIR || '/tmp';

// 繁体 -> 简体
const converter = OpenCC.Converter({ from: 'tw', to: 'cn' });

// 多个真实浏览器 UA 轮换
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
];

function buildHeaders() {
  const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  const isWin = ua.includes('Windows');
  return {
    'User-Agent': ua,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': isWin ? '"Windows"' : '"macOS"',
  };
}

function t2s(text) {
  if (!text) return text;
  try { return converter(text); } catch (e) { return text; }
}

function cleanText(text) {
  if (!text) return text;
  return text
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 复用亚马逊会话 cookie（session-id 等）。裸语言 cookie 没有会话容易被判异常。
let amazonSession = { ck: '', at: 0 };
async function getAmazonSession(force) {
  if (!force && amazonSession.ck && Date.now() - amazonSession.at < 5 * 60 * 1000) return amazonSession.ck;
  // 亚马逊无 session-id 的裸 cookie 基本必被拦，先用轻量页面拿会话
  const endpoints = [
    'https://www.amazon.com/gp/cart/view.html',
    'https://www.amazon.com/-/zh/',
  ];
  for (const ep of endpoints) {
    try {
      const r = await axios.get(ep, {
        headers: buildHeaders(),
        timeout: 4500,
        decompress: true,
        validateStatus: () => true,
      });
      const ck = (r.headers['set-cookie'] || [])
        .map(c => c.split(';')[0])
        .filter(p => !/^(lc-main|i18n-prefs)=/i.test(p))
        .join('; ');
      if (ck) {
        amazonSession = { ck, at: Date.now() };
        return ck;
      }
    } catch (e) { /* 换下一个端点 */ }
  }
  return '';
}

/**
 * 抓取亚马逊商品页面（直接获取源码，不走验证流程）
 */
async function fetchAmazon(productUrl) {
  // 规范化 URL，强制 zh_CN + CNY，配送至中国（价格另从美国站页取美元原价）
  const parsed = new URL(productUrl);
  parsed.searchParams.set('language', 'zh_CN');
  parsed.searchParams.set('currency', 'CNY');
  parsed.searchParams.set('shipToCountry', 'CN');
  const cleanUrl = parsed.toString();

  let lastErr = null;
  let fallbackBody = null; // 非中文但有效的商品页（最后兜底，交给上层翻译）
  // 语言/币种 cookie：不携带会拿到英文 UI + 美元价
  const LOCALE_COOKIE = 'lc-main=zh_CN; i18n-prefs=CNY';
  // 平台网关 30s 超时：抓取阶段最多用 16s，剩余留给变体图与翻译
  const fetchDeadline = Date.now() + 14000;
  let sessionCk = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0 && Date.now() > fetchDeadline) break;
    try {
      const headers = buildHeaders();
      headers['Referer'] = 'https://www.amazon.com/-/zh/';
      if (attempt === 0) {
        // 会话 cookie + 语言 cookie（实测最稳：不带 session-id 的裸 cookie 容易被判异常）
        if (sessionCk === null) sessionCk = await getAmazonSession();
        headers['Cookie'] = sessionCk ? LOCALE_COOKIE + '; ' + sessionCk : LOCALE_COOKIE;
      } else if (attempt === 1) {
        // 刷新会话再试一次
        sessionCk = await getAmazonSession(true);
        headers['Cookie'] = sessionCk ? LOCALE_COOKIE + '; ' + sessionCk : LOCALE_COOKIE;
      } else {
        headers['Cookie'] = LOCALE_COOKIE;
      }

      const r = await axios.get(cleanUrl, {
        headers,
        maxRedirects: 5,
        timeout: 6000,
        decompress: true,
      });
      const body = typeof r.data === 'string' ? r.data : '';

      const isCaptcha = !body || body.includes('validateCaptcha') || body.includes('Type the characters');
      const isProduct = /id="productTitle"/.test(body);
      const isZh = /[\u4e00-\u9fa5]{2,}/.test(body);

      if (r.status === 200 && !isCaptcha && isProduct) {
        if (isZh) return body;          // 中文页：直接用
        fallbackBody = body;            // 英文页：记下来，交给上层翻译
      }
      lastErr = r.status === 200 ? (isCaptcha ? 'captcha' : 'non-product') : `status=${r.status}`;
    } catch (e) {
      lastErr = e.message;
    }
    await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
  }
  if (fallbackBody) return fallbackBody;
  throw new Error(`请求失败（${lastErr}），请稍后重试`);
}

/**
 * 解析所有主图大图（高清原图）
 */
function parseImages($) {
  const seen = [];
  const seenIds = new Set();

  // 从 landingImage 的 data-a-dynamic-image 提取最大尺寸图
  const li = $('#landingImage');
  if (li.length) {
    const dyn = li.attr('data-a-dynamic-image');
    if (dyn) {
      try {
        const map = JSON.parse(dyn);
        const urls = Object.keys(map);
        // 找最大尺寸的图
        let bestUrl = '', bestSize = 0;
        for (const u of urls) {
          const dims = map[u];
          const size = (dims[0] || 0) * (dims[1] || 0);
          if (size > bestSize) { bestSize = size; bestUrl = u; }
        }
        if (bestUrl) {
          const m = bestUrl.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
          const bid = m ? m[1] : bestUrl;
          if (!seenIds.has(bid)) {
            seenIds.add(bid);
            seen.push(bestUrl);
          }
        }
      } catch (e) { /* ignore */ }
    }
    // data-old-hires 作为兜底
    if (seen.length === 0) {
      const oh = li.attr('data-old-hires');
      if (oh) {
        const m = oh.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
        const bid = m ? m[1] : oh;
        if (!seenIds.has(bid)) {
          seenIds.add(bid);
          seen.push(oh);
        }
      }
    }
  }

  // 从 altImages 缩略图提取，转成最大尺寸 SL2000
  $('#altImages img').each((_, el) => {
    const src = $(el).attr('src') || '';
    const m = src.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
    if (m) {
      const bid = m[1];
      if (!seenIds.has(bid)) {
        seenIds.add(bid);
        seen.push(`https://m.media-amazon.com/images/I/${bid}._SL2000_.jpg`);
      }
    }
  });

  return seen;
}

/**
 * 主图视频（m3u8）
 */
function parseMainVideo(html) {
  const m = html.match(/https:\/\/m\.media-amazon\.com\/images\/S\/[^&"']+\.m3u8/);
  if (!m) return null;
  const master = m[0];
  return {
    master,
    stream720: master.replace('.hls.m3u8', '.hls720.m3u8'),
    // 480p 体积约为 720p 的 1/2，服务端转码更快，避免超时
    convert480: master.replace('.hls.m3u8', '.hls480.m3u8'),
  };
}

/**
 * 详情页品牌介绍视频（A+ 内容里的 VSE 播放器，通常是 mp4）
 */
function parseBrandVideo(html) {
  // A+ 品牌介绍视频（VSE 播放器）
  const bm = html.match(/videoUrl\s*:\s*['"](https:[^'"]+?\.mp4[^'"]*)['"]/i);
  if (bm) {
    const mp4Url = bm[1].replace(/\\\//g, '/').replace(/\\-/g, '-');
    return { master: null, stream720: null, mp4Url, brandVideo: true };
  }
  // 商品页视频的直链 MP4（Amazon 已转好的文件，取页面第一个视频）
  const dm = html.match(/https:\/\/m\.media-amazon\.com\/images\/S\/vse-vms-transcoding-artifact-[^"'\\\s]+?\/default\.jobtemplate\.mp4[^"'\\\s]*/);
  if (dm) {
    const mp4Url = dm[0].replace(/\\\//g, '/').replace(/\\-/g, '-');
    return { master: null, stream720: null, mp4Url, brandVideo: true };
  }
  return null;
}

/**
 * 用英文/美国站点再抓一次页面（品牌视频等 A+ 内容在中文配送页可能缺失）
 */
async function fetchAmazonEnglish(productUrl) {
  try {
    const parsed = new URL(productUrl);
    parsed.searchParams.set('language', 'en_US');
    parsed.searchParams.set('currency', 'USD');
    // 显式按美国站配送，避免「无法发往中国」的型号被隐藏
    parsed.searchParams.set('shipToCountry', 'US');
    const headers = buildHeaders();
    headers['Referer'] = 'https://www.amazon.com/';
    const sessionCk = await getAmazonSession();
    headers['Cookie'] = 'lc-main=en_US; i18n-prefs=USD' + (sessionCk ? '; ' + sessionCk : '');
    const r = await axios.get(parsed.toString(), {
      headers, maxRedirects: 5, timeout: 6000, decompress: true, validateStatus: () => true,
    });
    const body = typeof r.data === 'string' ? r.data : '';
    if (r.status === 200 && body.length > 50000 && !body.includes('validateCaptcha')) return body;
  } catch (e) { /* ignore */ }
  return '';
}

/**
 * 从详情表中按关键字查找值
 */
function parseDetailRow($, keywords) {
  // detailBullets li 结构
  for (const li of $('#detailBullets_feature_div li').toArray()) {
    const text = cleanText($(li).text());
    for (const kw of keywords) {
      if (text.includes(kw)) {
        const parts = text.split(/[:：]/);
        if (parts.length >= 2) return cleanText(parts.slice(1).join(':'));
      }
    }
  }
  // 所有 tr 结构（不限于特定表格）
  for (const tr of $('tr').toArray()) {
    const text = cleanText($(tr).text());
    for (const kw of keywords) {
      if (text.includes(kw)) {
        // 优先用 th/td 分割
        const th = $(tr).find('th').first().text().trim();
        const td = $(tr).find('td').first().text().trim();
        if (th && td) return cleanText(td);
        // 否则用冒号分割
        const parts = text.split(/[:：]/);
        if (parts.length >= 2) return cleanText(parts.slice(1).join(':'));
      }
    }
  }
  return null;
}

/**
 * 把文本里的盎司统一换算成 kg（如 1.38 Ounces -> 0.039 kg）
 */
function ozToKg(text) {
  if (!text) return text;
  const fmt = (v) => {
    const s = v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    return s + ' kg';
  };
  const fmtL = (v) => {
    const s = v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    return s + ' L';
  };
  return String(text)
    // 液量盎司是体积，换算成升（英文/中文写法分别处理，\b 对中文无效）
    .replace(/(\d+(?:\.\d+)?)\s*(?:fluid\s*ounces?|fl\.?\s*oz)\b/gi, (m, n) => fmtL(parseFloat(n) * 0.0295735))
    .replace(/(\d+(?:\.\d+)?)\s*液量盎司/g, (m, n) => fmtL(parseFloat(n) * 0.0295735))
    .replace(/(\d+(?:\.\d+)?)\s*(?:ounces?|oz)\b/gi, (m, n) => fmt(parseFloat(n) * 0.0283495))
    .replace(/(\d+(?:\.\d+)?)\s*盎司/g, (m, n) => fmt(parseFloat(n) * 0.0283495))
    .replace(/(\d+(?:\.\d+)?)\s*(?:pounds?|lbs?)\b/gi, (m, n) => fmt(parseFloat(n) * 0.45359237))
    .replace(/(\d+(?:\.\d+)?)\s*磅/g, (m, n) => fmt(parseFloat(n) * 0.45359237))
    // 已是公制重量，统一写成 kg
    .replace(/(\d+(?:\.\d+)?)\s*(?:公斤|千克)/g, (m, n) => fmt(parseFloat(n)))
    .replace(/(\d+(?:\.\d+)?)\s*(?:kg|kilograms?|kilogrammes?)\b/gi, (m, n) => fmt(parseFloat(n)))
    .replace(/(\d+(?:\.\d+)?)\s*(?:克|grams?\b|g\b)/gi, (m, n) => fmt(parseFloat(n) / 1000));
}

/**
 * 英寸尺寸换算成 cm（如 11.22"D x 8.03"W x 5.51"H -> 28.5 x 20.4 x 14 cm）
 */
function inchesToCm(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(?:"|”|inch(?:es)?|英寸)\s*[DWH]?\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:"|”|inch(?:es)?|英寸)\s*[DWH]?\s*[x×]\s*(\d+(?:\.\d+)?)\s*(?:"|”|inch(?:es)?|英寸)/i);
  if (!m) return null;
  return [m[1], m[2], m[3]]
    .map(n => String(Math.round(parseFloat(n) * 2.54 * 10) / 10))
    .join(' x ') + ' cm';
}

/**
 * 采集「尺寸 / 重量」类参数（用于「关于此商品」展示）
 */
function parseSizeWeightSpecs($) {
  const out = [];
  const seen = new Set();
  const LABEL = /^(item weight|item dimensions(?: d x w x h)?|product dimensions(?: d x w x h)?|package dimensions(?: d x w x h)?|unit count|liquid volume|number of items|net content|volume|商品重量|物品重量|产品重量|商品尺寸|包装尺寸|净含量|容量|尺寸|重量|单件重量|单位数量|单位计数|液体容量|液体体积|商品数量)$/i;
  const normalize = (l) => {
    const s = String(l).trim();
    if (/item weight/i.test(s)) return '商品重量';
    if (/item dimensions/i.test(s)) return '商品尺寸';
    if (/product dimensions/i.test(s)) return '商品尺寸';
    if (/package dimensions/i.test(s)) return '包装尺寸';
    if (/unit count/i.test(s)) return '单位数量';
    if (/liquid volume/i.test(s)) return '液体容量';
    if (/number of items/i.test(s)) return '商品数量';
    if (/net content/i.test(s)) return '净含量';
    if (/^volume$/i.test(s)) return '容量';
    if (/单位计数|件数/.test(s)) return '单位数量';
    if (/液体体积/.test(s)) return '液体容量';
    return s;
  };
  const add = (label, value) => {
    const l0 = cleanText(label).replace(/[:：]\s*$/, '');
    const v0 = cleanText(value);
    if (!l0 || !v0 || !LABEL.test(l0)) return;
    const l = normalize(l0);
    // 尺寸行里带重量时拆成两行：尺寸、重量
    if (/尺寸/.test(l)) {
      const m = v0.match(/^([^;；]+)[;；]\s*(.+)$/);
      if (m && /kg|公斤|千克|克|斤|oz|ounce|pound|lb\b|磅|盎司/i.test(m[2])) {
        add(l0, m[1]);
        add('Item Weight', m[2]);
        return;
      }
    }
    if (seen.has(l)) return;
    seen.add(l);
    // 单位数量是「几件 × 容量」，保留原单位并附上换算后的重量
    if (l === '单位数量') {
      const zh = v0
        .replace(/(\d+(?:\.\d+)?)\s*(?:fluid\s*ounces?|fl\.?\s*oz)\b/gi, (m, n) => n + ' 液量盎司')
        .replace(/(\d+(?:\.\d+)?)\s*(?:ounces?|oz)\b/gi, (m, n) => n + ' 盎司')
        .replace(/(\d+(?:\.\d+)?)\s*(?:pounds?|lbs?)\b/gi, (m, n) => n + ' 磅')
        .replace(/(\d+(?:\.\d+)?)\s*(?:grams?|g)\b/gi, (m, n) => n + ' 克')
        .replace(/(\d+(?:\.\d+)?)\s*(?:count|ct)\b/gi, (m, n) => n + ' 件');
      const kg = ozToKg(v0);
      out.push(l + '：' + (kg !== v0 ? `${zh}（${kg}）` : zh));
      return;
    }
    out.push(l + '：' + (inchesToCm(v0) || ozToKg(v0)));
  };

  // 商品信息表格（技术参数 / 详情表）
  $('#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productDetails_db_sections tr, #productDetails_feature_div tr, #prodDetails tr, #productOverview_feature_div tr').each((_, tr) => {
    const th = cleanText($(tr).find('th').first().text());
    const td = cleanText($(tr).find('td').first().text());
    if (th && td) add(th, td);
  });

  // 详情项目列表（Item Weight : 1.38 Ounces）
  $('#detailBullets_feature_div li').each((_, li) => {
    const t = cleanText($(li).text());
    const idx = t.search(/[:：]/);
    if (idx > 0) add(t.slice(0, idx), t.slice(idx + 1));
  });

  // 页面右侧「Measurements / 测量值」表格（懒加载侧边栏，可能不在上述容器里）
  $('table.prodDetTable tr').each((_, tr) => {
    const th = cleanText($(tr).find('th').first().text());
    const td = cleanText($(tr).find('td').first().text());
    if (th && td) add(th, td);
  });

  return out;
}

function parseBrand($) {
  // 优先从商品详情表（productDetails_db_sections / detailBullets）里取"品牌"字段
  // 注意：表格里的"品牌"就是真正的商品品牌（Boka、Pure Protein），而 byline 是店铺名（旗舰店）
  const brandKeywords = [
    '品牌', '品牌名称', '品牌名稱',   // 中文
    'Brand', 'Brand Name',           // 英文
  ];
  let brand = parseDetailRow($, brandKeywords);
  if (brand) return brand;
  // 兜底：byline / 品牌旗舰店链接（从"访问 X 品牌旗舰店"里提取 X）
  const a = $('a#bylineInfo, a[href*="/stores/"]').first();
  if (a.length) {
    const txt = a.text().trim();
    // 匹配各种形态：造訪 X 品牌旗舰店 / 访问 X 品牌旗舰店 / Visit the X Store / X Storefront
    const m1 = txt.match(/(?:造訪|访问|Visit)\s*(?:the\s*)?([^\s品牌旗]{1,50})\s*(?:品牌)?旗舰店?/i);
    if (m1) return cleanText(m1[1]);
    const m2 = txt.match(/(?:Visit|访问)\s*(?:the\s*)?([^\s]+?)\s*(?:Store|旗舰店)/i);
    if (m2) return cleanText(m2[1]);
    // href 里 /stores/BrandName/... 提取品牌名
    const href = a.attr('href') || '';
    const hm = href.match(/\/stores\/([^/?]+)/i);
    if (hm) return cleanText(hm[1].replace(/-/g, ' '));
    if (txt && txt.length < 60) return cleanText(txt);
  }
  return null;
}

/**
 * 解析商品尺寸/规格信息（优先返回变体规格，保留英文原文如 "1.38 Ounce (Pack of 50)"）
 */
function parseDimensions($) {
  // 1. 优先返回当前选中的变体规格（如 "1.38 Ounce (Pack of 50)"）
  const selected = parseSelectedVariant($);
  if (selected) return selected;

  // 2. 从标题中提取规格信息
  const titleEl = $('#productTitle');
  const titleText = cleanText(titleEl.text().trim());
  const specMatch = titleText.match(/(\d+\.?\d*)\s*(Ounce|Ounces|oz|ml|mL|gram|grams|pound|pounds|lb|lbs|bottle|bottles|jar|jars|bag|bags|box|boxes|can|cans|pack|packs|count|ct)/gi);
  if (specMatch && specMatch.length) {
    return specMatch.join(' ');
  }

  // 3. 兜底：Item Weight
  const itemWeight = parseDetailRow($, ['Item Weight', '商品重量', '物品重量', '產品重量']);
  if (itemWeight) return itemWeight;

  // 4. 商品尺寸
  const dimensions = parseDetailRow($, ['Product Dimensions', '商品尺寸', '產品尺寸', '尺寸']);
  if (dimensions) return dimensions;

  return null;
}

/**
 * 解析当前选中的变体名称（保留英文原文）
 */
function parseSelectedVariant($) {
  // 0. data-initiallySelected="true" 的 swatch li —— Amazon 新版结构
  const initSel = $('li[data-initiallyselected="true"], li[data-initiallySelected="true"]').toArray();
  for (const el of initSel) {
    const txt = cleanText($(el).find('.swatch-title-text-display, .a-button-text').first().text());
    if (txt && txt.length > 0 && txt.length < 80) return txt;
  }
  // 1. 遍历所有 a-button-selected 内的图片，找第一个有 alt 的
  const selImgs = $('.a-button-selected img').toArray();
  for (const el of selImgs) {
    const alt = cleanText($(el).attr('alt') || '');
    if (alt) return alt;
  }
  // 2. aria-pressed=true 的按钮
  const pressed = $('[aria-pressed="true"] img').toArray();
  for (const el of pressed) {
    const alt = cleanText($(el).attr('alt') || '');
    if (alt) return alt;
  }
  // 3. 下拉选择框中选中的 option
  const selSelects = $('select#variation_size_name option:checked, select[name*="size_name"] option:checked, select[name*="variation"] option:checked').toArray();
  for (const el of selSelects) {
    const txt = cleanText($(el).text());
    if (txt && txt !== '--选择--' && txt !== '--Select--' && !/请选择|Select/i.test(txt)) {
      return txt;
    }
  }
  // 4. 遍历所有 a-button-selected，找第一个有有效文本的
  const selBtns = $('.a-button-selected').toArray();
  for (const el of selBtns) {
    const txt = cleanText($(el).text());
    if (txt && txt.length > 0 && txt.length < 80) return txt;
  }
  return null;
}

/**
 * 将变体名称翻译为中文
 */
function translateVariant(name) {
  if (!name) return name;
  let s = name;
  // 常见包装词汇翻译
  const rules = [
    [/\bCombo Pack\b/gi, '组合装'],
    [/\bVariety Pack\b/gi, '混合装'],
    [/\bPack of (\d+)\b/gi, '$1瓶装'],
    [/\b(\d+) Pack\b/gi, '$1瓶装'],
    [/\bPack\b/gi, '瓶装'],
    [/\bSingle\b/gi, '1瓶'],
    [/\bRefill\b/gi, '补充装'],
    [/\bCount\b/gi, '件'],
    [/\bCt\b/gi, '件'],
    [/\bOunce\b/gi, '盎司'],
    [/\bOunces\b/gi, '盎司'],
    [/(\d+)\s*oz\b/gi, '$1盎司'],
    [/\boz\b/gi, '盎司'],
    [/(\d+)\s*fl\s*oz\b/gi, '$1液量盎司'],
    [/\bml\b/gi, '毫升'],
    [/\bmL\b/gi, '毫升'],
    [/\bBottle\b/gi, '瓶'],
    [/\bBottles\b/gi, '瓶'],
    [/\bJar\b/gi, '罐'],
    [/\bJars\b/gi, '罐'],
    [/\bBag\b/gi, '袋'],
    [/\bBags\b/gi, '袋'],
    [/\bBox\b/gi, '盒'],
    [/\bBoxes\b/gi, '盒'],
    [/\bCan\b/gi, '罐'],
    [/\bCans\b/gi, '罐'],
    [/\bTube\b/gi, '支'],
    [/\bTubes\b/gi, '支'],
    [/\bBar\b/gi, '条'],
    [/\bBars\b/gi, '条'],
    [/\bTablet\b/gi, '片'],
    [/\bTablets\b/gi, '片'],
    [/\bCapsule\b/gi, '粒'],
    [/\bCapsules\b/gi, '粒'],
  ];
  for (const [re, rep] of rules) {
    s = s.replace(re, rep);
  }
  // "1 瓶装" -> "1瓶装" 等空格清理
  s = s.replace(/(\d+)\s+(瓶|罐|袋|盒|支|条|片|粒|件|盎司|毫升)/g, '$1$2');
  // 清理多余空格
  s = s.replace(/\s+/g, ' ').trim();
  // 繁体转简体
  s = t2s(s);
  return s;
}

/**
 * 提取页面中某个 JSON 对象（按平衡花括号匹配）
 */
function extractJsonObject(html, key) {
  const start = html.indexOf(key);
  if (start < 0) return null;
  const objStart = html.indexOf('{', start + key.length);
  if (objStart < 0) return null;
  let depth = 0, end = -1;
  for (let i = objStart; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  try { return JSON.parse(html.slice(objStart, end + 1)); } catch (e) { return null; }
}

/**
 * 提取页面中某个 JSON 数组（按平衡方括号匹配）
 */
function extractJsonArray(html, key) {
  const start = html.indexOf(key);
  if (start < 0) return null;
  const arrStart = html.indexOf('[', start + key.length);
  if (arrStart < 0) return null;
  let depth = 0, end = -1;
  for (let i = arrStart; i < html.length; i++) {
    if (html[i] === '[') depth++;
    else if (html[i] === ']') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  try { return JSON.parse(html.slice(arrStart, end + 1)); } catch (e) { return null; }
}

/**
 * 从页面 HTML 中解析 colorImages，返回变体名称 -> 图片条目数组 的映射
 * Amazon 近期结构：colorImages = { 'initial': A.$.parseJSON('[...]'), [otherKey]: A.$.parseJSON('[...]'), ... }
 * 每个变体可能有多张图，每个条目带 hiRes / large / physicalIdForMedia / variant(PTxx) 等字段
 */
function parseColorImages(html) {
  const result = {};
  // 1) 先找到 colorImages 的外层 { ... } 边界（用平衡大括号 + 字符串感知）
  const startIdx = html.search(/['"]colorImages['"]\s*:\s*\{/);
  if (startIdx < 0) return result;
  let i = html.indexOf('{', startIdx);
  if (i < 0) return result;
  let depth = 0, inStr = null, esc = false, close = -1;
  for (; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
    } else {
      if (c === '"' || c === "'") inStr = c;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { close = i; break; } }
    }
  }
  if (close < 0) return result;
  const objSrc = html.slice(startIdx, close + 1);
  // 2) 遍历每个 key -> A.$.parseJSON('...') 调用，用单引号内部不含转义作为边界
  const re = /(['"])([^'"]+)\1\s*:\s*A\.\$\.parseJSON\('([^']*?)'\)/g;
  let m;
  while ((m = re.exec(objSrc)) !== null) {
    const key = m[2].trim();
    let arr;
    try { arr = JSON.parse(m[3]); } catch (e) { continue; }
    if (Array.isArray(arr)) result[key] = arr;
  }
  return result;
}

/**
 * 从图片对象中提取高清 URL（hiRes 优先，large 兜底）
 */
function imgUrl(img) {
  if (!img) return null;
  return img.hiRes || img.large || null;
}

/**
 * 从 imageGalleryData 中提取画廊全部高清原图（页面"查看完整视图"展示的图）
 * 兼容数组格式和对象包裹数组格式
 */
function parseImageGalleryData(html) {
  const urls = [];
  const key = 'imageGalleryData';
  let pos = 0;
  while ((pos = html.indexOf(key, pos)) !== -1) {
    // 跳过关键词后的引号、冒号、等号、空白
    let i = pos + key.length;
    while (i < html.length && /[\s'":=]/.test(html[i])) i++;
    let end = -1;
    let isArray = false;
    if (html[i] === '[') {
      isArray = true;
      let depth = 0;
      for (let j = i; j < html.length; j++) {
        if (html[j] === '[') depth++;
        else if (html[j] === ']') { depth--; if (depth === 0) { end = j; break; } }
      }
    } else if (html[i] === '{') {
      // 对象格式，可能包含 images 数组或直接是图片对象
      let depth = 0;
      for (let j = i; j < html.length; j++) {
        if (html[j] === '{') depth++;
        else if (html[j] === '}') { depth--; if (depth === 0) { end = j; break; } }
      }
    }
    if (end < 0) { pos = i; continue; }
    try {
      const data = JSON.parse(html.slice(i, end + 1));
      if (Array.isArray(data)) {
        for (const item of data) { const u = imgUrl(item); if (u) urls.push(u); }
      } else if (data && typeof data === 'object') {
        // 可能是 {images: [...]} 或直接是图片对象
        if (Array.isArray(data.images)) {
          for (const item of data.images) { const u = imgUrl(item); if (u) urls.push(u); }
        } else {
          const u = imgUrl(data); if (u) urls.push(u);
        }
      }
    } catch (e) { /* ignore */ }
    pos = end + 1;
  }
  return urls;
}

/**
 * 从整个 HTML 中正则提取所有 hiRes 高清原图 URL
 * 覆盖 colorImages / imageGalleryData / 其他内联数据中的全部 hiRes 字段
 */
function parseAllHiResImages(html) {
  const urls = [];
  const re = /"hiRes"\s*:\s*"(https?:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    urls.push(m[1].replace(/\\\//g, '/'));
  }
  return urls;
}

/**
 * 解析所有SKU变体（名称 + 图片）
 */
function parseVariants($) {
  const variants = [];
  const seen = new Set();

  // 只在"变体选择容器"内扫描，避免把 #altImages 画廊缩略图误判为变体
  // 亚马逊变体选择器通常位于这些容器中
  const variantContainerSel = [
    '#twister',
    '.inline-twister',
    '.inline-twister-swatch',
    '.swatch',
    '.swatch-list',
    '#variation_size_name',
    '#variation_color_name',
    '#variation_style_name',
    '#variation_item_package_quantity',
    '[data-defaultasin]',
  ].join(', ');

  const $vc = $(variantContainerSel);

  // 1. 图片式变体（颜色/样式选择的小图，带 alt 文本）
  $vc.find('img').each((_, el) => {
    const alt = cleanText($(el).attr('alt') || '');
    const src = $(el).attr('src') || '';
    if (!alt || !src || !src.includes('/images/I/')) return;
    if (src.includes('SY50') || src.includes('US40')) return;
    const m = src.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
    if (!m) return;
    const bid = m[1];
    if (seen.has(alt)) return;
    seen.add(alt);
    variants.push({
      name: alt,
      image: `https://m.media-amazon.com/images/I/${bid}._SL1500_.jpg`,
    });
  });

  // 2. 文本按钮式变体（规格按钮，如 "5.32 Ounce (Pack of 2)"）
  // 与图片式同时检测、用 seen 去重，支持同时有颜色+规格的商品
  $vc.find('.a-button, .a-button-toggle, .swatch-element, .a-button-text').each((_, el) => {
    const $btn = $(el);
    // 跳过已禁用（不可选）的按钮
    if ($btn.hasClass('a-button-disabled')) return;
    // 跳过仅作为容器的按钮（如外层包裹），需要有实际文本
    const txt = cleanText($btn.clone().find('span.a-icon-text').remove().end().text());
    if (!txt || txt.length > 80) return;
    if (seen.has(txt)) return;
    // 尝试从按钮内找图片（img 标签或 data 属性）
    let img = '';
    const imgEl = $btn.find('img').first();
    let src = imgEl.attr('src') || imgEl.attr('data-old-hires') || '';
    // 尝试从按钮的 data-a-dynamic-image 中解析
    if (!src) {
      const dynamic = $btn.find('[data-a-dynamic-image]').first().attr('data-a-dynamic-image') || $btn.attr('data-a-dynamic-image') || '';
      if (dynamic) {
        try {
          const imgObj = JSON.parse(dynamic);
          const keys = Object.keys(imgObj);
          if (keys.length) src = keys[0];
        } catch (e) { /* ignore */ }
      }
    }
    // 尝试 data-src / data-image
    if (!src) src = $btn.find('[data-src]').first().attr('data-src') || $btn.attr('data-src') || '';
    if (src && src.includes('/images/I/')) {
      const m = src.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
      if (m) img = `https://m.media-amazon.com/images/I/${m[1]}._SL1500_.jpg`;
    }
    seen.add(txt);
    variants.push({ name: txt, image: img });
  });

  // 3. 下拉选择框式变体（兜底，仅在未找到任何按钮式变体时使用）
  if (variants.length === 0) {
    $('select#variation_size_name option, select[name*="size_name"] option, select[name*="variation"] option').each((_, el) => {
      const txt = cleanText($(el).text());
      if (!txt || /请选择|Select|--/i.test(txt)) return;
      if (seen.has(txt)) return;
      seen.add(txt);
      variants.push({ name: txt, image: '' });
    });
  }

  // 4. 如果变体列表位于折叠的 expander 内（"查看更多" aria-expanded=false），
  //    说明页面默认只显示前几项，其余需点击展开。此时只保留前 3 个（与页面默认可见数一致）
  const expanderContent = $('.dimension-expander-content, [id^="inline-twister-expander-content"]')
    .has('.inline-twister-swatch, .swatch, .a-button-toggle')
    .first();
  if (expanderContent.length) {
    const expanderId = expanderContent.attr('id') || '';
    let toggle = null;
    if (expanderId) {
      toggle = $(`[data-a-expander-toggle][aria-controls="${expanderId}"]`).first();
    }
    if (!toggle || !toggle.length) {
      const row = expanderContent.closest('.inline-twister-row, .a-section, .a-row').first();
      toggle = row.find('[data-a-expander-toggle]').first();
    }
    if (!toggle || !toggle.length) {
      toggle = $('[data-a-expander-toggle][aria-expanded="false"]').first();
    }
    if (toggle && toggle.length && String(toggle.attr('aria-expanded')) === 'false') {
      variants.length = Math.min(variants.length, 3);
    }
  }

  return variants;
}

/**
 * 把英文文本翻译成中文（用于亚马逊未提供中文翻译的商品）
 * 主用 MyMemory 免费接口，Google 兜底；失败则原样返回
 */
const translateCache = new Map(); // 原文 -> 中文，避免重复调用和消耗额度

async function translateChunk(chunk) {
  // 1) MyMemory 直连
  try {
    const r = await axios.get('https://api.mymemory.translated.net/get', {
      params: { q: chunk, langpair: 'en|zh-CN' },
      timeout: 4000,
    });
    const t = r.data && r.data.responseData && r.data.responseData.translatedText;
    if (t && !/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) return t;
  } catch (e) { /* ignore */ }
  // 2) MyMemory 每日额度用尽时，经 ScraperAPI 换出口 IP 再试
  const key = (process.env.SCRAPERAPI_KEY || '').trim();
  if (key) {
    try {
      const target = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(chunk) + '&langpair=en|zh-CN';
      const r = await axios.get('https://api.scraperapi.com', {
        params: { api_key: key, url: target },
        timeout: 7000, validateStatus: () => true,
        transformResponse: (x) => x,
      });
      const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      const t = data && data.responseData && data.responseData.translatedText;
      if (t && !/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) return t;
    } catch (e) { /* ignore */ }
  }
  return null;
}

async function translateToZh(text) {
  if (!text) return text;
  const s = String(text);
  if (/[\u4e00-\u9fa5]/.test(s)) return text;
  if (translateCache.has(s)) return translateCache.get(s);

  // MyMemory（国内可访问），按句子/空格切块
  const parts = [];
  let rest = s;
  while (rest.length > 450) {
    let cut = rest.lastIndexOf('. ', 450);
    if (cut < 200) cut = rest.lastIndexOf(' ', 450);
    if (cut < 1) cut = 450;
    parts.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1);
  }
  if (rest) parts.push(rest);

  const remember = (zh) => {
    if (translateCache.size > 1000) translateCache.clear();
    translateCache.set(s, zh);
    return zh;
  };

  try {
    const out = [];
    for (const p of parts) {
      const t = await translateChunk(p);
      if (!t) throw new Error('chunk failed');
      out.push(t);
    }
    const joined = out.join('').trim();
    if (/[\u4e00-\u9fa5]/.test(joined)) return remember(joined);
  } catch (e) { /* fall through to google */ }

  try {
    const r = await axios.get('https://translate.googleapis.com/translate_a/single', {
      params: { client: 'gtx', sl: 'auto', tl: 'zh-CN', dt: 't', q: s.slice(0, 4500) },
      timeout: 4000,
    });
    if (Array.isArray(r.data) && Array.isArray(r.data[0])) {
      const o = r.data[0].map(x => (x && x[0]) || '').join('');
      if (/[\u4e00-\u9fa5]/.test(o)) return remember(o);
    }
  } catch (e) { /* ignore */ }
  return text;
}

/**
 * 解析价格详情：总价（含配送费+进口费）、单价、配送费、进口费
 * 优先取"总计"对应的价格
 */
/**
 * 修复 Amazon 把小数拆到 a-price-fraction 导致 .a-offscreen 拼成 CNY18654 的情况
 */
function normalizeSplitPrice(v) {
  if (!v) return v;
  const s = cleanText(String(v));
  const m = s.match(/^(US\$|CN¥|CNY|USD|\$|¥)\s*([\d,]+?)(\d{2})$/);
  if (!m) return s;
  if (/[.,]/.test(m[2])) return s; // 已有千分位/小数点，保持原样
  const sym = (m[1] === '¥' || m[1] === 'CN¥') ? 'CNY' : m[1];
  return sym + ' ' + m[2] + '.' + m[3];
}

function parsePriceDetail($) {
  let total = null, unit = null, shipping = null, importFee = null;
  // 只在商品主区域取价，避免推荐位（带 pf_rd_ 链接）的价格混进来
  const root = $('#ppd').length ? $('#ppd') : $;

  // 从任意文本中提取金额（兼容 "$58.99"、"US$4995"、以及带后缀的 "… with 15 percent savings"）
  const money = (text) => {
    const s = cleanText(text);
    const m = s.match(/(?:US\$|CN¥|CNY|USD|\$|¥)\s*[\d,]+(?:\.\d{1,2})?/);
    if (!m) return null;
    let str = m[0].replace(/\s+/g, ' ').trim();
    const sp = str.match(/^(US\$|CN¥|CNY|USD|\$|¥)\s*([\d,]+)$/);
    if (sp) {
      const digits = sp[2].replace(/,/g, '');
      if (digits.length > 2 && !/^0/.test(digits)) str = sp[1] + ' ' + digits.slice(0, -2) + '.' + digits.slice(-2);
    }
    return str;
  };

  // 优先使用划线原价（List Price）：有折扣时显示折扣前价格
  let listPrice = null;
  const listSels = [
    '.basisPrice .a-offscreen',
    '#listPrice',
    '.a-text-price[data-a-strike="true"] .a-offscreen',
  ];
  for (const sel of listSels) {
    const v = money(root.find(sel).first().text());
    if (v) { listPrice = v; break; }
  }

  // 当前价格
  const priceCands = [
    root.find('.apex-pricetopay-value .a-offscreen').first().text(),
    root.find('#corePrice_feature_div .a-offscreen').first().text(),
    root.find('#corePriceDisplay_desktop_feature_div .a-price .a-offscreen').first().text(),
    root.find('#apex-pricetopay-accessibility-label').first().text(),
    root.find('.priceToPay .a-offscreen').first().text(),
  ];
  for (const c of priceCands) {
    const v = money(c);
    if (v) { total = v; break; }
  }

  // 方法2: 通过"總計/总计/Total"等标签所在行找价格
  root.find('.a-color-secondary').each((_, el) => {
    const label = cleanText($(el).text());
    let key = null;
    if (/總計|总计|^Total$/i.test(label)) key = 'total';
    else if (/^價格$|^价格$|^Price$/i.test(label)) key = 'unit';
    else if (/配送|^Shipping/i.test(label)) key = 'shipping';
    else if (/進口費用|进口费用|進口費|进口费|^Import/i.test(label)) key = 'importFee';

    if (key) {
      const $row = $(el).closest('.a-row, tr');
      if (!$row.length) return;
      const val = money($row.find('.a-offscreen').first().text()) || money($row.text());
      if (!val) return;
      if (key === 'total' && !total) total = val;
      else if (key === 'unit' && !unit) unit = val;
      else if (key === 'shipping' && !shipping) shipping = val;
      else if (key === 'importFee' && !importFee) importFee = val;
    }
  });

  // 兜底：扫描价格标签，跳过单价（$0.98 / count）等干扰项
  if (!unit && !total) {
    root.find('.a-price .a-offscreen').each((_, el) => {
      if (unit) return;
      const $p = $(el).closest('.a-price');
      if ($p.hasClass('apex-priceperunit-value') || $p.closest('.contains-ppu, .pricePerUnit, .apex-priceperunit-value').length) return;
      const v = money($(el).text());
      if (v) unit = v;
    });
  }
  if (!total) total = unit;
  if (!unit) unit = total;
  // 有划线原价时优先展示原价（折扣前）
  if (listPrice) {
    total = listPrice;
    unit = listPrice;
  }

  return {
    total: normalizeSplitPrice(total),
    unit: normalizeSplitPrice(unit),
    shipping: normalizeSplitPrice(shipping),
    importFee: normalizeSplitPrice(importFee),
  };
}

/**
 * 把视频 m3u8 用 ffmpeg 异步转成 mp4，存到 TMP 目录
 * 转为 mp4 后返回本地路径（失败则返回 null）
 */
function convertVideoToMp4(m3u8Url, maxMs) {
  return new Promise((resolve) => {
    if (!m3u8Url) return resolve(null);
    const outName = `amz_vid_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`;
    const outPath = path.join(TMP_DIR, outName);
    const ffmpegPath = require('ffmpeg-static');
    const args = [
      '-y', '-protocol_whitelist', 'file,http,https,tcp,tls,crypto,httpproxy',
      '-i', m3u8Url,
      '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
      outPath,
    ];
    const proc = spawn(ffmpegPath, args, { stdio: 'ignore' });
    const limit = Number(maxMs) > 0 ? Number(maxMs) : 120000;
    const timer = setTimeout(() => {
      try { proc.kill(); } catch(e){}
      setTimeout(() => { try { fs.unlinkSync(outPath); } catch(e){} }, 500);
      resolve(null);
    }, limit);
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) {
        resolve(outPath);
      } else {
        try { fs.unlinkSync(outPath); } catch(e){}
        resolve(null);
      }
    });
  });
}

/**
 * 本地 ts -> mp4（ffmpeg 只做封装转换，不再依赖网络，稳定且快）
 */
function runFfmpegLocal(inputPath, outPath, maxMs) {
  return new Promise((resolve) => {
    const ffmpegPath = require('ffmpeg-static');
    const proc = spawn(ffmpegPath, ['-y', '-i', inputPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', outPath], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (e) {}
      resolve(false);
    }, Math.max(5000, Number(maxMs) || 20000));
    proc.on('error', () => { clearTimeout(timer); resolve(false); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024);
    });
  });
}

/**
 * 自己下载 HLS 分片再本地转封装：避开 ffmpeg 直连 CDN 容易超时的问题
 */
let lastVideoDebug = null;
const specsProxyCache = new Map();
async function downloadHlsToMp4(m3u8Url, maxMs) {
  const t0 = Date.now();
  const remaining = () => maxMs - (Date.now() - t0);
  const dbg = lastVideoDebug = { stage: 'start', ok: false };
  const getText = async (url) => {
    try {
      const r = await axios.get(url, {
        headers: buildHeaders(), responseType: 'text', timeout: 8000,
        validateStatus: () => true, transformResponse: (x) => x,
      });
      dbg.m3u8Status = r.status;
      dbg.m3u8Len = typeof r.data === 'string' ? r.data.length : -1;
      return r.status === 200 && typeof r.data === 'string' ? r.data : '';
    } catch (e) {
      dbg.m3u8Err = e.message;
      return '';
    }
  };
  try {
    if (!m3u8Url) return null;
    dbg.stage = 'm3u8';
    let playlistUrl = m3u8Url;
    let text = await getText(m3u8Url);
    if (!text || !text.includes('#EXTM3U')) return null;
    // 主播放列表：下钻到第一条子列表（分辨率最低，体积最小）
    const firstMedia = text.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
    if (/EXT-X-STREAM-INF/i.test(text) && firstMedia) {
      playlistUrl = new URL(firstMedia, m3u8Url).toString();
      text = await getText(playlistUrl);
      if (!text || !text.includes('#EXTM3U')) return null;
    }
    const segs = text.split(/\r?\n/).map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(l => new URL(l, playlistUrl).toString());
    dbg.segs = segs.length;
    if (!segs.length) return null;
    dbg.stage = 'segments';
    const bufs = new Array(segs.length);
    let segErr = '';
    const missingCount = () => {
      let n = 0;
      for (let i = 0; i < bufs.length; i++) if (!bufs[i]) n++;
      return n;
    };
    const fetchSeg = async (i) => {
      for (let attempt = 0; attempt < 3 && !bufs[i]; attempt++) {
        const to = Math.max(1500, Math.min(8000, remaining() - 300));
        try {
          const sr = await axios.get(segs[i], {
            headers: buildHeaders(), responseType: 'arraybuffer', timeout: to,
            validateStatus: () => true, maxContentLength: 30 * 1024 * 1024,
          });
          if (sr.status === 200) bufs[i] = Buffer.from(sr.data);
          else segErr = 'segment ' + sr.status;
        } catch (e) {
          segErr = e.message;
        }
        if (!bufs[i]) await new Promise(rs => setTimeout(rs, 150));
      }
    };
    let cursor = 0;
    const workers = Array.from({ length: 6 }, async () => {
      while (cursor < segs.length && remaining() > 1200) {
        await fetchSeg(cursor++);
      }
    });
    await Promise.all(workers);
    // 还有漏的分片，用剩余时间再补几轮（CDN 的某些 IP 会连接超时）
    while (missingCount() > 0 && remaining() > 1500) {
      const missing = [];
      for (let i = 0; i < segs.length; i++) if (!bufs[i]) missing.push(i);
      await Promise.all(missing.slice(0, 12).map(fetchSeg));
      if (remaining() <= 1500) break;
    }
    dbg.failed = missingCount();
    dbg.segErr = segErr;
    if (missingCount() > 0) return null;
    dbg.stage = 'ffmpeg';
    const stamp = Date.now() + '_' + Math.random().toString(36).slice(2);
    const tsPath = path.join(TMP_DIR, `amz_vid_${stamp}.ts`);
    const outPath = path.join(TMP_DIR, `amz_vid_${stamp}.mp4`);
    fs.writeFileSync(tsPath, Buffer.concat(bufs));
    const ok = await runFfmpegLocal(tsPath, outPath, Math.max(3000, remaining() - 300));
    try { fs.unlinkSync(tsPath); } catch (e) {}
    if (!ok) { try { fs.unlinkSync(outPath); } catch (e) {} dbg.ffmpegOk = false; return null; }
    dbg.ok = true;
    return outPath;
  } catch (e) {
    dbg.err = e.message;
    return null;
  }
}

/**
 * 启动视频转换：优先自己下分片再本地转封装，失败再用 ffmpeg 直连兜底
 */
function startVideoConversion(m3u8Url, budgetMs) {
  const t0 = Date.now();
  return (async () => {
    const p = await downloadHlsToMp4(m3u8Url, Math.max(4000, budgetMs - 3500));
    if (p) return p;
    const left = budgetMs - (Date.now() - t0);
    if (left < 3500) return null;
    return convertVideoToMp4(m3u8Url, left);
  })();
}

/**
 * 给 Promise 加超时，超时返回 null（不阻塞主流程）
 */
function withTimeout(p, ms) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve(null); } }, ms);
    Promise.resolve(p).then(
      (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } },
      () => { if (!done) { done = true; clearTimeout(t); resolve(null); } }
    );
  });
}

/**
 * 解析亚马逊 twister 变体数据（sortedDimValuesForAllDims）
 * 每个尺寸值都带 defaultAsin，可用该 ASIN 商品页主图作为该尺寸的真实图片
 */
function parseTwisterDims(html) {
  const re = /data-a-state="\{&quot;key&quot;:&quot;desktop-twister-sort-filter-data&quot;\}"[^>]*>([\s\S]*?)<\/script>/;
  const m = html.match(re);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1].trim());
    const all = obj && obj.sortedDimValuesForAllDims;
    if (all && typeof all === 'object') return all;
  } catch (e) { /* ignore */ }
  return null;
}

/**
 * 通过 ScraperAPI 抓整页 HTML（用于补齐亚马逊懒加载的 Measurements 区块）
 */
async function fetchScraperApiPage(url) {
  const key = (process.env.SCRAPERAPI_KEY || '').trim();
  if (!key) return '';
  try {
    const r = await axios.get('https://api.scraperapi.com', {
      params: { api_key: key, url, country_code: 'us' },
      timeout: 8000, validateStatus: () => true, maxContentLength: 12 * 1024 * 1024,
    });
    return r.status === 200 && typeof r.data === 'string' ? r.data : '';
  } catch (e) {
    return '';
  }
}

/**
 * 用美国站配送抓取 twister 变体数据
 * 中国配送页会把「无法发往中国」的变体标记为 UNAVAILABLE 甚至不返回，
 * 美国站数据才包含全部在售型号。
 */
async function fetchUsTwisterDims(asin) {
  if (!asin) return null;
  try {
    const headers = buildHeaders();
    headers['Referer'] = 'https://www.amazon.com/';
    const ck = await getAmazonSession();
    headers['Cookie'] = ck || '';
    const r = await axios.get('https://www.amazon.com/dp/' + asin + '?language=en_US&currency=USD&shipToCountry=US', {
      headers, timeout: 6000, maxRedirects: 5, decompress: true, validateStatus: () => true,
    });
    const data = typeof r.data === 'string' ? r.data : '';
    if (!data || data.includes('validateCaptcha')) return null;
    return parseTwisterDims(data);
  } catch (e) {
    return null;
  }
}

/**
 * 从多个变体维度中挑出需要展示的维度（尺寸类 + 风味类 + 颜色类）
 * 顺序：尺寸 → 风味 → 颜色
 */
function pickVariantDimKeys(dims) {
  const keys = Object.keys(dims).filter(k => Array.isArray(dims[k]) && dims[k].length);
  const SIZE = /size|capacity|weight|volume|count|quantity|number/i;
  const FLAVOR = /flavor|flavour|scent|taste|口味|风味/i;
  const COLOR = /color|colour|颜色|色/i;
  // style 也是真实型号维度（如礼品篮的 7 个 styles），不能排除
  const BAD = /pattern|configuration/;
  const out = [];
  const push = (k) => { if (k && !out.includes(k)) out.push(k); };
  push(keys.find(k => SIZE.test(k) && !BAD.test(k)));
  push(keys.find(k => FLAVOR.test(k) && !BAD.test(k)));
  push(keys.find(k => COLOR.test(k) && !BAD.test(k)));
  if (!out.length) push(keys.find(k => !BAD.test(k)) || keys[0]);
  return out;
}

/**
 * 从页面变体选择器里的 swatch 图提取「型号名 -> 图片」
 * 不受「是否可发往中国」影响，一次拿到全部型号的官方图片
 */
function parseSwatchImageMap($) {
  const map = {};
  const order = [];
  const sel = [
    '#twister img',
    '.inline-twister img',
    '.inline-twister-swatch img',
    '#variation_size_name img',
    '#variation_style_name img',
    '#variation_color_name img',
    '[data-defaultasin] img',
  ].join(', ');
  $(sel).each((_, el) => {
    const alt = cleanText($(el).attr('alt') || '');
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    if (!alt || !src || !src.includes('/images/I/')) return;
    // 这类是纯色小方块，放大也没意义
    if (src.includes('SY50') || src.includes('US40')) return;
    const m = src.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
    if (!m) return;
    const img = `https://m.media-amazon.com/images/I/${m[1]}._SL1500_.jpg`;
    if (!map[alt]) {
      map[alt] = img;
      order.push(alt);
    }
  });
  return { map, order };
}

// 变体 ASIN -> 主图 URL 缓存（避免重复请求同一变体页）
const variantImgCache = new Map();

async function fetchVariantMainImage(asin) {
  if (variantImgCache.has(asin)) return variantImgCache.get(asin);
  const tryOnce = async (cookiePrefix, urlSuffix) => {
    try {
      const headers = buildHeaders();
      headers['Referer'] = 'https://www.amazon.com/';
      const ck = await getAmazonSession();
      headers['Cookie'] = ck ? cookiePrefix + '; ' + ck : cookiePrefix;
      const r = await axios.get('https://www.amazon.com/dp/' + asin + urlSuffix, {
        headers, timeout: 6000, maxRedirects: 5, decompress: true, validateStatus: () => true,
      });
      const data = typeof r.data === 'string' ? r.data : '';
      if (!data || data.includes('validateCaptcha')) return null;
      const pats = [
        /"hiRes":"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/,
        /"large":"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/,
        /data-old-hires="(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/,
        /id="landingImage"[^>]*\bsrc="(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/,
        /"og:image"\s+content="(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/,
      ];
      for (const p of pats) {
        const m = data.match(p);
        if (m) return m[1];
      }
    } catch (e) { /* ignore */ }
    return null;
  };
  let result = await tryOnce('lc-main=zh_CN; i18n-prefs=CNY', '');
  // 中国配送页可能不给「无法发往中国」型号的图，改用美国站重试
  if (!result) result = await tryOnce('lc-main=en_US; i18n-prefs=USD', '?language=en_US&currency=USD&shipToCountry=US');
  if (variantImgCache.size > 300) variantImgCache.clear();
  variantImgCache.set(asin, result);
  return result;
}

/**
 * 并行获取多个变体 ASIN 的主图（最多 4 并发，整体 8s 上限）
 */
async function fetchVariantMainImages(asins, capMs) {
  const uniq = [...new Set(asins.filter(Boolean))];
  const out = {};
  let cursor = 0;
  async function worker() {
    while (cursor < uniq.length) {
      const idx = cursor++;
      const asin = uniq[idx];
      out[asin] = await fetchVariantMainImage(asin);
    }
  }
  const cap = Math.max(1500, Number(capMs) || 7000);
  const job = Promise.all(Array.from({ length: Math.min(6, uniq.length) }, worker));
  await Promise.race([job, new Promise(r => setTimeout(r, cap))]);
  return out;
}

/**
 * 主采集流程
 */
async function scrape(productUrl) {
  const DEADLINE = Date.now() + 20500; // 平台网关 30s，留足余量避免超时
  const html = await fetchAmazon(productUrl);
  const $ = cheerio.load(html);
  // 英文页用于找 A+ 品牌介绍视频，和后续解析/变体图抓取并行，不额外拖慢
  const enHtmlPromise = fetchAmazonEnglish(productUrl);
  const currentAsin = ((productUrl.match(/\/dp\/([A-Z0-9]{10})/i) || [])[1] || '').toUpperCase();

  const titleEl = $('#productTitle');
  let title = cleanText(t2s(titleEl.text().trim()));

  let priceDetail = parsePriceDetail($);
  const priceDbg = {
    ppd: $('#ppd').length,
    basis: ($('#ppd .basisPrice .a-offscreen, .basisPrice .a-offscreen').first().text() || '').trim().slice(0, 30),
    core: ($('#corePrice_feature_div .a-offscreen').first().text() || '').trim().slice(0, 30),
    disp: ($('#corePriceDisplay_desktop_feature_div .a-price .a-offscreen').first().text() || '').trim().slice(0, 30),
  };

  const brand = parseBrand($);
  const dimensions = parseDimensions($);

  // 「关于此商品」不再使用 Amazon 的营销卖点，改为 Measurements / 测量值信息（重量统一换算成 kg）
  let bullets = parseSizeWeightSpecs($);
  const specDbg = { local: bullets.length, proxy: -1 };
  const needDims = () => !bullets.length || !bullets.some(s => /尺寸/.test(s));
  // 美国站页面只抓一次：既用于补 Measurements，也用于取美元原价
  const usPageUrl = currentAsin
    ? 'https://www.amazon.com/dp/' + currentAsin + '?language=en_US&currency=USD&shipToCountry=US'
    : '';
  const specsPagePromise = (needDims() && usPageUrl) ? fetchScraperApiPage(usPageUrl) : null;
  specDbg.start = !!specsPagePromise;
  // 价格统一展示美国站美元原价（有折扣时取划线 List Price）：复用同一份页面，不阻塞后续流程
  let usdPricePromise = null;
  if (usPageUrl && (!priceDetail.total || /CNY|¥/.test(priceDetail.total || ''))) {
    usdPricePromise = specsPagePromise || fetchScraperApiPage(usPageUrl);
  }

  // 英文页：尽早开始翻译（与变体图、视频并行），避免最后时间不够
  const translatePromise = (title && !/[\u4e00-\u9fa5]/.test(title))
    ? (async () => {
        const zhTitle = await translateToZh(title);
        const zhBullets = await Promise.all(bullets.map(b => translateToZh(b)));
        return { zhTitle, zhBullets };
      })()
    : null;

  // 视频优先级：详情页品牌介绍视频（A+）> 主图视频
  let video = parseBrandVideo(html);
  let mainVideo = parseMainVideo(html);
  // 主图视频先开始转码，与英文页抓取、变体图抓取并行，最大化转码时间
  let videoPromise = null;
  let convertMs = 0;
  if (!video && mainVideo && mainVideo.stream720) {
    convertMs = Math.max(2000, Math.min(19000, DEADLINE - Date.now() - 2500));
    if (convertMs >= 3000) videoPromise = startVideoConversion(mainVideo.convert480 || mainVideo.stream720, convertMs);
  }

  // 从 colorImages 中获取变体名称 -> 高清图片数组 的映射（名称为英文原文）
  const colorImages = parseColorImages(html);

  // 主图画廊 = colorImages.initial 里每个 variant 的 hiRes（按数组顺序）
  // Efferdent: MAIN + PT02 + PT03 + PT04 + PT05 + PT06 + PT08 = 7 张
  // B00513SMME: MAIN + PT01 + ... = 8 张
  // 注意：不再排除 PTxx！Amazon 前端画廊就是按 variant 顺序展示
  const galleryImgs = [];
  const seenImgIds = new Set();
  const addImg = (url) => {
    if (!url) return;
    const m = url.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
    const id = m ? m[1] : url;
    if (seenImgIds.has(id)) return;
    seenImgIds.add(id);
    galleryImgs.push(url);
  };
  // 1) colorImages.initial 里每个 variant 的 hiRes 是最权威来源
  const initial = colorImages.initial || [];
  for (const it of initial) {
    if (!it) continue;
    const hr = it.hiRes || it.large;
    if (hr) addImg(hr);
  }
  // 2) 如果有 colorImages 的二级 key（老形态，key 就是变体名），它们的 hiRes 也加进来
  //    避免某些商品画廊既在 initial 也在二级 key 里
  for (const [k, arr] of Object.entries(colorImages)) {
    if (k === 'initial' || k === 'videos') continue;
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (!it) continue;
      const hr = it.hiRes || it.large;
      if (hr) addImg(hr);
    }
  }
  // 兜底：CAPTCHA 导致 initial 为空时，用 parseAllHiResImages
  if (galleryImgs.length === 0) {
    for (const u of parseAllHiResImages(html)) addImg(u);
  }

  const images = galleryImgs;
  const fallbackImg = (images && images[0]) ? images[0] : '';

  // 其他尺寸（SKU）
  let variants = [];

  // 1) 优先：亚马逊 twister 数据（sortedDimValuesForAllDims）——取「尺寸类 + 风味类」维度，
  //    每个值都带 defaultAsin，其真实图片 = 对应 ASIN 商品页主图
  let twisterDims = parseTwisterDims(html);
  let dimKeys = twisterDims ? pickVariantDimKeys(twisterDims) : [];
  // 中国配送页会隐藏/置灰「无法发往中国」的型号；改用美国站数据补齐全部在售型号
  const cnIncomplete = twisterDims && (
    dimKeys.length === 0 ||
    Object.values(twisterDims).some(arr => Array.isArray(arr) && arr.some(v => v && v.dimensionValueState === 'UNAVAILABLE'))
  );
  let usingUsDims = false;
  if (cnIncomplete) {
    const capUs = Math.max(2000, Math.min(6000, DEADLINE - Date.now() - 12000));
    const countVals = (d) => Object.values(d || {}).reduce((n, arr) => n + (Array.isArray(arr) ? arr.length : 0), 0);
    let usDims = null;
    // 英文页（美国站配送）已在并行抓取，优先复用它，避免多一次请求
    const enHtml = await withTimeout(enHtmlPromise, capUs);
    if (enHtml) usDims = parseTwisterDims(enHtml);
    if (!usDims || countVals(usDims) <= countVals(twisterDims)) {
      const extra = await withTimeout(fetchUsTwisterDims(currentAsin), Math.max(1500, Math.min(4000, DEADLINE - Date.now() - 10000)));
      if (extra && countVals(extra) > countVals(usDims || twisterDims)) usDims = extra;
    }
    // 美国站数据同等或更全时优先（状态代表美国站真实库存，不受中国配送限制）
    if (usDims && countVals(usDims) >= countVals(twisterDims)) {
      twisterDims = usDims;
      dimKeys = pickVariantDimKeys(usDims);
      usingUsDims = true;
    }
  }
  if (dimKeys.length) {
    const seenNames = new Set();
    const list = [];
    const variantAsins = [];
    for (const k of dimKeys) {
      // 口味维度：即使当前规格下显示 UNAVAILABLE，其它规格仍可购买，需要保留
      const flavorDim = /flavor|flavour|scent|taste|口味|风味/i.test(k);
      for (const v of (twisterDims[k] || [])) {
        if (!v || !v.dimensionValueDisplayText) continue;
        // 美国站数据：UNAVAILABLE 才是真正无货；中国站 UNAVAILABLE 可能只是「不发往中国」，需要保留
        if (v.dimensionValueState === 'UNAVAILABLE' && !flavorDim && usingUsDims) continue;
        const name = cleanText(v.dimensionValueDisplayText);
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        list.push({ name, asin: (v.defaultAsin || '').toUpperCase() });
      }
    }
    if (list.length) {
      const needFetch = list.map(v => v.asin).filter(a => a && a !== currentAsin);
      // 预留 6s 给后续处理，避免超过平台 30s 网关
      const capForVariants = Math.max(1500, Math.min(7000, DEADLINE - Date.now() - 6000));
      const imgMap = needFetch.length ? await fetchVariantMainImages(needFetch, capForVariants) : {};
      // 本页 swatch 图最准确（含中国不可售型号），优先使用
      const { map: swatchMap, order: swatchOrder } = parseSwatchImageMap($);
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        let img = swatchMap[v.name];
        // 中英文名对不上时，按变体顺序对齐
        if (!img && swatchOrder.length === list.length) img = swatchMap[swatchOrder[i]];
        if (!img) img = v.asin === currentAsin ? fallbackImg : (imgMap[v.asin] || fallbackImg);
        variants.push({ name: v.name, image: img });
        variantAsins.push(v.asin);
      }
      // 型号始终保留原英文：中文页把型号翻译成中文时，用英文页同 ASIN 的原名替换
      if (variants.some(v => /[\u4e00-\u9fa5]/.test(v.name))) {
        let enDims = null;
        try {
          const capEn = Math.max(900, Math.min(2600, DEADLINE - Date.now() - 6000));
          const enHtml2 = await withTimeout(enHtmlPromise, capEn);
          if (enHtml2) enDims = parseTwisterDims(enHtml2);
          if (!enDims && currentAsin) {
            enDims = await withTimeout(fetchUsTwisterDims(currentAsin), Math.max(1200, Math.min(3000, DEADLINE - Date.now() - 5000)));
          }
        } catch (e) { /* ignore */ }
        if (enDims) {
          const enByAsin = new Map();
          Object.values(enDims).forEach(arr => (arr || []).forEach(v => {
            if (v && v.defaultAsin && v.dimensionValueDisplayText) {
              enByAsin.set(String(v.defaultAsin).toUpperCase(), cleanText(v.dimensionValueDisplayText));
            }
          }));
          variants.forEach((v, i) => {
            const en = enByAsin.get(variantAsins[i] || '');
            if (en && !/[\u4e00-\u9fa5]/.test(en)) v.name = en;
          });
        }
      }
    }
  }

  const ciKeys = Object.keys(colorImages).filter(k => k !== 'initial' && k !== 'videos');
  if (variants.length === 0) {
  if (ciKeys.length > 0) {
    // 老形态：colorImages 有二级 key（key 即变体名）
    for (const k of ciKeys) {
      const arr = colorImages[k];
      variants.push({ name: k, image: arr && arr[0] && (arr[0].hiRes || arr[0].large) || fallbackImg });
    }
  } else {
    // 新形态：colorImages 只有 initial（variants 藏在 initial 的 variant 字段里，如 PT02 / PT03 ...）
    // initial 数组里 MAIN 之后的 PTxx 条目 与 swatch DOM 的 idx 按顺序对齐
    const initial = colorImages.initial || [];
    const pt2img = {}; // PTxx -> hiRes URL
    const variantOrder = []; // MAIN 之后的 PTxx 按出现顺序
    for (const it of initial) {
      const v = it && it.variant;
      if (v && v !== 'MAIN') {
        if (it.hiRes) pt2img[v] = it.hiRes;
        variantOrder.push(v);
      }
    }
    // 扫描 swatchAvailable 变体名，按 idx 顺序对应 variantOrder 的 PTxx
    // 为什么能对齐：Amazon 前端生成 initial 数组时 MAIN 在前，然后 PT02/PT03/... 跟 swatch DOM 的 idx 顺序一致
    const rawHTML = $.html();
    // 也建个 thumbnailIndex -> PT 映射（从 data-thumb-action JSON，更精准的兜底）
    const idx2PT = {};
    const re = /data-thumb-action="(\{[^"]+\})"/g;
    let rm;
    while ((rm = re.exec(rawHTML)) !== null) {
      try {
        const obj = JSON.parse(rm[1].replace(/&quot;/g, '"'));
        if (obj.variant && typeof obj.thumbnailIndex === 'number') idx2PT[obj.thumbnailIndex] = obj.variant;
      } catch (e) {}
    }
    // 扫描 swatch DOM 拿可读变体名 + 所属分组标签
    // 多分组商品（尺寸+口味）时只保留"尺寸/count/盎司"这类分组，跳过 flavor/color 等
    const SIZE_KEYWORDS = /尺寸|规格|重量|容量|数量|净含量|count|pack|size|weight|volume|quantity|盎司|fl.?oz|\boz\b|ml\b|litre|liter|kg|g\b|lb\b|片|粒|瓶|罐|盒|包/;
    const EXCLUDE_KEYWORDS = /口味|味道|风味|香味|香气|类型|款式|颜色|色|flavor|taste|scent|color|style|type/;
    // 粗略的"这不是分组名而是变体名"判定（避免把 "4盎司" 这种变体名误当分组名）
    const swatchNameRegex = /[0-9]|count|pack|pack of|盎司|fl.?oz|\boz\b|口味|flavor|颜色|color/;

    function detectGroupLabel($li) {
      // 往上找：label 标签 / 带分组文字的 .a-button-text / .twister-popper-trigger
      let p = $li.parent();
      let depth = 0;
      while (p.length && depth < 8) {
        // 1) 父容器的直接 label 子元素
        const directLbl = p.find('> label').first();
        if (directLbl.length) {
          const t = cleanText(directLbl.text()).replace(/[:：]/g,'').trim();
          if (t && t.length < 60) return t;
        }
        // 2) 父容器的 .a-button-text 子元素（常是分组名）
        const btnLbl = p.find('> .a-button-text').first();
        if (btnLbl.length && btnLbl.text().trim().length < 80) {
          const t = cleanText(btnLbl.text()).replace(/[:：]/g,'').trim();
          if (t && t.length < 60 && !swatchNameRegex.test(t)) return t;
        }
        // 3) 前一个兄弟节点里是否有 label / 分组文字
        const prevSib = p.prev();
        if (prevSib.length) {
          const lbl = prevSib.find('label, .a-button-text').first();
          if (lbl.length) {
            const t = cleanText(lbl.text()).replace(/[:：]/g,'').trim();
            if (t && t.length < 60 && !swatchNameRegex.test(t)) return t;
          }
        }
        p = p.parent();
        depth++;
      }
      return '';
    }

    const swatchListRaw = [];
    $('li[data-csa-c-content-id*="swatch"]').each((_, el) => {
      const $li = $(el);
      const cid = ($li.attr('data-csa-c-content-id') || '').toLowerCase();
      const isAvailable = cid.includes('swatchavailable') && !cid.includes('currentlyunavailable');
      if (!isAvailable) return;
      const txt = cleanText($li.find('.swatch-title-text-display, .a-button-text').first().text());
      if (!txt) return;
      const idxStr = $li.attr('data-idxintoggleswatchlist');
      const idx = idxStr != null ? parseInt(idxStr, 10) : null;
      const groupLabel = detectGroupLabel($li);
      swatchListRaw.push({ name: txt, idx, groupLabel });
    });

    // 分组决策：多分组时优先保留"类尺寸"分组，单分组或无标签时全保留
    const groupLabels = [...new Set(swatchListRaw.map(s => s.groupLabel).filter(Boolean))];
    let filtered = swatchListRaw;
    if (groupLabels.length >= 2) {
      // 找出所有"类尺寸"分组
      const sizeGroups = groupLabels.filter(g => SIZE_KEYWORDS.test(g) && !EXCLUDE_KEYWORDS.test(g));
      if (sizeGroups.length > 0) {
        filtered = swatchListRaw.filter(s => !s.groupLabel || sizeGroups.includes(s.groupLabel));
      }
    }
    // 二次兜底：按变体名关键词再筛一次（名称含 EXCLUDE 关键词的单独踢掉）
    filtered = filtered.filter(s => !EXCLUDE_KEYWORDS.test(s.name) || SIZE_KEYWORDS.test(s.name));

    const swatchList = filtered;
    // 匹配 hiRes：优先 idx2PT[swatch.idx+1]（thumbnailIndex 比 swatch idx 多 1 因为 MAIN 占位 thumb idx=0）
    // 其次 initial 数组里 MAIN 之后的 PT 位置 = swatch idx
    for (const s of swatchList) {
      let hiRes = null;
      if (s.idx != null) {
        // 1) thumbnailIndex = swatch idx + 1 (MAIN 占位 thumb idx=0)
        const tIdx = s.idx + 1;
        if (idx2PT[tIdx] && pt2img[idx2PT[tIdx]]) {
          hiRes = pt2img[idx2PT[tIdx]];
        }
        // 2) 兜底：直接 variantOrder[swatch.idx]
        if (!hiRes && variantOrder[s.idx] && pt2img[variantOrder[s.idx]]) {
          hiRes = pt2img[variantOrder[s.idx]];
        }
      }
      variants.push({ name: s.name, image: hiRes || fallbackImg });
    }
    // 最后兜底：swatch DOM 也没找到时用 parseVariants
    if (variants.length === 0) {
      variants = parseVariants($);
      variants.forEach(v => { if (!v.image) v.image = fallbackImg; });
    }
  }
  }

  // 变体抓取期间英文页已并行完成，这里再决定（品牌视频优先）
  if (!video) {
    const enHtml = await withTimeout(enHtmlPromise, Math.max(800, Math.min(3000, DEADLINE - Date.now() - 5000)));
    if (enHtml) {
      const brandFromEn = parseBrandVideo(enHtml);
      if (brandFromEn) video = brandFromEn;
      else if (!mainVideo) mainVideo = parseMainVideo(enHtml);
    }
  }
  if (!video) video = mainVideo;
  if (video && video.stream720 && !videoPromise) {
    convertMs = Math.max(2000, Math.min(19000, DEADLINE - Date.now() - 2000));
    if (convertMs >= 3000) videoPromise = startVideoConversion(video.convert480 || video.stream720, convertMs);
  }

  // 视频已提前开始转码；转不了就不要视频
  let videoResult = video;
  if (video && video.stream720) {
    if (!videoPromise) {
      videoResult = null;
    } else {
      try {
        const mp4Path = await videoPromise; // convertVideoToMp4 内部有超时，必定在截止前返回
        if (mp4Path) {
          videoResult = { ...video, mp4Ready: true, mp4Path: path.basename(mp4Path) };
        } else {
          videoResult = null;
        }
      } catch (e) {
        videoResult = null;
      }
    }
  }

  // 英文页翻译：标题与五点描述（已提前并行开始）
  let translated = false;
  if (translatePromise) {
    try {
      const res = await withTimeout(translatePromise, Math.max(800, Math.min(5000, DEADLINE - Date.now() - 600)));
      if (res && res.zhTitle && /[\u4e00-\u9fa5]/.test(res.zhTitle)) {
        title = res.zhTitle;
        if (Array.isArray(res.zhBullets) && res.zhBullets.length) bullets = res.zhBullets;
        translated = true;
      }
    } catch (e) { /* ignore */ }
  }

  // 中文页的「Measurements / 测量值」常是懒加载（缺尺寸），用英文页 / 第三方代理补齐
  const mergeSpecs = (extra) => {
    if (!Array.isArray(extra) || !extra.length) return;
    const labelOf = (s) => s.split('：')[0];
    const map = new Map(bullets.map(s => [labelOf(s), s]));
    for (const s of extra) {
      const k = labelOf(s);
      const cur = map.get(k);
      if (!cur) map.set(k, s);
      // 中文页重量没换算成 kg 时，用英文页的替换
      else if (k === '商品重量' && !/\d\s*kg/i.test(cur)) map.set(k, s);
    }
    bullets = Array.from(map.values());
  };
  const needMore = () => !bullets.length || !bullets.some(s => /尺寸/.test(s));
  if (needMore()) {
    try {
      const cached = specsProxyCache.get(currentAsin);
      if (cached) {
        mergeSpecs(cached);
      } else if (specsPagePromise && DEADLINE - Date.now() > 2500) {
        const page = await withTimeout(specsPagePromise, Math.max(800, Math.min(7000, DEADLINE - Date.now() - 1000)));
        if (page) {
          const extra = parseSizeWeightSpecs(cheerio.load(page));
          specDbg.proxy = extra.length;
          if (extra.length) {
            if (specsProxyCache.size > 200) specsProxyCache.clear();
            specsProxyCache.set(currentAsin, extra);
            mergeSpecs(extra);
          }
        } else {
          specDbg.proxy = -3;
        }
      }
    } catch (e) { /* ignore */ }
  }
  if (needMore() && DEADLINE - Date.now() > 1500) {
    try {
      const enHtml = await withTimeout(enHtmlPromise, Math.max(600, Math.min(2200, DEADLINE - Date.now() - 600)));
      if (enHtml) mergeSpecs(parseSizeWeightSpecs(cheerio.load(enHtml)));
    } catch (e) { /* ignore */ }
  }

  // 合并美国站美元原价（页面在前面已并行抓取）
  if (usdPricePromise) {
    try {
      const page = await withTimeout(usdPricePromise, Math.max(600, Math.min(5000, DEADLINE - Date.now() - 800)));
      if (page) {
        const pdUs = parsePriceDetail(cheerio.load(page));
        if (pdUs && pdUs.total && /(?:\$|USD)/.test(pdUs.total) && !/CNY|¥/.test(pdUs.total)) {
          priceDetail = pdUs;
          priceDbg.usd = pdUs.total;
        }
      }
    } catch (e) { /* ignore */ }
  }

  return { title, price: priceDetail.total, priceDetail, bullets, images, video: videoResult, brand, dimensions, variants, url: productUrl, _debug: { galleryInCount: initial.length, galleryFinal: galleryImgs.length, variantCount: variants.length, translated, videoDebug: lastVideoDebug, specs: specDbg, priceDbg } };
}

// ==================== 路由 ====================

// 站点图标（购物袋 + 放大镜，绿色主题）
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#34d399"/><stop offset="1" stop-color="#059669"/></linearGradient></defs>
<rect width="64" height="64" rx="14" fill="url(#g)"/>
<path d="M18 25h28l-2.4 24.2a4 4 0 0 1-4 3.8H24.4a4 4 0 0 1-4-3.8L18 25z" fill="#fff"/>
<path d="M25 25v-4a7 7 0 0 1 14 0v4" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/>
<circle cx="41" cy="41" r="7" fill="#059669" stroke="#fff" stroke-width="3.2"/>
<path d="M46.2 46.2l5 5" stroke="#fff" stroke-width="3.6" stroke-linecap="round"/>
</svg>`;

app.get('/favicon.svg', (req, res) => {
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=604800').send(FAVICON_SVG);
});
app.get('/favicon.ico', (req, res) => {
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=604800').send(FAVICON_SVG);
});

app.get('/', (req, res) => {
  res.type('html').send(INDEX_HTML);
});

// ===== iHerb 抓取（商品页有 Cloudflare 人机验证，需可执行 JS 的抓取通道）=====
// 通过 ScraperAPI 抓取（可绕过 Cloudflare）。先普通模式（快），失败再加 JS 渲染
const IHERB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Cookie': 'iher-pref1=lan=zh-CN&sccode=CN&scurcode=CNY&storeid=0',
};

async function scraperApiGet(target, key, render) {
  const params = { api_key: key, url: target, keep_headers: 'true' };
  if (render) params.render = 'true';
  const r = await axios.get('https://api.scraperapi.com/', {
    params,
    headers: IHERB_HEADERS,
    timeout: render ? 15000 : 14000,
    decompress: true,
    maxRedirects: 5,
  });
  const body = typeof r.data === 'string' ? r.data : '';
  if (/^\s*\{/.test(body) && /"error"|"message"/i.test(body.slice(0, 300)) && !/application\/ld\+json|<html/i.test(body)) {
    throw new Error(body.slice(0, 200));
  }
  return body;
}

function isIherbOk(html) {
  if (!html || html.length < 20000) return false;
  if (/Just a moment\.\.\.|cf-browser-verification|Checking your browser/i.test(html)) return false;
  return /og:title|<h1/i.test(html);
}

// ===== iHerb 免费采集通道：官方目录 GraphQL 接口（0 额度，不经过 Cloudflare）=====
const IHERB_GQL_ENDPOINT = 'https://graphql-catalog.app.iherb.com/graphql?country=CN&currency=CNY&language=zh-CN';
const IHERB_GQL_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': IHERB_HEADERS['User-Agent'],
  'Accept': 'application/json',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Origin': 'https://cn.iherb.com',
  'Referer': 'https://cn.iherb.com/',
};
const IHERB_GQL_QUERY = `query Product($id: Int!) {
  product(id: $id) {
    id
    name
    productName
    partNumber
    packageQuantity
    brand { name url }
    price { list { formatted value } }
    images { urls { primary(size: 1000) list(size: 1000) } }
    content { description ingredients warnings supplementFacts suggestedUse }
    attributes { attribute { label } attributeValue { label } }
  }
}`;

// 从商品链接里取商品 ID（.../pr/<slug>/878）
function parseIherbProductId(productUrl) {
  const segs = String(productUrl).split(/[/?#]/).filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i--) {
    if (/^\d+$/.test(segs[i])) return parseInt(segs[i], 10);
  }
  return null;
}

async function fetchIherbProductGraphql(id) {
  const r = await axios.post(IHERB_GQL_ENDPOINT, { query: IHERB_GQL_QUERY, variables: { id } }, {
    headers: IHERB_GQL_HEADERS,
    timeout: 12000,
    validateStatus: () => true,
  });
  if (r.data && Array.isArray(r.data.errors) && r.data.errors.length) {
    throw new Error('iHerb GraphQL: ' + (r.data.errors[0].message || 'error'));
  }
  const p = r.data && r.data.data && r.data.data.product;
  if (!p || !p.id) throw new Error('iHerb GraphQL 未返回商品数据');
  return p;
}

// iHerb 图片 → S3 原图直链（去掉 Cloudinary 转换参数，避免 AVIF、保持高清）
function toIherbOriginalImage(u) {
  if (!u) return '';
  u = String(u).replace(/^http:\/\//, 'https://');
  // Cloudinary 转换链接：.../image/upload/<transform>/images/<path>
  let m = u.match(/images-iherb\.com\/image\/upload\/.+?\/images\/(.+)$/);
  if (m) return 'https://s3.images-iherb.com/' + m[1];
  // 已经是 s3 直链：中国区会多带一段 /images/，需要去掉
  m = u.match(/^https:\/\/s3\.images-iherb\.com\/images\/(.+)$/);
  if (m) return 'https://s3.images-iherb.com/' + m[1];
  return u;
}

function htmlToList(html) {
  if (!html) return [];
  const out = [];
  const re = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = cleanText(m[1].replace(/<[^>]+>/g, ' '));
    if (t) out.push(t);
  }
  return out;
}

function normalizeIherbPriceText(s) {
  s = cleanText(s || '');
  return s.replace(/^[¥￥]\s*/, 'CNY ');
}

function iherbGraphqlToData(p, productUrl, translated) {
  const brand = cleanText((p.brand && p.brand.name) || '');
  const name = cleanText(p.name || '');
  let title = name;
  if (brand && name && !name.toLowerCase().startsWith(brand.toLowerCase())) title = brand + ', ' + name;
  else if (brand) title = brand;

  const priceRaw = (p.price && p.price.list && p.price.list.formatted) || '';
  const price = normalizeIherbPriceText(priceRaw);

  const imgs = ((p.images && p.images.urls && p.images.urls.list) || [])
    .map(toIherbOriginalImage).filter(Boolean);
  const images = [];
  for (const u of imgs) if (!images.includes(u)) images.push(u);

  const bullets = htmlToList(p.content && p.content.description);

  let dimensions = '';
  const dm = name.match(/(\d+\s*(?:粒|片|颗|袋|支|瓶|毫升|毫克|mcg|mg|oz|Capsules|Tablets|Softgels|Count|ct)[^,，]*)\s*$/i)
          || name.match(/(\d+\s*(?:粒|片|颗|毫升|毫克|mcg|mg))/i);
  if (dm) dimensions = cleanText(dm[1]);
  if (!dimensions && p.packageQuantity) dimensions = cleanText(p.packageQuantity);

  return {
    title: t2s(title),
    price: price || null,
    priceDetail: { total: price || null, unit: null, shipping: null, importFee: null },
    bullets: bullets.slice(0, 10),
    images: images.slice(0, 20),
    video: { ok: false, mp4Ready: false, hlsUrl: null, mp4Url: null },
    brand,
    dimensions,
    variants: [],
    url: productUrl,
    _debug: { source: 'iherb-graphql', productId: p.id, graphqlImages: imgs.length, translated: !!translated },
  };
}

async function fetchIherbHtml(productUrl, key) {
  if (key) {
    let html = '';
    try { html = await scraperApiGet(productUrl, key, false); } catch (e) { /* 继续尝试渲染模式 */ }
    if (isIherbOk(html)) return html;
    html = await scraperApiGet(productUrl, key, true);
    if (!isIherbOk(html)) {
      throw new Error('ScraperAPI 未能通过 iHerb 的人机验证，请检查账户额度或稍后重试');
    }
    return html;
  }
  const headers = buildHeaders();
  headers['Accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
  headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en;q=0.8';
  try {
    const r = await axios.get(productUrl, { headers, timeout: 12000, decompress: true, maxRedirects: 5 });
    const html = typeof r.data === 'string' ? r.data : '';
    if (isIherbOk(html)) return html;
  } catch (e) { /* fallthrough */ }
  throw new Error('iHerb 商品页被 Cloudflare 人机验证拦截（需在服务端配置 SCRAPERAPI_KEY 才能抓取）');
}

async function scrapeIherb(productUrl) {
  // 优先走官方 GraphQL（免费、约 0.4s），失败才退回 ScraperAPI（消耗额度）
  const id = parseIherbProductId(productUrl);
  if (id) {
    try {
      const p = await fetchIherbProductGraphql(id);
      let translated = false;
      if (p.name && !/[\u4e00-\u9fa5]/.test(p.name)) {
        try {
          const zh = await translateToZh(p.name);
          if (zh && zh !== p.name) { p.name = zh; translated = true; }
        } catch (e) { /* 翻译失败则保留原文 */ }
      }
      return iherbGraphqlToData(p, productUrl, translated);
    } catch (e) { /* 走 ScraperAPI 兜底 */ }
  }
  const key = (process.env.SCRAPERAPI_KEY || '').trim();
  const html = await fetchIherbHtml(productUrl, key);
  return parseIherbHtml(html, productUrl);
}

// 解析 iHerb 商品页 HTML（也用于用户手动粘贴源码）
function parseIherbHtml(html, productUrl) {
  const $ = cheerio.load(html);
  const meta = (p) => { const el = $(`meta[property="${p}"]`).first(); return el.length ? (el.attr('content') || '') : ''; };

  const title = cleanText(meta('og:title') || $('h1').first().text() || $('title').text() || '');

  // 主图：og:image，排除横幅/图标；尺寸段 s/m 换成 l（高清）
  const images = [];
  $('meta[property="og:image"]').each((_, el) => {
    let u = $(el).attr('content') || '';
    if (!u || /\/cms\/|\/logo\/|banner|icon/i.test(u)) return;
    u = u.replace(/(\/images\/.+?)\/(s|m)\/([^/]+)$/, '$1/l/$3');
    u = toIherbOriginalImage(u);
    if (!images.includes(u)) images.push(u);
  });

  // 价格（页面 data-discount-price 形如 ¥93.73）
  let price = '';
  const dp = $('[data-discount-price]').first().attr('data-discount-price');
  if (dp) price = cleanText(dp);
  if (!price) {
    const m = html.match(/prc:\s*"([^"]+)"/) || html.match(/"price"\s*:\s*"([\d.,]+)"/);
    if (m) price = cleanText(m[1] || m[2] || '');
  }
  if (/^[¥￥]/.test(price)) price = 'CNY ' + price.replace(/^[¥￥]\s*/, '');
  else if (/^\d/.test(price)) price = 'CNY ' + price;

  // 品牌（页面显示「生产商： NOW Foods」）
  let brand = cleanText($('#brand a').first().text());
  if (!brand) {
    const bm = $('#brand').first().text().replace(/^\s*生产商[：:]\s*/, '');
    brand = cleanText(bm).slice(0, 40);
  }

  // 五点：产品概述的列表项
  const bullets = [];
  $('#product-overview li').each((_, el) => {
    const t = cleanText($(el).text());
    if (t && t.length <= 60 && !bullets.includes(t)) bullets.push(t);
  });

  // 规格（优先取标题尾部的含量，如「120 粒」）
  let dimensions = '';
  const dm = title.match(/(\d+\s*(?:粒|片|胶囊|软胶囊|毫升|毫克|Veg\s*Capsules|Capsules|Tablets|Softgels|fl\s*oz|oz)[^,，]*)\s*$/i)
          || title.match(/(\d+\s*(?:粒|片|胶囊|Veg\s*Capsules|Capsules|Tablets|Softgels|mg|毫克))/i);
  if (dm) dimensions = cleanText(dm[1]);

  return {
    title,
    price: price || null,
    priceDetail: { total: price || null, unit: price || null, shipping: null, importFee: null },
    bullets: [...new Set(bullets)].slice(0, 8),
    images: images.slice(0, 20),
    video: { ok: false, mp4Ready: false, hlsUrl: null, mp4Url: null },
    brand,
    dimensions,
    variants: [],
    url: productUrl,
    _debug: { source: 'iherb', galleryFinal: images.length, variantCount: 0, translated: false },
  };
}

app.post('/api/scrape', async (req, res) => {
  const productUrl = (req.body && req.body.url || '').trim();
  const isAmazon = /amazon\./i.test(productUrl);
  const isIherb = /iherb\.com/i.test(productUrl);
  if (!productUrl || (!isAmazon && !isIherb)) {
    return res.status(400).json({ error: '请输入亚马逊或 iHerb 商品链接' });
  }
  try {
    const data = isIherb ? await scrapeIherb(productUrl) : await scrape(productUrl);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 解析用户手动粘贴的网页源码（用于 Cloudflare 拦截的站点，如 iHerb）
app.post('/api/scrape-html', (req, res) => {
  const body = req.body || {};
  const html = String(body.html || '');
  const url = String(body.url || '').trim();
  if (!html || html.length < 200) {
    return res.status(400).json({ error: '请粘贴完整的网页源码（页面右键查看源代码后全选复制）' });
  }
  try {
    const data = parseIherbHtml(html, url);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ error: '解析失败：' + e.message });
  }
});



// 临时调试接口：检查页面图片数据结构
app.post('/api/debug-images', async (req, res) => {
  const productUrl = (req.body && req.body.url || '').trim();
  if (!productUrl || !productUrl.includes('amazon.')) {
    return res.status(400).json({ error: '无效链接' });
  }
  try {
    const html = await fetchAmazon(productUrl);
    const $ = cheerio.load(html);
    const colorImages = parseColorImages(html);
    const galleryData = parseImageGalleryData(html);
    const allHiRes = parseAllHiResImages(html);
    const altImgs = [];
    $('#altImages img').each((_, el) => {
      const src = $(el).attr('src') || '';
      const m = src.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/);
      altImgs.push(m ? m[1] : src);
    });
    const dim = parseDimensions($);
    let selImgs = [];
    if (dim && colorImages[dim]) selImgs = colorImages[dim];
    const colorKeys = {};
    for (const [k, v] of Object.entries(colorImages)) colorKeys[k] = v.length;
    const allHiResIds = allHiRes.map(u => { const m = u.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/); return m ? m[1] : u; });
    res.json({
      ok: true,
      dimensions: dim,
      colorImagesKeys: colorKeys,
      galleryDataCount: galleryData.length,
      allHiResCount: allHiRes.length,
      allHiResIds,
      altImagesIds: altImgs,
      selectedImgs: selImgs.map(u => { const m = u.match(/\/images\/I\/([A-Za-z0-9+\-]+)\._/); return m ? m[1] : u; }),
      hasImageGalleryData: html.includes('imageGalleryData'),
      hasColorImages: html.includes('colorImages'),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 图片下载允许的域名（亚马逊 / iHerb 及其 CDN）
function isAllowedImageUrl(u) {
  try {
    const host = new URL(u).hostname.toLowerCase();
    return /(^|\.)media-amazon\.com$/.test(host)
        || /(^|\.)images-iherb\.com$/.test(host)
        || /(^|\.)iherb\.com$/.test(host)
        || /(^|\.)cloudinary\.com$/.test(host);
  } catch (e) {
    return false;
  }
}

// 按域名生成下载用的请求头
function imageDownloadHeaders(u) {
  if (/iherb|cloudinary/i.test(u)) {
    return {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      // 只接受 JPEG，避免 S3/Cloudinary 依据 Accept 返回 WebP/AVIF
      'Accept': 'image/jpeg,image/png,image/*;q=0.8',
      'Referer': 'https://cn.iherb.com/',
    };
  }
  return buildHeaders();
}

// 单张图片代理下载
app.get('/api/proxy_image', async (req, res) => {
  const imgUrl = (req.query.url || '').trim();
  if (!imgUrl || !isAllowedImageUrl(imgUrl)) {
    return res.status(400).json({ error: '无效的图片地址' });
  }
  try {
    const r = await axios.get(imgUrl, {
      headers: imageDownloadHeaders(imgUrl),
      responseType: 'stream',
      timeout: 30000,
      maxRedirects: 5,
    });
    const name = path.basename(new URL(imgUrl).pathname) || 'image.jpg';
    res.setHeader('Content-Type', r.headers['content-type'] || 'image/jpeg');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    r.data.pipe(res);
  } catch (e) {
    res.status(500).json({ error: '图片下载失败: ' + e.message });
  }
});

// 一键下载所有图片（打包 zip）
app.post('/api/download_all_images', async (req, res) => {
  const images = (req.body && req.body.images) || [];
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: '没有可下载的图片' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="amazon_product_images.zip"');

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', (err) => { res.status(500).end(); });
  archive.pipe(res);

  // 收集已用文件名，避免重名覆盖
  const usedNames = new Set();
  for (const imgUrl of images) {
    try {
      const r = await axios.get(imgUrl, {
        headers: imageDownloadHeaders(imgUrl),
        responseType: 'arraybuffer',
        timeout: 30000,
        maxRedirects: 5,
      });
      // 用 URL 里的默认文件名，同文件多份时自动加 _1 / _2 后缀
      let name = path.basename(new URL(imgUrl).pathname);
      if (!name || !/\.(jpg|jpeg|png|webp|gif)$/i.test(name)) {
        name = `image.${(imgUrl.match(/\.(jpg|jpeg|png|webp)/i) || ['.jpg'])[1].replace(/^\./, '')}`;
      }
      // 去重：同名已用则加后缀
      if (usedNames.has(name)) {
        const m = name.match(/^(.+?)(\.[^.]+)$/);
        if (m) {
          let n = 1;
          let cand = `${m[1]}_${n}${m[2]}`;
          while (usedNames.has(cand)) cand = `${m[1]}_${++n}${m[2]}`;
          name = cand;
        }
      }
      usedNames.add(name);
      archive.append(Buffer.from(r.data), { name });
    } catch (e) {
      // 跳过失败的图片
    }
  }
  await archive.finalize();
});

// 预转换 mp4 下载接口 — scrape 时已转好，前端点下载直接走这里
app.get('/api/video_download', (req, res) => {
  const file = (req.query.file || '').trim();
  if (!file || !file.startsWith('amz_vid_') || !file.endsWith('.mp4')) {
    return res.status(400).json({ error: '无效的视频文件' });
  }
  const fullPath = path.join(TMP_DIR, file);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: '视频文件不存在（可能已过期，请重新采集）' });
  }
  res.download(fullPath, 'amazon_product_video.mp4', (err) => {
    if (err) { /* download 出错就不管了 */ }
    // 24 小时后清理 —— 用 setTimeout 延迟清理，避免下载刚发出去就删了
    setTimeout(() => {
      try { if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath); } catch (e) {}
    }, 24 * 3600 * 1000);
  });
});

// 品牌视频（A+ 内容里的 mp4）代理下载
app.get('/api/video_proxy', async (req, res) => {
  const u = (req.query.url || '').trim();
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (!/(^|\.)media-amazon\.com$/.test(host)) return res.status(400).json({ error: '无效的视频地址' });
  } catch (e) {
    return res.status(400).json({ error: '无效的视频地址' });
  }
  try {
    let r = null;
    let lastErr = null;
    // CDN 偶发连接超时，重试几次（timeout 只限制响应头等待，正文可持续流式下载）
    for (let attempt = 0; attempt < 3 && !r; attempt++) {
      try {
        const resp = await axios.get(u, {
          headers: buildHeaders(),
          responseType: 'stream',
          timeout: 12000,
          maxRedirects: 5,
          validateStatus: () => true,
        });
        if (resp.status === 200) {
          r = resp;
        } else {
          try { resp.data && resp.data.destroy && resp.data.destroy(); } catch (e) {}
          lastErr = new Error('HTTP ' + resp.status);
        }
      } catch (e) {
        lastErr = e;
      }
      if (!r) await new Promise(rs => setTimeout(rs, 300 * (attempt + 1)));
    }
    if (!r) return res.status(502).json({ error: '视频获取失败，请稍后重试（' + (lastErr && lastErr.message || '') + '）' });
    res.setHeader('Content-Type', r.headers['content-type'] || 'video/mp4');
    res.setHeader('Content-Disposition', 'attachment; filename="amazon_product_video.mp4"');
    if (r.headers['content-length']) res.setHeader('Content-Length', r.headers['content-length']);
    r.data.pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: '视频下载失败: ' + e.message });
  }
});

// 视频 m3u8 -> mp4（后备接口，当预转换失败时使用）
app.post('/api/video', async (req, res) => {
  const m3u8 = (req.body && req.body.url || '').trim();
  if (!m3u8 || !m3u8.includes('.m3u8')) {
    return res.status(400).json({ error: '无效的视频地址' });
  }

  const outName = `${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`;
  const outPath = path.join(TMP_DIR, outName);

  const ffmpegPath = require('ffmpeg-static');

  const args = [
    '-y',
    '-protocol_whitelist', 'file,http,https,tcp,tls,crypto,httpproxy',
    '-i', m3u8,
    '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
    outPath,
  ];

  try {
    await new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, { stdio: 'ignore' });
      const timer = setTimeout(() => { proc.kill(); reject(new Error('timeout')); }, 300000);
      proc.on('error', reject);
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exit ${code}`));
      });
    });
  } catch (e) {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    return res.status(500).json({ error: '视频转换失败' });
  }

  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    return res.status(500).json({ error: '视频文件为空' });
  }

  res.download(outPath, 'amazon_product_video.mp4', (err) => {
    if (fs.existsSync(outPath)) {
      try { fs.unlinkSync(outPath); } catch (e) {}
    }
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});

// ==================== 前端页面 ====================
const INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>亚马逊商品信息采集工具</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="alternate icon" href="/favicon.ico">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f0f2f5; color: #1a1a1a; line-height: 1.6; }
  .container { max-width: 1100px; margin: 0 auto; padding: 24px 16px; }
  header { text-align: center; margin-bottom: 24px; }
  header h1 { font-size: 26px; color: #232f3e; margin-bottom: 6px; }
  header p { color: #666; font-size: 14px; }
  .search-box { display: flex; gap: 10px; margin-bottom: 16px; }
  .search-box input { flex: 1; padding: 12px 16px; border: 1px solid #d0d0d0; border-radius: 8px; font-size: 15px; outline: none; transition: border .2s; }
  .search-box input:focus { border-color: #ff9900; box-shadow: 0 0 0 3px rgba(255,153,0,.15); }
  .search-box button { padding: 12px 28px; background: #ff9900; color: #fff; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer; transition: background .2s; white-space: nowrap; }
  .search-box button:hover { background: #e88a00; }
  .search-box button:disabled { background: #ccc; cursor: not-allowed; }
  .search-box button.clear-btn { background: #fff; color: #666; border: 1px solid #d0d0d0; }
  .search-box button.clear-btn:hover { background: #f5f5f5; color: #333; }

  /* 进度条 */
  .progress-wrap { display: none; background: #fff; border-radius: 12px; padding: 16px 20px; margin-bottom: 18px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
  .progress-wrap.active { display: block; }
  .progress-bar { width: 100%; height: 8px; background: #eee; border-radius: 4px; overflow: hidden; margin-bottom: 8px; }
  .progress-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #ff9900, #ff6b00); border-radius: 4px; transition: width .3s ease; }
  .progress-text { font-size: 13px; color: #666; }

  .card { background: #fff; border-radius: 12px; padding: 24px; margin-bottom: 18px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
  .field { margin-bottom: 16px; }
  .field:last-child { margin-bottom: 0; }
  .field-label { font-size: 13px; color: #888; margin-bottom: 6px; font-weight: 600; text-transform: uppercase; letter-spacing: .5px; }
  .field-value { font-size: 16px; color: #222; word-break: break-word; min-height: 24px; }
  .field-value.placeholder { color: #bbb; font-style: italic; font-size: 14px; }
  .copy-btn { display: inline-flex; align-items: center; gap: 4px; margin-left: 8px; padding: 3px 10px; font-size: 12px; background: #eef2f7; color: #444; border: none; border-radius: 5px; cursor: pointer; transition: background .15s; vertical-align: middle; }
  .copy-btn:hover { background: #dfe6ef; }
  .copy-btn.copied { background: #28a745; color: #fff; }
  .bullets { padding-left: 4px; }
  .bullets li { margin-bottom: 8px; padding-left: 20px; position: relative; list-style: none; }
  .bullets li::before { content: "•"; position: absolute; left: 0; color: #ff9900; font-weight: bold; }
  .bullets.placeholder { color: #bbb; font-style: italic; }
  .media-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; }
  .media-header .field-label { margin-bottom: 0; }
  .download-all-btn { padding: 8px 18px; background: #232f3e; color: #fff; border: none; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer; transition: background .15s; display: inline-flex; align-items: center; gap: 6px; }
  .download-all-btn:hover { background: #37475a; }
  .download-all-btn:disabled { background: #ccc; cursor: not-allowed; }
  .media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 14px; min-height: 80px; }
  .media-grid.placeholder { color: #bbb; font-style: italic; display: flex; align-items: center; justify-content: center; }
  .media-item { position: relative; border-radius: 8px; overflow: hidden; background: #f7f7f7; aspect-ratio: 1; cursor: pointer; transition: transform .15s; }
  .media-item:hover { transform: translateY(-2px); }
  .media-item img { width: 100%; height: 100%; object-fit: contain; }
  .media-item .dl-overlay { position: absolute; inset: 0; background: rgba(0,0,0,.5); display: flex; align-items: center; justify-content: center; opacity: 0; transition: opacity .15s; }
  .media-item:hover .dl-overlay { opacity: 1; }
  .dl-overlay span { color: #fff; font-size: 13px; font-weight: 600; }
  .video-card { display: flex; align-items: center; gap: 16px; padding: 14px; background: #f7f8fa; border-radius: 8px; margin-top: 16px; }
  .video-card.placeholder { color: #bbb; font-style: italic; justify-content: center; }
  /* 其他尺寸：图片与文字分开，图片可勾选（与主图一起下载） */
  .sku-grid { display: flex; flex-wrap: wrap; gap: 16px; }
  .sku-grid.placeholder { color: #bbb; font-style: italic; display: flex; align-items: center; justify-content: center; min-height: 40px; }
  .sku-item { width: 140px; display: flex; flex-direction: column; gap: 8px; }
  .sku-img-wrap { position: relative; }
  .sku-img { display: block; border-radius: 8px; overflow: hidden; background: #f7f7f7; aspect-ratio: 1; }
  .sku-img img { width: 100%; height: 100%; object-fit: contain; }
  .sku-img .dl-overlay { position: absolute; inset: 0; background: rgba(0,0,0,.5); display: flex; align-items: center; justify-content: center; opacity: 0; transition: opacity .15s; border-radius: 8px; color: #fff; font-size: 13px; }
  .sku-img:hover .dl-overlay { opacity: 1; }
  .sku-noimg { display: flex; align-items: center; justify-content: center; background: #f0f0f0; color: #999; font-size: 12px; border-radius: 8px; aspect-ratio: 1; }
  .sku-name { font-size: 13px; color: #333; line-height: 1.4; text-align: center; word-break: break-word; cursor: pointer; }
  .sku-name:hover { color: #ff9900; text-decoration: underline; }
  .sku-copied { font-size: 10px; background: #4CAF50; color: #fff; padding: 1px 5px; border-radius: 3px; margin-left: 4px; }
  .video-thumb { width: 120px; height: 68px; background: #000; border-radius: 6px; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 11px; flex-shrink: 0; overflow: hidden; }
  .video-thumb video { width: 100%; height: 100%; object-fit: cover; }
  .video-info { flex: 1; }
  .video-info .vtitle { font-weight: 600; margin-bottom: 4px; }
  .video-info .vmeta { font-size: 12px; color: #888; }
  .btn { padding: 8px 18px; border: none; border-radius: 6px; font-size: 14px; cursor: pointer; font-weight: 500; transition: all .15s; }
  .btn-primary { background: #ff9900; color: #fff; }
  .btn-primary:hover { background: #e88a00; }
  .btn-primary:disabled { background: #ccc; }
  .spinner { display: inline-block; width: 16px; height: 16px; border: 2px solid #fff; border-top-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; vertical-align: middle; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: #333; color: #fff; padding: 10px 22px; border-radius: 20px; font-size: 14px; opacity: 0; transition: opacity .2s; pointer-events: none; z-index: 999; }
  .toast.show { opacity: 1; }
  .error-msg { background: #fff5f5; color: #c53030; padding: 14px 18px; border-radius: 8px; border-left: 4px solid #c53030; }

  /* 错误指引卡片 */
  .error-guide { display: flex; gap: 14px; background: #fff; border-radius: 12px; padding: 20px 22px; margin-bottom: 18px; box-shadow: 0 1px 3px rgba(0,0,0,.06); border-left: 4px solid #ff9900; }
  .error-guide-icon { font-size: 32px; flex-shrink: 0; line-height: 1; }
  .error-guide-body { flex: 1; }
  .error-guide-title { font-size: 16px; font-weight: 700; color: #c53030; margin-bottom: 8px; }
  .error-guide-desc { font-size: 14px; color: #555; line-height: 1.7; margin-bottom: 14px; }
  .error-guide-desc code { background: #f0f2f5; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  .error-guide-actions { display: flex; gap: 10px; flex-wrap: wrap; }
  .btn-secondary { background: #eef2f7; color: #333; }
  .btn-secondary:hover { background: #dfe6ef; }

  /* 价格详情 */
  .price-total { font-size: 22px; font-weight: 700; color: #c53030; }
  .price-breakdown { font-size: 13px; color: #888; margin-top: 6px; line-height: 1.8; }
  .price-breakdown .pb-row { display: flex; justify-content: space-between; max-width: 320px; }
  .price-breakdown .pb-total { font-weight: 700; color: #c53030; border-top: 1px dashed #ddd; padding-top: 4px; margin-top: 4px; }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>📦 亚马逊商品信息采集工具</h1>
    <p>粘贴商品链接，一键采集主图、视频、标题、SKU、价格、品牌与商品介绍</p>
  </header>

  <div class="search-box">
    <input id="urlInput" type="text" placeholder="请输入亚马逊或 iHerb 商品链接，例如 https://www.amazon.com/dp/xxxx">
    <button id="scrapeBtn" onclick="doScrape()">开始采集</button>
    <button id="clearBtn" class="clear-btn" onclick="clearAll()">清除</button>
  </div>

  <!-- 手动粘贴源码（用于 Cloudflare 拦截的站点） -->
  <div id="pastePanel" style="display:none;background:#fff;border:1px solid #ffd8a8;border-radius:10px;padding:14px 16px;margin:-10px 0 18px">
    <div style="font-size:13px;color:#8a5a00;line-height:1.7;margin-bottom:8px">
      <b>iHerb 启用了 Cloudflare 人机验证</b>，服务器无法直接抓取。请按下面 3 步操作：<br>
      1. 浏览器打开该商品页 → 2. 按 <b>Ctrl+U</b>（Mac：<b>Option+Cmd+U</b>）查看网页源代码 → 3. <b>Ctrl+A</b> 全选、<b>Ctrl+C</b> 复制，粘贴到下面框里
    </div>
    <textarea id="pasteHtml" rows="5" placeholder="在这里粘贴网页源代码（Ctrl+V）..." style="width:100%;box-sizing:border-box;border:1px solid #ddd;border-radius:8px;padding:10px;font-size:12px;font-family:monospace;resize:vertical"></textarea>
    <div style="margin-top:8px">
      <button onclick="parsePastedHtml()" style="padding:8px 18px;border:none;border-radius:6px;background:#ff9900;color:#111;font-weight:600;cursor:pointer">解析粘贴的网页</button>
      <button onclick="document.getElementById('pastePanel').style.display='none'" style="padding:8px 14px;border:1px solid #ddd;border-radius:6px;background:#fff;cursor:pointer;margin-left:8px">关闭</button>
    </div>
  </div>

  <!-- 进度条 -->
  <div class="progress-wrap" id="progressWrap">
    <div class="progress-bar"><div class="progress-fill" id="progressFill"></div></div>
    <div class="progress-text" id="progressText">准备中...</div>
  </div>

  <!-- 错误指引卡片 -->
  <div class="error-guide" id="errorGuide" style="display:none">
    <div class="error-guide-icon">⚠️</div>
    <div class="error-guide-body">
      <div class="error-guide-title" id="errorGuideTitle">采集失败</div>
      <div class="error-guide-desc" id="errorGuideDesc"></div>
      <div class="error-guide-actions">
        <button class="btn btn-primary" onclick="doScrape()">🔄 重新采集</button>
        <a class="btn btn-secondary" id="errorGuideLink" href="#" target="_blank" rel="noopener">🔗 打开商品页手动验证</a>
      </div>
    </div>
  </div>

  <!-- 基本信息 -->
  <div class="card">
    <div class="field">
      <div class="field-label">商品标题</div>
      <div class="field-value placeholder" id="fTitle">等待采集...</div>
    </div>
    <div class="field">
      <div class="field-label">品牌名称</div>
      <div class="field-value placeholder" id="fBrand">等待采集...</div>
    </div>
    <div class="field">
      <div class="field-label">尺寸/规格</div>
      <div class="field-value placeholder" id="fSku">等待采集...</div>
    </div>
    <div class="field">
      <div class="field-label">价格</div>
      <div class="field-value placeholder" id="fPrice">等待采集...</div>
    </div>
  </div>

  <!-- 关于此商品 -->
  <div class="card">
    <div class="field-label">关于此商品</div>
    <ul class="bullets placeholder" id="fBullets">等待采集...</ul>
  </div>

  <!-- 媒体 -->
  <div class="card">
    <div class="media-header">
      <div class="field-label">商品主图 / 视频 <label style="margin-left:12px;font-weight:normal;color:#aaa;font-size:12px;cursor:pointer"><input type="checkbox" id="selAll" checked onchange="toggleSelAll(this.checked)" style="margin-right:4px">全选 / 全不选</label></div>
      <div style="display:flex;gap:8px">
        <button class="download-all-btn" id="dlSelBtn" onclick="downloadSelectedImages()" style="display:none">⬇ 下载选中图片</button>
        <button class="download-all-btn" id="dlAllBtn" onclick="downloadAllImages()" style="display:none">⬇ 下载全部图片</button>
      </div>
    </div>
    <div class="media-grid placeholder" id="fImages">等待采集...</div>
    <div class="video-card placeholder" id="fVideo">暂无视频</div>
  </div>

  <!-- 尺寸选择（亚马逊风格方框，hover/点击切换主图） -->
  <div class="card">
    <div class="media-header">
      <div class="field-label">其他尺寸 <label style="margin-left:12px;font-weight:normal;color:#aaa;font-size:12px;cursor:pointer"><input type="checkbox" id="selAllSku" checked onchange="toggleSelAllSku(this.checked)" style="margin-right:4px">全选 / 全不选</label></div>
    </div>
    <div class="sku-grid placeholder" id="fSkuImages">等待采集...</div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
let currentImages = [];
let progressTimer = null;

function toast(msg){const t=document.getElementById('toast');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),1800);}

// 清空输入和所有采集结果，回到初始状态
function clearAll(){
  const input = document.getElementById('urlInput');
  input.value = '';
  ['fTitle','fBrand','fSku','fPrice'].forEach(id=>{
    const el = document.getElementById(id);
    if(el){ el.textContent = '等待采集...'; el.classList.add('placeholder'); }
  });
  [['fBullets','等待采集...'],['fImages','等待采集...'],['fVideo','暂无视频'],['fSkuImages','等待采集...']].forEach(([id,txt])=>{
    const el = document.getElementById(id);
    if(el){ el.innerHTML = txt; el.classList.add('placeholder'); }
  });
  currentImages = [];
  ['dlSelBtn','dlAllBtn'].forEach(id=>{const el=document.getElementById(id); if(el) el.style.display='none';});
  const pw = document.getElementById('progressWrap');
  if(pw){ pw.classList.remove('active'); pw.style.display = ''; }
  const pf = document.getElementById('progressFill'); if(pf) pf.style.width = '0%';
  const eg = document.getElementById('errorGuide'); if(eg) eg.style.display='none';
  const pp = document.getElementById('pastePanel'); if(pp) pp.style.display='none';
  const ph = document.getElementById('pasteHtml'); if(ph) ph.value='';
  input.focus();
  toast('已清空');
}

async function copyText(text,btn){
  if(!text){return;}
  let ok=false;
  // 优先 clipboard API
  try{
    if(navigator.clipboard && window.isSecureContext){
      await navigator.clipboard.writeText(text);
      ok=true;
    }
  }catch(e){}
  // fallback: textarea + execCommand
  if(!ok){
    try{
      const ta=document.createElement('textarea');
      ta.value=text;
      ta.style.cssText='position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:none;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok=document.execCommand('copy');
      document.body.removeChild(ta);
    }catch(e){}
  }
  // 再次 fallback: ClipboardItem
  if(!ok && window.ClipboardItem && navigator.clipboard){
    try{
      await navigator.clipboard.write([new ClipboardItem({'text/plain': new Blob([text], {type:'text/plain'})})]);
      ok=true;
    }catch(e){}
  }
  if(ok){
    if(btn){btn.classList.add('copied');btn.textContent='✓ 已复制';setTimeout(()=>{btn.classList.remove('copied');btn.innerHTML='📋 复制';},1500);}
    else toast('已复制');
  }else{
    // 最后兜底：弹出输入框让用户手动复制
    try{
      const ta=document.createElement('textarea');
      ta.value=text;
      ta.style.cssText='position:fixed;top:50%;left:50%;width:300px;height:100px;z-index:9999;padding:10px;';
      document.body.appendChild(ta);
      ta.select();
      toast('请手动复制（已选中）');
      setTimeout(()=>{if(ta.parentNode)ta.parentNode.removeChild(ta);},3000);
    }catch(e){toast('复制失败，请手动复制');}
  }
}

// 全局事件委托：处理所有 .copy-btn 点击
document.addEventListener('click', function(e){
  const btn = e.target.closest('.copy-btn');
  if(btn && btn.dataset.text !== undefined){
    e.preventDefault();
    copyText(btn.dataset.text, btn);
  }
});

function escapeHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}

// 设置字段值（带复制按钮）
function setField(id, value){
  const el = document.getElementById(id);
  if(!value){ el.textContent = '未采集到'; el.classList.add('placeholder'); return; }
  el.classList.remove('placeholder');
  const safe = escapeHtml(value);
  el.innerHTML = safe + '<button class="copy-btn" data-text="' + safe.replace(/"/g,'&quot;') + '">📋 复制</button>';
}

// 启动进度条
function startProgress(){
  const wrap = document.getElementById('progressWrap');
  const fill = document.getElementById('progressFill');
  const txt = document.getElementById('progressText');
  wrap.style.display = ''; // 清除「清空」时设置的内联隐藏
  wrap.classList.add('active');
  let p = 0;
  fill.style.width = '0%';
  fill.style.background = '';
  const stages = [
    {max:15, text:'正在连接亚马逊服务器...'},
    {max:45, text:'正在抓取商品页面...'},
    {max:80, text:'正在解析商品数据...'},
    {max:99, text:'正在整理结果...'},
  ];
  progressTimer = setInterval(()=>{
    p += 1.2;
    if(p > 99) p = 99;
    fill.style.width = p + '%';
    for(const s of stages){ if(p < s.max){ txt.textContent = s.text; break; } }
  }, 120);
}

function finishProgress(){
  if(progressTimer){ clearInterval(progressTimer); progressTimer = null; }
  const fill = document.getElementById('progressFill');
  const txt = document.getElementById('progressText');
  fill.style.width = '100%';
  txt.textContent = '采集完成';
  setTimeout(()=>{ document.getElementById('progressWrap').classList.remove('active'); }, 800);
}

function failProgress(msg){
  if(progressTimer){ clearInterval(progressTimer); progressTimer = null; }
  const fill = document.getElementById('progressFill');
  const txt = document.getElementById('progressText');
  fill.style.width = '100%';
  fill.style.background = '#c53030';
  txt.textContent = '采集失败: ' + msg;

  // 显示错误指引卡片
  const guide = document.getElementById('errorGuide');
  const title = document.getElementById('errorGuideTitle');
  const desc = document.getElementById('errorGuideDesc');
  const link = document.getElementById('errorGuideLink');
  const url = document.getElementById('urlInput').value.trim();
  link.href = url || '#';

  // 判断是否为请求失败/验证码
  const isFail = /验证码|validateCaptcha|status=200|timeout|失败|请求失败/i.test(msg || '');
  if(isFail){
    title.textContent = '🛡️ 采集失败，请稍后重试';
    desc.innerHTML = '服务器请求亚马逊时被拦截或超时，这是亚马逊的反爬机制。<br>' +
      '请等待 <b>30~60 秒</b> 后点击「重新采集」，或换个商品链接再试。';
  } else {
    title.textContent = '采集失败';
    desc.textContent = msg || '未知错误，请检查链接是否正确后重试。';
  }
  guide.style.display = 'flex';
}

async function doScrape(){
  const url = document.getElementById('urlInput').value.trim();
  if(!url){ toast('请输入链接'); return; }
  // 隐藏上一次的错误指引
  document.getElementById('errorGuide').style.display = 'none';
  document.getElementById('pastePanel').style.display = 'none';
  const btn = document.getElementById('scrapeBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 采集中...';
  // 重置进度条颜色
  document.getElementById('progressFill').style.background = 'linear-gradient(90deg, #ff9900, #ff6b00)';
  startProgress();
  // 把字段置为"采集中"状态
  ['fTitle','fBrand','fSku','fPrice'].forEach(id=>{
    const el=document.getElementById(id);
    el.textContent='采集中...'; el.classList.add('placeholder');
  });
  document.getElementById('fBullets').textContent='采集中...';
  document.getElementById('fImages').textContent='采集中...';
  document.getElementById('fVideo').textContent='采集中...';
  document.getElementById('fVideo').classList.add('placeholder');
  document.getElementById('fSkuImages').textContent='采集中...';
  document.getElementById('fSkuImages').classList.add('placeholder');
  document.getElementById('dlAllBtn').style.display='none';

  try{
    const resp = await fetch('/api/scrape',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})});
    const json = await resp.json();
    if(!resp.ok || !json.ok){
      failProgress(json.error || '采集失败');
      // iHerb 被 Cloudflare 拦截时，提供手动粘贴源码的入口
      if(/iherb\.com/i.test(url)) document.getElementById('pastePanel').style.display = 'block';
      return;
    }
    renderResult(json.data);
    finishProgress();
  }catch(e){
    failProgress(e.message);
  }finally{
    btn.disabled = false;
    btn.textContent = '重新采集';
  }
}

async function parsePastedHtml(){
  const html = document.getElementById('pasteHtml').value.trim();
  const url = document.getElementById('urlInput').value.trim();
  if(html.length < 200){ toast('请先粘贴完整的网页源代码'); return; }
  try{
    const resp = await fetch('/api/scrape-html',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url, html})});
    const json = await resp.json();
    if(!resp.ok || !json.ok){ toast(json.error || '解析失败'); return; }
    document.getElementById('pastePanel').style.display = 'none';
    document.getElementById('errorGuide').style.display = 'none';
    renderResult(json.data);
    finishProgress();
    toast('解析成功');
  }catch(e){ toast('解析失败: ' + e.message); }
}

function renderResult(d){
  currentImages = d.images || [];
  // 基本信息
  setField('fTitle', d.title);
  setField('fBrand', d.brand);
  setField('fSku', d.dimensions);

  // 价格：优先显示总价（含配送+进口费），并展示明细
  const priceEl = document.getElementById('fPrice');
  const pd = d.priceDetail || {};
  const total = d.price || pd.total;
  if(total){
    priceEl.classList.remove('placeholder');
    const safeTotal = escapeHtml(total);
    let html = '<div class="price-total">' + safeTotal + '<button class="copy-btn" data-text="' + safeTotal.replace(/"/g,'&quot;') + '">📋 复制</button></div>';
    // 明细
    const rows = [];
    if(pd.unit) rows.push(['单价', pd.unit]);
    if(pd.shipping) rows.push(['配送费', pd.shipping]);
    if(pd.importFee) rows.push(['进口费', pd.importFee]);
    if(rows.length){
      let bd = '<div class="price-breakdown">';
      rows.forEach(r=>{ bd += '<div class="pb-row"><span>'+escapeHtml(r[0])+'</span><span>'+escapeHtml(r[1])+'</span></div>'; });
      bd += '<div class="pb-row pb-total"><span>总计</span><span>'+safeTotal+'</span></div>';
      bd += '</div>';
      html += bd;
    }
    priceEl.innerHTML = html;
  } else {
    priceEl.textContent = '未采集到';
    priceEl.classList.add('placeholder');
  }

  // 关于此商品
  const bulletsEl = document.getElementById('fBullets');
  if(d.bullets && d.bullets.length){
    bulletsEl.classList.remove('placeholder');
    const allText = d.bullets.join('\\n');
    const safeAll = escapeHtml(allText).replace(/"/g,'&quot;');
    let html = '<li style="margin-bottom:10px"><button class="copy-btn" data-text="' + safeAll + '">📋 复制全部</button></li>';
    d.bullets.forEach(b=>{ html += '<li>' + escapeHtml(b) + '</li>'; });
    bulletsEl.innerHTML = html;
  } else {
    bulletsEl.textContent = '未采集到';
    bulletsEl.classList.add('placeholder');
  }

  // 图片
  const imgEl = document.getElementById('fImages');
  const selAllCk = document.getElementById('selAll');
  if(currentImages.length){
    imgEl.classList.remove('placeholder');
    let html = '';
    currentImages.forEach((src,i)=>{
      const dl = '/api/proxy_image?url=' + encodeURIComponent(src);
      html += '<div class="media-item-wrap" style="position:relative">';
      html += '<a class="media-item" href="'+dl+'" download="'+(i+1)+'.jpg"><img src="'+src+'" alt="主图'+(i+1)+'" loading="lazy" onerror="this.style.opacity=.3"><div class="dl-overlay"><span>⬇ 下载</span></div></a>';
      html += '<input type="checkbox" class="img-sel" data-idx="'+i+'" checked onchange="updateSelBtn()" style="position:absolute;top:6px;left:6px;z-index:10;width:18px;height:18px;cursor:pointer">';
      html += '</div>';
    });
    imgEl.innerHTML = html;
    selAllCk.checked = true;
    document.getElementById('dlSelBtn').style.display = 'inline-flex';
    document.getElementById('dlAllBtn').style.display = 'inline-flex';
  } else {
    imgEl.textContent = '未采集到图片';
    imgEl.classList.add('placeholder');
    document.getElementById('dlSelBtn').style.display = 'none';
    document.getElementById('dlAllBtn').style.display = 'none';
  }

  // 视频
  const vidEl = document.getElementById('fVideo');
  if(d.video && (d.video.master || d.video.stream720 || d.video.mp4Ready || d.video.mp4Url)){
    vidEl.classList.remove('placeholder');
    if(d.video.mp4Url){
      // 主图无视频：使用商品页 A+ 里的品牌视频
      vidEl.innerHTML = '<div class="video-thumb"><video src="'+d.video.mp4Url+'" muted playsinline preload="metadata"></video></div><div class="video-info"><div class="vtitle">商品视频</div><div class="vmeta">来自商品页的视频</div></div><button class="btn btn-primary" onclick="downloadVideoUrl(\\''+encodeURIComponent(d.video.mp4Url)+'\\', this)">⬇ 下载视频</button>';
    } else if(d.video.mp4Ready && d.video.mp4Path){
      // 预转换成功 — 直接用后端已转好的 mp4 下载接口
      vidEl.innerHTML = '<div class="video-thumb"><video src="'+d.video.master+'" muted playsinline preload="metadata"></video></div><div class="video-info"><div class="vtitle">主图视频</div><div class="vmeta">已为你转好 MP4，点击下方按钮直接保存</div></div><button class="btn btn-primary" onclick="downloadVideoFile(\\''+encodeURIComponent(d.video.mp4Path)+'\\', this)">⬇ 下载视频 (MP4)</button>';
    } else {
      // 预转换失败 — 走后备接口（用户点击时现转）
      vidEl.innerHTML = '<div class="video-thumb"><video src="'+d.video.master+'" muted playsinline preload="metadata"></video></div><div class="video-info"><div class="vtitle">主图视频</div><div class="vmeta">正在转码，请稍候...</div></div><button class="btn btn-primary" onclick="downloadVideo(\\''+d.video.stream720+'\\', this)">⬇ 下载视频</button>';
    }
  } else {
    vidEl.textContent = '暂无视频';
    vidEl.classList.add('placeholder');
  }

  // 其他尺寸：图片（可勾选 + 可单独下载）与文字（可复制）分开显示
  const skuEl = document.getElementById('fSkuImages');
  window._skuVariants = d.variants || [];
  if(d.variants && d.variants.length){
    skuEl.classList.remove('placeholder');
    let html = '';
    d.variants.forEach((v,i)=>{
      const safeName = escapeHtml(v.name);
      const copyText = String(v.name).replace(/"/g,'&quot;');
      html += '<div class="sku-item" data-idx="'+i+'">';
      html += '<div class="sku-img-wrap">';
      if (v.image) {
        const src = escapeHtml(v.image);
        const dl = '/api/proxy_image?url=' + encodeURIComponent(v.image);
        html += '<a class="sku-img" href="'+dl+'" download="'+(i+1)+'.jpg" title="点击下载此图"><img src="'+src+'" alt="'+safeName+'" loading="lazy" onerror="this.remove()"><div class="dl-overlay"><span>⬇ 下载</span></div></a>';
        html += '<input type="checkbox" class="sku-img-sel" data-src="'+src+'" checked onchange="updateSelBtn()" style="position:absolute;top:6px;left:6px;z-index:10;width:16px;height:16px;cursor:pointer">';
      } else {
        html += '<div class="sku-noimg">无图片</div>';
      }
      html += '</div>';
      html += '<div class="sku-name" data-copy="'+copyText+'" title="点击复制">'+safeName+'</div>';
      html += '</div>';
    });
    skuEl.innerHTML = html;

    // 文字点击复制
    skuEl.addEventListener('click', async function(e){
      const nameEl = e.target.closest('.sku-name');
      if(!nameEl) return;
      e.stopPropagation();
      const text = nameEl.dataset.copy || nameEl.textContent;
      try { await navigator.clipboard.writeText(text); } catch(err) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text; ta.style.position='fixed'; ta.style.opacity=0;
          document.body.appendChild(ta); ta.select();
          document.execCommand('copy'); document.body.removeChild(ta);
        } catch(e2) {}
      }
      // 短暂的"已复制"视觉反馈
      let tip = nameEl.querySelector('.sku-copied');
      if (!tip) {
        tip = document.createElement('span');
        tip.className = 'sku-copied';
        nameEl.appendChild(tip);
      }
      tip.textContent = '已复制';
      tip.style.display = '';
      clearTimeout(window._skuCopiedTimer);
      window._skuCopiedTimer = setTimeout(()=>{ tip.style.display='none'; }, 1200);
      toast('已复制：' + text);
    });
    updateSelBtn();
  } else {
    skuEl.textContent = '该商品无其他尺寸';
    skuEl.classList.add('placeholder');
  }
}

// 一键下载全部图片（主图 + 所有其他尺寸图，去重）
async function downloadAllImages(){
  const skuUrls = [];
  document.querySelectorAll('.sku-img-sel').forEach(c => { if(c.dataset.src) skuUrls.push(c.dataset.src); });
  const seen = new Set();
  const all = [];
  for (const u of [...currentImages, ...skuUrls]) {
    const m = u.match(/\\/images\\/I\\/([A-Za-z0-9+\\-]+)\\._/);
    const id = m ? m[1] : u;
    if (!seen.has(id)) { seen.add(id); all.push(u); }
  }
  await downloadImageList(all, document.getElementById('dlAllBtn'));
}

// ============ 勾选下载（主图 + 其他尺寸图） ============
function getSelectedMainImages(){
  const checks = document.querySelectorAll('.img-sel');
  const urls = [];
  checks.forEach(c => { if(c.checked){ const idx = parseInt(c.dataset.idx,10); if(!isNaN(idx) && currentImages[idx]) urls.push(currentImages[idx]); } });
  return urls;
}
function getSelectedSkuImages(){
  const urls = [];
  document.querySelectorAll('.sku-img-sel').forEach(c => { if(c.checked && c.dataset.src) urls.push(c.dataset.src); });
  return urls;
}
// 合并勾选（主图 + 其他尺寸图，按图片 ID 去重）
function getSelectedImages(){
  const seen = new Set();
  const merged = [];
  for (const u of [...getSelectedMainImages(), ...getSelectedSkuImages()]) {
    const m = u.match(/\\/images\\/I\\/([A-Za-z0-9+\\-]+)\\._/);
    const id = m ? m[1] : u;
    if (!seen.has(id)) { seen.add(id); merged.push(u); }
  }
  return merged;
}
function toggleSelAll(checked){
  document.querySelectorAll('.img-sel').forEach(c => c.checked = checked);
  const cb = document.getElementById('selAll'); if(cb) cb.checked = checked;
  updateSelBtn();
}
function toggleSelAllSku(checked){
  document.querySelectorAll('.sku-img-sel').forEach(c => c.checked = checked);
  const cb = document.getElementById('selAllSku'); if(cb) cb.checked = checked;
  updateSelBtn();
}
function updateSelBtn(){
  const mainAll = document.querySelectorAll('.img-sel').length;
  const mainSel = document.querySelectorAll('.img-sel:checked').length;
  const skuAll = document.querySelectorAll('.sku-img-sel').length;
  const skuSel = document.querySelectorAll('.sku-img-sel:checked').length;
  const btn = document.getElementById('dlSelBtn');
  if(!btn) return;
  btn.style.display = (mainAll + skuAll) > 0 ? 'inline-flex' : 'none';
  btn.textContent = '⬇ 下载选中 (' + (mainSel + skuSel) + ')';
  const selAll = document.getElementById('selAll');
  if(selAll && mainAll > 0) selAll.checked = mainSel === mainAll;
  const selAllSku = document.getElementById('selAllSku');
  if(selAllSku && skuAll > 0) selAllSku.checked = skuSel === skuAll;
}

// ===== 记住上次保存的文件夹 =====
const FS_DB = 'productToolFS', FS_STORE = 'handles', FS_KEY = 'saveDir';
function fsIdb(mode, val){
  return new Promise(resolve=>{
    let req;
    try{ req = indexedDB.open(FS_DB, 1); }catch(e){ return resolve(null); }
    req.onupgradeneeded = ()=>{ const db = req.result; if(!db.objectStoreNames.contains(FS_STORE)) db.createObjectStore(FS_STORE); };
    req.onerror = ()=>resolve(null);
    req.onsuccess = ()=>{
      const db = req.result;
      try{
        if(mode === 'get'){
          const g = db.transaction(FS_STORE, 'readonly').objectStore(FS_STORE).get(FS_KEY);
          g.onsuccess = ()=>resolve(g.result || null);
          g.onerror = ()=>resolve(null);
        }else{
          const tx = db.transaction(FS_STORE, 'readwrite');
          tx.objectStore(FS_STORE).put(val, FS_KEY);
          tx.oncomplete = ()=>resolve(true);
          tx.onerror = ()=>resolve(false);
        }
      }catch(e){ resolve(null); }
    };
  });
}
// 取上次保存的文件夹；askIfNeeded 时可在用户点击手势内申请一次权限
async function getSavedDir(askIfNeeded){
  if(!window.showDirectoryPicker || !window.indexedDB) return null;
  try{
    const h = await fsIdb('get');
    if(!h) return null;
    let p = await h.queryPermission({ mode: 'readwrite' });
    if(p === 'granted') return h;
    if(askIfNeeded && p === 'prompt'){
      p = await h.requestPermission({ mode: 'readwrite' });
      if(p === 'granted') return h;
    }
    return null;
  }catch(e){ return null; }
}
async function pickSavedDir(){
  const opts = { id: 'product-save-dir', mode: 'readwrite' };
  // 用上次保存的文件夹作为打开位置，保证每次都定位到上次的目录
  try{
    const last = await fsIdb('get');
    if(last) opts.startIn = last;
  }catch(e){}
  let h;
  try{
    h = await window.showDirectoryPicker(opts);
  }catch(e){
    if(e && e.name === 'AbortError') throw e;
    delete opts.startIn;
    h = await window.showDirectoryPicker(opts);
  }
  fsIdb('set', h);
  return h;
}
// 视频和图片共用「上次的文件夹」；没有保存过才弹一次选择框
async function acquireDir(){
  return (await getSavedDir(true)) || (await pickSavedDir());
}
async function writeBlobToDir(dir, name, blob){
  const doWrite = async (fh) => {
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
    const f = await fh.getFile();
    if(blob.size && f.size !== blob.size) throw new Error('写入不完整（' + f.size + '/' + blob.size + ' 字节）');
  };
  let fh = await dir.getFileHandle(name, { create: true });
  try{
    await doWrite(fh);
  }catch(e){
    // 文件在磁盘上被改动/同步过，句柄缓存状态失效：重新取一次句柄再写
    if(e && (e.name === 'InvalidStateError' || e.name === 'NotFoundError')){
      fh = await dir.getFileHandle(name, { create: true });
      await doWrite(fh);
    }else{
      throw e;
    }
  }
}

// 通用下载一组图片（抽取 downloadAllImages 逻辑）
async function downloadImageList(urls, btn){
  if(!urls.length){ toast('没有可下载的图片'); return; }
  btn.disabled = true;
  const origText = btn.innerHTML;

  if(window.showDirectoryPicker && window.indexedDB){
    let dirHandle = null;
    try{
      // 每次都弹文件夹选择框（默认定位到上次用的文件夹）
      dirHandle = await pickSavedDir();
    }catch(e){
      if(e.name === 'AbortError'){ btn.disabled=false; btn.innerHTML=origText; return; }
    }
    if(dirHandle){
      let success = 0;
      let fallbackSaved = 0;
      const failed = [];
      const renamed = [];
      for(let i = 0; i < urls.length; i++){
        btn.innerHTML = '<span class="spinner"></span> 保存中 ' + (i+1) + '/' + urls.length;
        try{
          const src = urls[i];
          const dlUrl = '/api/proxy_image?url=' + encodeURIComponent(src);
          const resp = await fetch(dlUrl);
          if(!resp.ok){ failed.push((i+1) + '.jpg'); continue; }
          const blob = await resp.blob();
          // 统一命名为 1.jpg、2.jpg…；同名文件会被覆盖
          const bt = (blob.type || '').toLowerCase();
          const ext = bt.includes('png') ? '.png' : bt.includes('webp') ? '.webp' : bt.includes('gif') ? '.gif' : '.jpg';
          const fileName = (i + 1) + ext;
          try{
            await writeBlobToDir(dirHandle, fileName, blob);
          }catch(e1){
            // 同名文件被其他程序占用时，换个名字保存，保证这张图不丢
            const alt = (i + 1) + '_' + Date.now().toString().slice(-3) + ext;
            try{
              await writeBlobToDir(dirHandle, alt, blob);
              renamed.push(fileName + '→' + alt);
            }catch(e2){
              // 文件夹句柄失效（被移动/云同步冲突）：退回浏览器默认下载
              const a = document.createElement('a');
              a.href = URL.createObjectURL(blob);
              a.download = fileName;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              setTimeout(()=>URL.revokeObjectURL(a.href), 3000);
              fallbackSaved++;
            }
          }
          success++;
        }catch(e){ failed.push((i+1) + '.jpg'); }
      }
      btn.disabled = false;
      btn.innerHTML = origText;
      if(failed.length) toast('已保存 ' + success + ' 张，失败 ' + failed.join('、') + '（请关闭占用该文件的程序后重试）');
      else if(fallbackSaved) toast('已保存 ' + success + ' 张；其中 ' + fallbackSaved + ' 张因文件夹失效改为保存到浏览器下载目录');
      else if(renamed.length) toast('已保存 ' + success + ' 张；' + renamed.join('、') + '（原文件被占用，已另存为新名字）');
      else toast('已保存 ' + success + ' 张图片到上次的文件夹');
      return;
    }
  }

  let success = 0;
  for(let i = 0; i < urls.length; i++){
    btn.innerHTML = '<span class="spinner"></span> 下载中 ' + (i+1) + '/' + urls.length;
    try{
      const src = urls[i];
      const dlUrl = '/api/proxy_image?url=' + encodeURIComponent(src);
      const resp = await fetch(dlUrl);
      if(!resp.ok) continue;
      const blob = await resp.blob();
      // 统一命名为 1.jpg、2.jpg…
      const bt = (blob.type || '').toLowerCase();
      const ext = bt.includes('png') ? '.png' : bt.includes('webp') ? '.webp' : bt.includes('gif') ? '.gif' : '.jpg';
      const fileName = (i + 1) + ext;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(()=>URL.revokeObjectURL(a.href), 1000);
      success++;
    }catch(e){}
    await new Promise(r=>setTimeout(r, 400));
  }
  btn.disabled = false;
  btn.innerHTML = origText;
  toast('已下载 ' + success + ' 张图片');
}

async function downloadSelectedImages(){
  const urls = getSelectedImages();
  await downloadImageList(urls, document.getElementById('dlSelBtn'));
}

// 视频统一存到「上次的文件夹」，同名直接覆盖（不弹保存对话框，也就不会提示重名）
async function saveVideoToDir(blob, dir){
  if(dir){
    try{
      await writeBlobToDir(dir, 'amazon_product_video.mp4', blob);
      toast('视频已保存（同名文件已覆盖）');
      return;
    }catch(e){
      toast('文件夹写入失败（' + e.message + '），已改为浏览器默认下载');
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'amazon_product_video.mp4';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(()=>URL.revokeObjectURL(a.href), 3000);
  toast('视频下载完成（保存在浏览器下载目录）');
}

async function downloadVideoUrl(urlEnc, btn){
  const url = decodeURIComponent(urlEnc);
  const orig = btn.innerHTML;
  let dir = null;
  try{ dir = await acquireDir(); }
  catch(e){ if(e && e.name === 'AbortError') return; }
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 保存中...';
  try{
    // 先试 CDN 直连（最多等 5s）；国内网络直连常卡住，超时立刻走后端代理
    let resp = null;
    try{
      const ctrl = new AbortController();
      const t = setTimeout(()=>ctrl.abort(), 5000);
      try{ resp = await fetch(url, { signal: ctrl.signal }); } finally { clearTimeout(t); }
    }catch(e){ resp = null; }
    if(!resp || !resp.ok){
      resp = await fetch('/api/video_proxy?url=' + encodeURIComponent(url));
    }
    if(!resp.ok){
      const j = await resp.json().catch(()=>({}));
      toast(j.error || '下载失败');
      return;
    }
    await saveVideoToDir(await resp.blob(), dir);
  }catch(e){
    toast('下载失败: ' + e.message);
  }
  finally{ btn.disabled = false; btn.innerHTML = orig; }
}

async function downloadVideoFile(pathEnc, btn){
  const orig = btn.innerHTML;
  let dir = null;
  try{ dir = await acquireDir(); }
  catch(e){ if(e && e.name === 'AbortError') return; }
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 保存中...';
  try{
    const resp = await fetch('/api/video_download?file=' + pathEnc);
    if(!resp.ok){
      const j = await resp.json().catch(()=>({}));
      toast(j.error || '下载失败');
      return;
    }
    await saveVideoToDir(await resp.blob(), dir);
  }catch(e){
    toast('下载失败: ' + e.message);
  }
  finally{ btn.disabled = false; btn.innerHTML = orig; }
}

async function downloadVideo(m3u8, btn){
  let dir = null;
  try{ dir = await acquireDir(); }
  catch(e){ if(e && e.name === 'AbortError') return; }
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 转换中...';
  try{
    const resp = await fetch('/api/video',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:m3u8})});
    if(!resp.ok){
      const j=await resp.json().catch(()=>({}));
      toast(j.error||'下载失败'); btn.disabled=false; btn.textContent='⬇ 下载视频'; return;
    }
    await saveVideoToDir(await resp.blob(), dir);
  }catch(e){
    toast('下载失败: '+e.message);
  }
  finally{ btn.disabled=false; btn.textContent='⬇ 下载视频'; }
}

document.getElementById('urlInput').addEventListener('keydown', e=>{ if(e.key==='Enter') doScrape(); });
</script>
</body>
</html>`;
