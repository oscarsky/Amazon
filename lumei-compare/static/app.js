const state = {
  filter: "all",
  q: "",
  data: null,
  polling: null,
};

const $ = (sel) => document.querySelector(sel);
const listEl = $("#list");
const emptyEl = $("#empty");
const tpl = $("#row-tpl");

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cny(v) {
  if (v == null || Number.isNaN(v)) return "—";
  return "¥" + Number(v).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function usd(v) {
  if (v == null || Number.isNaN(v)) return "";
  return "$" + Number(v).toFixed(2);
}

function matches(item) {
  const f = state.filter;
  if (f === "price" && !item.flags.price) return false;
  if (f === "ship" && !item.flags.ship) return false;
  if (f === "pending" && !item.flags.pending) return false;
  if (f === "compared" && (item.amazon?.totalCny == null)) return false;
  if (state.q) {
    const hay = (item.title || "") + " " + (item.amazon?.matchedTitle || "") + " " + (item.amazon?.query || "");
    if (!hay.toLowerCase().includes(state.q.toLowerCase())) return false;
  }
  return true;
}

function rowHtml(item) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  const amz = item.amazon || {};
  const flags = item.flags || {};

  if (flags.ship) node.classList.add("flag-ship");
  else if (flags.price) node.classList.add("flag-price");
  else if (flags.pending) node.classList.add("flag-pending");

  const taobaoTitle = node.querySelector(".taobao-title");
  taobaoTitle.textContent = item.title || "(无标题)";
  taobaoTitle.href = item.url || "#";
  taobaoTitle.title = item.title || "";
  node.querySelector(".taobao-price").textContent = cny(item.taobaoPrice);
  node.querySelector(".badge-id").textContent = "ID " + (item.id || "");

  // 中间差价
  const diffEl = node.querySelector(".diff");
  if (amz.totalCny != null && item.taobaoPrice != null) {
    const d = item.taobaoPrice - amz.totalCny;
    diffEl.textContent = d > 0 ? `淘宝贵 ${cny(d)}` : `淘宝便宜 ${cny(Math.abs(d))}`;
    diffEl.classList.add(d > 0 ? "pos" : "neg");
  } else {
    diffEl.textContent = "待比价";
    diffEl.classList.add("na");
  }

  // 标记
  const flagsEl = node.querySelector(".flags");
  if (flags.price) {
    const t = document.createElement("span");
    t.className = "tag warn";
    t.textContent = "价格异常";
    flagsEl.appendChild(t);
  }
  if (flags.ship) {
    const t = document.createElement("span");
    t.className = "tag danger";
    t.textContent = amz.status === "unavailable" ? "无货" : "不支持发中国";
    flagsEl.appendChild(t);
  }

  // 右侧亚马逊
  const amzTitle = node.querySelector(".amazon-title");
  if (amz.matchedTitle) {
    amzTitle.textContent = amz.matchedTitle;
    amzTitle.href = amz.url || "#";
    amzTitle.title = amz.matchedTitle;
    amzTitle.classList.add("clamp");
  } else {
    amzTitle.textContent = amz.status === "not_found" ? "亚马逊未找到匹配商品" : "尚未抓取亚马逊";
    amzTitle.removeAttribute("href");
    amzTitle.style.color = "var(--muted)";
    amzTitle.style.fontWeight = "400";
  }

  node.querySelector(".amazon-total").textContent = amz.totalCny != null ? cny(amz.totalCny) : "—";
  node.querySelector(".usd").textContent =
    amz.total != null ? (amz.currency === "CNY" ? "亚马逊人民币价" : `≈ ${usd(amz.total)}`) : "";

  const bd = [];
  if (amz.priceCny != null) bd.push(`商品 ${cny(amz.priceCny)}`);
  if (amz.feeCombinedCny != null) {
    bd.push(`运费+进口税 ${cny(amz.feeCombinedCny)}`);
  } else {
    if (amz.shippingCny != null) bd.push(`运费 ${cny(amz.shippingCny)}`);
    if (amz.importFeeCny != null) bd.push(`进口税 ${cny(amz.importFeeCny)}`);
  }
  node.querySelector(".breakdown").textContent = bd.length ? bd.join(" + ") : "";

  const rtags = node.querySelector(".right-tags");
  if (amz.status === "ok") {
    const ok = document.createElement("span");
    ok.className = "tag ok";
    ok.textContent = "可发中国";
    rtags.appendChild(ok);
    if (amz.inStock === false) {
      const t = document.createElement("span");
      t.className = "tag danger";
      t.textContent = "无货";
      rtags.appendChild(t);
    }
  } else if (amz.status === "not_found") {
    const t = document.createElement("span");
    t.className = "tag gray";
    t.textContent = "未匹配";
    rtags.appendChild(t);
  } else if (amz.status === "unavailable") {
    const t = document.createElement("span");
    t.className = "tag danger";
    t.textContent = "无价格/无货";
    rtags.appendChild(t);
  } else if (amz.status === "error") {
    const t = document.createElement("span");
    t.className = "tag gray";
    t.textContent = "抓取失败";
    rtags.appendChild(t);
  }

  node.querySelector(".note").textContent = amz.note || "";
  node.querySelector(".left-tags").textContent = "";
  return node;
}

function render() {
  const items = (state.data?.products || []).filter(matches);
  listEl.innerHTML = "";
  const frag = document.createDocumentFragment();
  items.forEach((it) => frag.appendChild(rowHtml(it)));
  listEl.appendChild(frag);
  emptyEl.hidden = items.length > 0;

  const s = state.data?.summary || {};
  $("#kpi-total").textContent = s.total ?? 0;
  $("#kpi-compared").textContent = s.compared ?? 0;
  $("#kpi-price").textContent = s.priceAbnormal ?? 0;
  $("#kpi-ship").textContent = s.notShippable ?? 0;
  $("#subline").textContent =
    `${state.data?.shop?.name || ""} · 淘宝更新：${s.lastTaobaoUpdate || "未更新"} · 亚马逊更新：${s.lastAmazonUpdate || "未更新"}`;
  $("#rate").textContent = `汇率：1 USD ≈ ${s.rate ?? "—"} CNY`;
}

async function load() {
  const res = await fetch("/api/products");
  state.data = await res.json();
  render();
}

function setFilter(f) {
  state.filter = f;
  document.querySelectorAll(".chip").forEach((b) => b.classList.toggle("active", b.dataset.filter === f));
  document.querySelectorAll(".kpi").forEach((b) => b.classList.toggle("active", b.dataset.filter === f));
  render();
}

async function startRefresh(scope) {
  const res = await fetch(`/api/refresh/${scope}`, { method: "POST" });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    alert(j.error || "启动失败");
    return;
  }
  poll();
}

function poll() {
  if (state.polling) return;
  const bar = $("#progressbar");
  const fill = $("#progressfill");
  const txt = $("#progresstext");
  bar.classList.add("on");
  setBusy(true);

  state.polling = setInterval(async () => {
    const st = await (await fetch("/api/status")).json();
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 8;
    fill.style.width = pct + "%";
    txt.textContent = `${st.message || ""} ${st.total ? `(${st.done}/${st.total})` : ""}`;
    if (!st.running) {
      clearInterval(state.polling);
      state.polling = null;
      setBusy(false);
      txt.textContent = st.error ? "更新失败：" + st.error : "更新完成";
      fill.style.width = "100%";
      await load();
      setTimeout(() => bar.classList.remove("on"), 1600);
    }
  }, 1200);
}

function setBusy(busy) {
  ["#btn-taobao", "#btn-amazon", "#btn-all"].forEach((s) => ($(s).disabled = busy));
}

document.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => setFilter(b.dataset.filter)));
document.querySelectorAll(".kpi").forEach((b) =>
  b.addEventListener("click", () => {
    const f = b.dataset.filter;
    setFilter(f === "compared" ? "compared" : f);
  })
);
$("#search").addEventListener("input", (e) => {
  state.q = e.target.value.trim();
  render();
});
$("#btn-taobao").addEventListener("click", () => startRefresh("taobao"));
$("#btn-amazon").addEventListener("click", () => startRefresh("amazon"));
$("#btn-all").addEventListener("click", () => startRefresh("all"));

load();
