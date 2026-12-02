"""把当前 data/products.json 打包成单文件静态看板（用于发布公网链接）。"""

import json
import re
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
html = (BASE / "templates/index.html").read_text(encoding="utf-8")
css = (BASE / "static/style.css").read_text(encoding="utf-8")
js = (BASE / "static/app.js").read_text(encoding="utf-8")
data = json.loads((BASE / "data/products.json").read_text(encoding="utf-8"))

html = re.sub(r'\s*<link rel="stylesheet" href="/static/style.css" />', f"<style>\n{css}\n</style>", html)
html = html.replace(
    """    <div class="actions">
      <button class="btn" id="btn-taobao">更新淘宝商品</button>
      <button class="btn" id="btn-amazon">更新亚马逊价格</button>
      <button class="btn primary" id="btn-all">全部更新</button>
    </div>""",
    """    <div class="actions"><span class="static-note">数据来源：卖家后台商品导出 · 亚马逊比价待抓取</span></div>""",
)
html = html.replace("</head>", "  <style>.static-note{font-size:12px;color:#6b7280;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:999px;padding:7px 14px}</style>\n</head>")
html = html.replace(
    '  <script src="/static/app.js"></script>',
    "  <script>window.__DATA__ = " + json.dumps(data, ensure_ascii=False) + ";</script>\n  <script>\n" + js + "\n</script>",
)
# 静态页没有后端任务，隐藏进度条
html = html.replace('<div class="progressbar" id="progressbar">', '<div class="progressbar" id="progressbar" style="display:none!important">')

out = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/deploy-public")
out.mkdir(parents=True, exist_ok=True)
(out / "index.html").write_text(html, encoding="utf-8")
print(out / "index.html", (out / "index.html").stat().st_size)
