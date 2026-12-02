"""一键启动：自动安装依赖、启动服务并打开浏览器。

用法：python start.py
"""

import importlib
import os
import subprocess
import sys
import threading
import webbrowser

os.chdir(os.path.dirname(os.path.abspath(__file__)))


def ensure(module, package):
    try:
        importlib.import_module(module)
    except ImportError:
        print(f"正在安装 {package} …")
        subprocess.check_call([sys.executable, "-m", "pip", "install", package])


ensure("flask", "flask")
ensure("playwright", "playwright")

try:
    subprocess.check_call(
        [sys.executable, "-m", "playwright", "install", "chromium"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
except Exception:
    print("Chromium 安装失败，请手动执行：python -m playwright install chromium")

PORT = int(os.environ.get("PORT", "5000"))
URL = f"http://127.0.0.1:{PORT}"
threading.Timer(1.5, lambda: webbrowser.open(URL)).start()

from app import app  # noqa: E402

print(f"服务已启动：{URL}（关闭此窗口即停止）")
app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)
