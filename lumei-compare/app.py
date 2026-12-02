import csv
import json
import os
import threading
import time
from pathlib import Path

from flask import Flask, jsonify, render_template, request

BASE = Path(__file__).resolve().parent
DATA_DIR = BASE / "data"
DATA_FILE = DATA_DIR / "products.json"
SEED_FILE = BASE / "seed.csv"

SHOP_URL = "https://lulu-lumei.taobao.com/"
RATE = float(os.environ.get("USD_CNY_RATE", "7.2"))

app = Flask(__name__, template_folder=str(BASE / "templates"), static_folder=str(BASE / "static"))

_lock = threading.Lock()
_job_lock = threading.Lock()

STATUS = {
    "running": False,
    "scope": "",
    "done": 0,
    "total": 0,
    "message": "就绪",
    "error": "",
}


def _empty_data():
    return {
        "shop": {"name": "LUMEI海外正品直邮8年老店", "url": SHOP_URL, "shopId": "65268834"},
        "lastTaobaoUpdate": "",
        "lastAmazonUpdate": "",
        "products": [],
    }


def _seed_from_csv():
    products = []
    if not SEED_FILE.exists():
        return products
    with SEED_FILE.open("r", encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            try:
                price = float(row.get("价格(元)") or 0)
            except ValueError:
                price = None
            products.append(
                {
                    "id": (row.get("商品ID") or "").strip(),
                    "title": (row.get("商品标题") or "").strip(),
                    "taobaoPrice": price,
                    "url": (row.get("商品链接") or "").strip(),
                    "amazon": None,
                }
            )
    return products


def load_data():
    with _lock:
        if not DATA_FILE.exists():
            data = _empty_data()
            data["products"] = _seed_from_csv()
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            DATA_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
            return data
        return json.loads(DATA_FILE.read_text(encoding="utf-8"))


def save_data(data):
    with _lock:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = DATA_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(DATA_FILE)


def flags_for(item):
    amz = item.get("amazon") or {}
    total = amz.get("totalCny")
    taobao = item.get("taobaoPrice")
    price_flag = False
    diff = None
    if total is not None and taobao is not None:
        diff = round(taobao - total, 2)
        # 差价小于 50 元，或亚马逊更贵 => 标记价格异常
        price_flag = diff < 50
    ship_flag = amz.get("shipsToChina") is False
    if amz.get("status") == "unavailable":
        ship_flag = True
    pending = total is None
    return {"price": price_flag, "ship": ship_flag, "diff": diff, "pending": pending}


def api_payload():
    data = load_data()
    items = []
    for p in data["products"]:
        item = dict(p)
        amz = dict(item.get("amazon") or {}) or None
        if amz:
            cur = amz.get("currency") or "USD"

            def conv(v):
                if v is None:
                    return None
                return round(v if cur == "CNY" else v * RATE, 2)

            amz["totalCny"] = conv(amz.get("total"))
            amz["priceCny"] = conv(amz.get("price"))
            amz["shippingCny"] = conv(amz.get("shipping"))
            amz["importFeeCny"] = conv(amz.get("importFee"))
            amz["feeCombinedCny"] = conv(amz.get("feeCombined"))
        item["amazon"] = amz
        item["flags"] = flags_for(item)
        items.append(item)
    summary = {
        "total": len(items),
        "compared": sum(1 for i in items if (i.get("amazon") or {}).get("totalCny") is not None),
        "priceAbnormal": sum(1 for i in items if i["flags"]["price"]),
        "notShippable": sum(1 for i in items if i["flags"]["ship"]),
        "lastTaobaoUpdate": data.get("lastTaobaoUpdate", ""),
        "lastAmazonUpdate": data.get("lastAmazonUpdate", ""),
        "rate": RATE,
    }
    return {"shop": data.get("shop", {}), "summary": summary, "products": items}


def _run_job(scope):
    global STATUS
    try:
        import scrapers  # 延迟导入，未安装 playwright 时不影响页面浏览

        if scope in ("taobao", "all"):
            STATUS.update({"message": "正在抓取淘宝店铺商品…", "done": 0, "total": 0})
            products = scrapers.scrape_taobao(BASE, status_cb=_status_cb)
            data = load_data()
            old = {p["id"]: p for p in data["products"]}
            merged = []
            for p in products:
                prev = old.get(p["id"])
                p["amazon"] = prev.get("amazon") if prev else None
                merged.append(p)
            data["products"] = merged
            data["lastTaobaoUpdate"] = time.strftime("%Y-%m-%d %H:%M:%S")
            save_data(data)

        if scope in ("amazon", "all"):
            data = load_data()
            targets = data["products"]
            STATUS.update(
                {"message": "正在匹配亚马逊商品并读取含税运费总价…", "done": 0, "total": len(targets)}
            )

            def save_one(pid, amazon):
                d = load_data()
                for p in d["products"]:
                    if p["id"] == pid:
                        p["amazon"] = amazon
                        break
                d["lastAmazonUpdate"] = time.strftime("%Y-%m-%d %H:%M:%S")
                save_data(d)

            def progress(i, n, msg):
                _status_cb(i, n, msg)

            scrapers.scrape_amazon(targets, BASE, on_item=save_one, status_cb=progress)
            d = load_data()
            d["lastAmazonUpdate"] = time.strftime("%Y-%m-%d %H:%M:%S")
            save_data(d)

        STATUS.update({"message": "更新完成", "running": False})
    except Exception as exc:  # noqa: BLE001
        STATUS.update({"message": "更新失败：" + str(exc), "error": str(exc), "running": False})
    finally:
        STATUS["running"] = False


def _status_cb(done, total, message):
    STATUS.update({"done": done, "total": total, "message": message})


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/products")
def api_products():
    return jsonify(api_payload())


@app.post("/api/refresh/<scope>")
def api_refresh(scope):
    if scope not in ("taobao", "amazon", "all"):
        return jsonify({"ok": False, "error": "scope 参数非法"}), 400
    with _job_lock:
        if STATUS["running"]:
            return jsonify({"ok": False, "error": "已有更新任务在运行", "status": STATUS}), 409
        STATUS.update(
            {"running": True, "scope": scope, "done": 0, "total": 0, "error": "", "message": "任务已启动"}
        )
        t = threading.Thread(target=_run_job, args=(scope,), daemon=True)
        t.start()
    return jsonify({"ok": True, "status": STATUS})


@app.get("/api/status")
def api_status():
    return jsonify(STATUS)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    host = os.environ.get("HOST", "127.0.0.1")
    app.run(host=host, port=port, debug=False, threaded=True)
