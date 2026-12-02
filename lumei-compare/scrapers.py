"""淘宝店铺 + 亚马逊美国站抓取（Playwright，免费方案，需要在本机第一次登录）。

安装：
    pip install -r requirements.txt
    playwright install chromium

运行 app.py 后，点击页面上的“更新淘宝/更新亚马逊”：
  - 会弹出一个真实的 Chromium 浏览器窗口（使用 .browser_profile 里的持久化登录态）；
  - 第一次需要你在窗口里手动登录淘宝 / 亚马逊；
  - 抓取过程中请不要关闭该窗口。
"""

import os
import re
import time
from pathlib import Path

from playwright.sync_api import TimeoutError as PWTimeout
from playwright.sync_api import sync_playwright

HEADLESS = os.environ.get("HEADLESS", "0") == "1"
TAOBAO_SHOP = "https://lulu-lumei.taobao.com/"
TAOBAO_CATEGORIES = [
    "婴儿孕妇",
    "家居厨卫",
    "营养保健/零食",
    "美容个护",
    "3C电子类",
    "健康运动",
    "车载户外",
    "宠物用品",
    "工艺玩具",
]
AMAZON_HOME = "https://www.amazon.com/"
AMAZON_ZIP = os.environ.get("AMAZON_CN_ZIP", "200000")  # 上海，用于估算配送中国的总价

STOP = {
    "the", "and", "for", "with", "us", "usa", "import", "imported", "direct", "mail",
    "new", "original", "official", "pack", "set", "pcs", "piece", "oz", "ml", "cm",
    "inch", "size", "color", "white", "black", "grey", "gray", "red", "blue",
}

MONEY_RE = re.compile(r"(CNY|US\$|\$|￥|¥)\s*([\d,]+(?:\.\d{1,2})?)")
FEE_CN_RE = re.compile(r"(?:配送和进口费用总计为|配送和进口费用合计为|进口费用)[^0-9]{0,12}(CNY|US\$|\$)\s*([\d,]+\.\d{2})")
FEE_EN_RE = re.compile(r"(?:Total including delivery and import fees|Import Fees Deposit)[^0-9]{0,60}(CNY|US\$|\$)\s*([\d,]+\.\d{2})")
TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9\+\-\.]*")


BASE_DIR = Path(__file__).resolve().parent


def _launch(playwright):
    profile = BASE_DIR / ".browser_profile"
    profile.mkdir(exist_ok=True)
    return playwright.chromium.launch_persistent_context(
        str(profile),
        headless=HEADLESS,
        locale="zh-CN",
        viewport={"width": 1440, "height": 900},
        args=["--disable-blink-features=AutomationControlled"],
    )


def _close_baxia(page):
    """淘宝偶尔弹出的登录/风控弹窗，能关就关，关不掉也不阻塞。"""
    try:
        page.evaluate(
            "() => { document.querySelectorAll('.baxia-dialog-close').forEach(e => e.click()); }"
        )
    except Exception:
        pass


def _wait_login(page, logged_in_text, timeout=300):
    """等待用户在打开的浏览器里完成登录。"""
    end = time.time() + timeout
    while time.time() < end:
        try:
            body = page.inner_text("body")
        except Exception:
            body = ""
        if logged_in_text in body:
            return True
        time.sleep(2)
    return False


def _scroll_until_stable(page, card_sel, max_rounds=200, target=None):
    last = -1
    stable = 0
    for _ in range(max_rounds):
        _close_baxia(page)
        count = page.eval_on_selector_all(card_sel, "els => els.length")
        if target and count >= target:
            return count
        if count == last:
            stable += 1
        else:
            stable = 0
            last = count
        if stable >= 4:
            return count
        page.mouse.wheel(0, 1200)
        time.sleep(1.2)
    return last


def _extract_cards(page):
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
                status_cb(0, 0, "请在打开的浏览器中登录淘宝（最多等待 5 分钟）…")
            if not _wait_login(page, "退出"):
                raise RuntimeError("淘宝未登录：请在浏览器窗口里扫码/登录后重试")
            page.goto(TAOBAO_SHOP, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)

        card_sel = "a.shop-item-card"
        page.wait_for_selector(card_sel, timeout=30000)

        count = _scroll_until_stable(page, card_sel, target=target)
        if status_cb:
            status_cb(count, count, f"已加载 {count} 个商品，正在补充分类…")

        rows = _extract_cards(page)

        # 店铺首页分页有时会被登录弹窗打断，逐个分类再抓一遍用于补齐
        for cat in TAOBAO_CATEGORIES:
            try:
                _close_baxia(page)
                btn = page.locator("button", has_text=cat).first
                if btn.count() == 0:
                    btn = page.get_by_text(cat, exact=True).first
                btn.click(timeout=4000)
                page.wait_for_timeout(2000)
                _close_baxia(page)
                if page.query_selector(card_sel):
                    _scroll_until_stable(page, card_sel)
                    rows.extend(_extract_cards(page))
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
            products.append(
                {
                    "id": r["id"],
                    "title": r["title"],
                    "taobaoPrice": price,
                    "url": f"https://item.taobao.com/item.htm?id={r['id']}",
                    "amazon": None,
                }
            )
        ctx.close()
    return products


def _build_query(title):
    tokens = []
    for t in TOKEN_RE.findall(title or ""):
        t = t.strip(".-+")
        if len(t) < 2:
            continue
        if t.lower() in STOP:
            continue
        if t.lower() not in [x.lower() for x in tokens]:
            tokens.append(t)
    return " ".join(tokens[:9])


def _money(text):
    """返回 (金额, 币种) 或 (None, None)。"""
    if not text:
        return None, None
    text = text.replace("\u00a0", " ")
    m = MONEY_RE.search(text)
    if not m:
        return None, None
    cur = "CNY" if m.group(1) in ("CNY", "￥", "¥") else "USD"
    try:
        return round(float(m.group(2).replace(",", "")), 2), cur
    except ValueError:
        return None, None


def _set_china_location(page):
    """把亚马逊配送地址切换为中国（用于显示运费 + 进口税）。"""
    try:
        page.goto(AMAZON_HOME, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(2000)
        body = page.inner_text("body")
        if "China" in body and "Deliver to" in body:
            return
        page.click("#nav-global-location-popover-link", timeout=8000)
        page.wait_for_selector("#GLUXCountryList", timeout=10000)
        page.select_option("#GLUXCountryList", label="China")
        page.wait_for_timeout(1500)
        if page.query_selector("#GLUXZipUpdateInput"):
            page.fill("#GLUXZipUpdateInput", AMAZON_ZIP)
            page.click("#GLUXZipUpdate")
            page.wait_for_timeout(1500)
        for sel in ['button[name="glowDoneButton"]', ".a-popover-footer .a-button-input"]:
            el = page.query_selector(sel)
            if el:
                el.click()
                break
        page.wait_for_timeout(1500)
    except Exception:
        pass


def _pick_result(page, query_tokens, candidates):
    best = None
    best_score = 0.0
    for c in candidates:
        if not c.get("asin"):
            continue
        title_tokens = {t.lower() for t in TOKEN_RE.findall(c.get("title", ""))}
        if not title_tokens:
            continue
        score = len(title_tokens & query_tokens) / max(len(query_tokens), 1)
        if score > best_score:
            best_score = score
            best = c
    return best, best_score


def scrape_amazon(products, base_dir, on_item=None, status_cb=None):
    total = len(products)
    with sync_playwright() as pw:
        ctx = _launch(pw)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        _set_china_location(page)

        for idx, item in enumerate(products, start=1):
            title = item.get("title") or ""
            query = _build_query(title)
            result = {
                "status": "error",
                "query": query,
                "matchedTitle": "",
                "url": "",
                "asin": "",
                "price": None,
                "currency": "USD",
                "feeCombined": None,
                "shipping": None,
                "importFee": None,
                "total": None,
                "inStock": None,
                "shipsToChina": None,
                "note": "",
                "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            }
            try:
                if not query:
                    result.update(status="not_found", note="无法从商品名提取英文关键词")
                else:
                    page.goto(
                        f"https://www.amazon.com/s?k={query.replace(' ', '+')}",
                        wait_until="domcontentloaded",
                        timeout=60000,
                    )
                    page.wait_for_timeout(2500)
                    if page.query_selector("form[action*='validateCaptcha']") or "Robot Check" in page.title():
                        if status_cb:
                            status_cb(idx - 1, total, "触发亚马逊验证码：请在浏览器里完成验证，等待 90 秒…")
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
                    query_tokens = {t.lower() for t in query.split()}
                    best, score = _pick_result(page, query_tokens, cards)
                    if not cards:
                        result.update(
                            status="error",
                            note="亚马逊搜索页未返回结果（可能被风控或需要登录/验证）",
                        )
                    elif not best or score < 0.15:
                        result.update(
                            status="not_found",
                            note=f"未找到可信匹配（最高相似度 {score:.2f}）",
                        )
                    else:
                        result.update(
                            matchedTitle=best["title"],
                            asin=best["asin"],
                            url=f"https://www.amazon.com/dp/{best['asin']}",
                        )
                        page.goto(result["url"], wait_until="domcontentloaded", timeout=60000)
                        page.wait_for_timeout(2500)

                        price_sel = "#corePriceDisplay_desktop_feature_div, #corePrice_feature_div, #price"
                        price_text = page.eval_on_selector(price_sel, "el => el.innerText") if page.query_selector(price_sel) else ""
                        amount, cur = _money(price_text)
                        if amount is None:
                            for sel in [
                                "#corePrice_feature_div .a-offscreen",
                                "#corePriceDisplay_desktop_feature_div .a-offscreen",
                                "#priceblock_ourprice",
                                "#price_inside_buybox",
                                "#buybox",
                            ]:
                                el = page.query_selector(sel)
                                if el:
                                    amount, cur = _money(el.inner_text())
                                    if amount is not None:
                                        break
                        result["price"] = amount
                        result["currency"] = cur or "USD"

                        avail = page.eval_on_selector("#availability", "el => el.innerText") if page.query_selector("#availability") else ""
                        out = any(k in avail.lower() for k in ["unavailable", "out of stock", "currently unavailable"])
                        result["inStock"] = not out

                        body = page.inner_text("body")
                        low = body.lower()
                        cannot = any(
                            k in low
                            for k in [
                                "cannot be shipped to",
                                "cannot ship to",
                                "does not ship to",
                                "not available for delivery to",
                                "we're sorry. this item can't be shipped to",
                                "无法配送至",
                                "不能配送至",
                            ]
                        )
                        result["shipsToChina"] = not cannot

                        # 亚马逊中国地址页面会直接给出“配送和进口费用总计”
                        fee_value = None
                        fm = FEE_CN_RE.search(body) or FEE_EN_RE.search(body)
                        if fm:
                            fee_value, _ = _money(fm.group(0))
                        result["feeCombined"] = fee_value

                        ship_text = ""
                        for sel in ["#deliveryBlockMessage", "#mir-layout-DELIVERY_BLOCK"]:
                            el = page.query_selector(sel)
                            if el:
                                ship_text = el.inner_text()
                                break
                        if "free" in ship_text.lower() or "免费" in ship_text:
                            result["shipping"] = 0.0
                        else:
                            result["shipping"] = None

                        imp_el = page.query_selector("#importFees_feature_div")
                        if imp_el:
                            imp_amount, _ = _money(imp_el.inner_text())
                            result["importFee"] = imp_amount

                        if result["price"] is None:
                            blocked = (
                                "validateCaptcha" in page.url
                                or "Robot Check" in page.title()
                                or "验证" in body
                                or "captcha" in low
                            )
                            if blocked:
                                result.update(status="error", note="亚马逊触发了验证码/风控，请重试")
                            else:
                                result.update(status="unavailable", note="页面未显示价格（可能无货或不配送）")
                        else:
                            fee = fee_value if fee_value is not None else 0.0
                            result["total"] = round(result["price"] + fee, 2)
                            result["status"] = "ok"
                            if result["currency"] == "CNY":
                                bits = [f"商品 ¥{result['price']:.2f}"]
                                bits.append(f"运费+进口税 ¥{fee:.2f}" if fee_value is not None else "运费+进口税：页面未显示")
                            else:
                                bits = [f"商品 ${result['price']:.2f}"]
                                bits.append(f"运费+进口税 ${fee:.2f}" if fee_value is not None else "运费+进口税：页面未显示")
                            result["note"] = " + ".join(bits)
            except PWTimeout:
                result.update(status="error", note="页面加载超时")
            except Exception as exc:  # noqa: BLE001
                result.update(status="error", note=str(exc)[:200])

            if on_item:
                on_item(item["id"], result)
            if status_cb:
                status_cb(idx, total, f"亚马逊进度 {idx}/{total}：{(item.get('title') or '')[:18]}…")
            time.sleep(0.8)

        ctx.close()
