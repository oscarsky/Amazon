"""淘宝店铺 + 亚马逊美国站抓取（Playwright）。首次运行需在弹出的浏览器里手动登录。"""

import os
import re
import time
from pathlib import Path

from playwright.sync_api import TimeoutError as PWTimeout
from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parent
HEADLESS = os.environ.get("HEADLESS", "0") == "1"
TAOBAO_SHOP = "https://lulu-lumei.taobao.com/"
AMAZON_HOME = "https://www.amazon.com/"
AMAZON_ZIP = os.environ.get("AMAZON_CN_ZIP", "200000")
TAOBAO_CATEGORIES = ["婴儿孕妇", "家居厨卫", "营养保健/零食", "美容个护", "3C电子类", "健康运动", "车载户外", "宠物用品", "工艺玩具"]

STOP = {"the", "and", "for", "with", "us", "usa", "import", "imported", "direct", "mail", "new", "original", "official", "pack", "set", "pcs", "piece", "oz", "ml", "cm", "inch", "size", "color", "white", "black", "grey", "gray", "red", "blue"}
MONEY_RE = re.compile(r"(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)")
FEE_CN_RE = re.compile(r"(?:配送和进口费用总计为|配送和进口费用合计为|进口费用)[^0-9]{0,12}(CNY|US\$|\$)\s*([\d,]+\.\d{2})")
FEE_EN_RE = re.compile(r"(?:Total including delivery and import fees|Import Fees Deposit)[^0-9]{0,60}(CNY|US\$|\$)\s*([\d,]+\.\d{2})")
TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9\+\-\.]*")


def _launch(pw):
    profile = BASE_DIR / ".browser_profile"
    profile.mkdir(exist_ok=True)
    return pw.chromium.launch_persistent_context(
        str(profile), headless=HEADLESS, locale="zh-CN",
        viewport={"width": 1440, "height": 900},
        args=["--disable-blink-features=AutomationControlled"],
    )


def _close_baxia(page):
    try:
        page.evaluate("() => document.querySelectorAll('.baxia-dialog-close').forEach(e => e.click())")
    except Exception:
        pass


def _wait_login(page, marker, timeout=300):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if marker in page.inner_text("body"):
                return True
        except Exception:
            pass
        time.sleep(2)
    return False


def _hit_test(btn, attempts=3):
    for _ in range(attempts):
        try:
            btn.click(timeout=3000)
            return True
        except Exception:
            time.sleep(0.8)
    return False


def _scroll_stable(page, sel, target=None, rounds=200):
    last, stable = -1, 0
    for _ in range(rounds):
        _close_baxia(page)
        n = page.eval_on_selector_all(sel, "els => els.length")
        if target and n >= target:
            return n
        stable = stable + 1 if n == last else 0
        last = n
        if stable >= 4:
            return n
        page.mouse.wheel(0, 1200)
        time.sleep(1.2)
    return last


def _extract(page):
    return page.eval_on_selector_all(
        "a.shop-item-card",
        """els => els.map(a => {
            const id = (a.href.split('id=')[1] || '').split('&')[0];
            const title = (a.innerText.split('\\n')[0] || '').trim();
            const ie = a.querySelector('[class*=int--]');
            const fe = a.querySelector('[class*=float--]');
            const price = ie ? (ie.innerText.trim() + (fe ? fe.innerText.trim() : '')) : '';
            return { id, title, price };
        })""",
    )


def scrape_taobao(base_dir, status_cb=None, target=None):
    products = []
    with sync_playwright() as pw:
        ctx = _launch(pw)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(TAOBAO_SHOP, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(3000)
        if "亲，请登录" in page.inner_text("body"):
            if status_cb:
                status_cb(0, 0, "请在打开的浏览器里登录淘宝（最多等 5 分钟）…")
            if not _wait_login(page, "退出"):
                raise RuntimeError("淘宝未登录，请登录后重试")
            page.goto(TAOBAO_SHOP, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)

        sel = "a.shop-item-card"
        page.wait_for_selector(sel, timeout=30000)
        _scroll_stable(page, sel, target=target)
        rows = _extract(page)

        for cat in TAOBAO_CATEGORIES:
            try:
                _close_baxia(page)
                btn = page.locator("button", has_text=cat).first
                if btn.count() == 0:
                    btn = page.get_by_text(cat, exact=True).first
                if not _hit_test(btn):
                    continue
                page.wait_for_timeout(2000)
                _close_baxia(page)
                if page.query_selector(sel):
                    _scroll_stable(page, sel)
                    rows.extend(_extract(page))
                if status_cb:
                    status_cb(len(rows), len(rows), f"已补充分类：{cat}")
            except Exception:
                continue

        seen = set()
        for r in rows:
            if not r.get("id") or r["id"] in seen:
                continue
            seen.add(r["id"])
            try:
                price = round(float(r["price"]), 2)
            except Exception:
                price = None
            products.append({"id": r["id"], "title": r["title"], "taobaoPrice": price,
                             "url": f"https://item.taobao.com/item.htm?id={r['id']}", "amazon": None})
        ctx.close()
    return products


def _query(title):
    toks = []
    for t in TOKEN_RE.findall(title or ""):
        t = t.strip(".-+")
        if len(t) < 2 or t.lower() in STOP:
            continue
        if t.lower() not in [x.lower() for x in toks]:
            toks.append(t)
    return " ".join(toks[:9])


def _money(text):
    if not text:
        return None, None
    m = MONEY_RE.search(text.replace("\u00a0", " "))
    if not m:
        return None, None
    cur = "CNY" if m.group(1) in ("CNY", "￥", "¥") else "USD"
    try:
        return round(float(m.group(2).replace(",", "")), 2), cur
    except ValueError:
        return None, None


def _set_china(page):
    try:
        page.goto(AMAZON_HOME, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(2000)
        body = page.inner_text("body")
        if "Deliver to" in body and "China" in body:
            return
        page.click("#nav-global-location-popover-link", timeout=8000)
        page.wait_for_selector("#GLUXCountryList", timeout=10000)
        page.select_option("#GLUXCountryList", label="China")
        page.wait_for_timeout(1500)
        if page.query_selector("#GLUXZipUpdateInput"):
            page.fill("#GLUXZipUpdateInput", AMAZON_ZIP)
            page.click("#GLUXZipUpdate")
            page.wait_for_timeout(1500)
        for s in ['button[name="glowDoneButton"]', ".a-popover-footer .a-button-input"]:
            el = page.query_selector(s)
            if el:
                el.click()
                break
        page.wait_for_timeout(1000)
    except Exception:
        pass


def _best(query, cards):
    q = {t.lower() for t in query.split()}
    best, score = None, 0.0
    for c in cards:
        toks = {t.lower() for t in TOKEN_RE.findall(c.get("title", ""))}
        if not c.get("asin") or not toks:
            continue
        s = len(toks & q) / max(len(q), 1)
        if s > score:
            best, score = c, s
    return best, score


def scrape_amazon(products, base_dir, on_item=None, status_cb=None):
    total = len(products)
    with sync_playwright() as pw:
        ctx = _launch(pw)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        _set_china(page)
        for i, item in enumerate(products, 1):
            query = _query(item.get("title", ""))
            res = {"status": "error", "query": query, "matchedTitle": "", "url": "", "asin": "",
                   "price": None, "currency": "USD", "feeCombined": None, "shipping": None,
                   "importFee": None, "total": None, "inStock": None, "shipsToChina": None,
                   "note": "", "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S")}
            try:
                if not query:
                    res.update(status="not_found", note="无法提取英文关键词")
                else:
                    page.goto(f"https://www.amazon.com/s?k={query.replace(' ', '+')}", wait_until="domcontentloaded", timeout=60000)
                    page.wait_for_timeout(2500)
                    if page.query_selector("form[action*='validateCaptcha']"):
                        if status_cb:
                            status_cb(i - 1, total, "亚马逊要验证码：请在浏览器里完成（等待 90 秒）…")
                        for _ in range(45):
                            time.sleep(2)
                            if not page.query_selector("form[action*='validateCaptcha']"):
                                break
                    cards = page.eval_on_selector_all(
                        "div[data-component-type='s-search-result']",
                        """els => els.slice(0, 12).map(el => ({
                            asin: el.getAttribute('data-asin'),
                            title: (el.querySelector('h2')?.innerText || '').trim(),
                            url: el.querySelector('a.a-link-normal[href*="/dp/"]')?.href || ''
                        }))""",
                    )
                    best, score = _best(query, cards)
                    if not cards:
                        res.update(status="error", note="搜索页无结果（可能被风控/需登录）")
                    elif not best or score < 0.15:
                        res.update(status="not_found", note=f"未找到可信匹配（相似度 {score:.2f}）")
                    else:
                        res.update(matchedTitle=best["title"], asin=best["asin"],
                                   url=f"https://www.amazon.com/dp/{best['asin']}")
                        page.goto(res["url"], wait_until="domcontentloaded", timeout=60000)
                        page.wait_for_timeout(3000)

                        sel = "#corePriceDisplay_desktop_feature_div, #corePrice_feature_div, #price"
                        ptext = page.eval_on_selector(sel, "el => el.innerText") if page.query_selector(sel) else ""
                        amount, cur = _money(ptext)
                        if amount is None:
                            for s in ["#corePrice_feature_div .a-offscreen", "#corePriceDisplay_desktop_feature_div .a-offscreen",
                                      "#priceblock_ourprice", "#price_inside_buybox", "#buybox"]:
                                el = page.query_selector(s)
                                if el:
                                    amount, cur = _money(el.inner_text())
                                    if amount is not None:
                                        break
                        res["price"], res["currency"] = amount, cur or "USD"

                        avail = page.eval_on_selector("#availability", "el => el.innerText") if page.query_selector("#availability") else ""
                        res["inStock"] = not any(k in avail.lower() for k in ["unavailable", "out of stock"])

                        body = page.inner_text("body")
                        low = body.lower()
                        res["shipsToChina"] = not any(k in low for k in [
                            "cannot be shipped to", "cannot ship to", "does not ship to",
                            "not available for delivery to", "无法配送至", "不能配送至"])

                        fm = FEE_CN_RE.search(body) or FEE_EN_RE.search(body)
                        fee = _money(fm.group(0))[0] if fm else None
                        res["feeCombined"] = fee
                        if page.query_selector("#importFees_feature_div"):
                            res["importFee"] = _money(page.inner_text("#importFees_feature_div"))[0]

                        if res["price"] is None:
                            blocked = "validateCaptcha" in page.url or "captcha" in low
                            res.update(status="error" if blocked else "unavailable",
                                       note="被亚马逊拦截/需验证" if blocked else "未显示价格（可能无货或不配送）")
                        else:
                            res["total"] = round(res["price"] + (fee or 0), 2)
                            res["status"] = "ok"
                            sym = "¥" if res["currency"] == "CNY" else "$"
                            res["note"] = f"商品 {sym}{res['price']:.2f}" + (
                                f" + 运费/进口税 {sym}{fee:.2f}" if fee is not None else " + 运费/进口税：未显示")
            except PWTimeout:
                res.update(status="error", note="页面加载超时")
            except Exception as exc:  # noqa: BLE001
                res.update(status="error", note=str(exc)[:160])

            if on_item:
                on_item(item["id"], res)
            if status_cb:
                status_cb(i, total, f"亚马逊 {i}/{total}：{(item.get('title') or '')[:16]}…")
            time.sleep(0.8)
        ctx.close()
