const state = { filter: "all", q: "", data: null, polling: null };
const $ = (s) => document.querySelector(s);
const listEl = $("#list"), emptyEl = $("#empty"), tpl = $("#row-tpl");

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cny = (v) => v == null || Number.isNaN(v) ? "—" : "¥" + Number(v).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = (v) => v == null || Number.isNaN(v) ? "" : "$" + Number(v).toFixed(2);

function matches(item) {
  const f = state.filter;
  if (f === "price" && !item.flags.price) return false;
  if (f === "ship" && !item.flags.ship) return false;
  if (f === "pending" && !item.flags.pending) return false;
  if (f === "compared" && item.amazon?.totalCny == null) return false;
  if (state.q) {
    const hay = (item.title || "") + " " + (item.amazon?.matchedTitle || "") + " " + (item.amazon?.query || "");
    if (!hay.toLowerCase().includes(state.q.toLowerCase())) return false;
  }
  return true;
}

function rowHtml(item) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  const amz = item.amazon || {}, flags = item.flags || {};
  if (flags.ship) node.classList.add("flag-ship");
  else if (flags.price) node.classList.add("flag-price");
  else if (flags.pending) node.classList.add("flag-pending");

  const tt = node.querySelector(".taobao-title");
  tt.textContent = item.title || "(无标题)"; tt.href = item.url || "#"; tt.title = item.title || "";
  node.querySelector(".taobao-price").textContent = cny(item.taobaoPrice);
  node.querySelector(".badge-id").textContent = "ID " + (item.id || "");

  const diffEl = node.querySelector(".diff");
  if (amz.totalCny != null && item.taobaoPrice != null) {
    const d = item.taobaoPrice - amz.totalCny;
    diffEl.textContent = d > 0 ? `淘宝贵 ${cny(d)}` : `淘宝便宜 ${cny(Math.abs(d))}`;
    diffEl.classList.add(d > 0 ? "pos" : "neg");
  } else { diffEl.textContent = "待比价"; diffEl.classList.add("na"); }

  const fl = node.querySelector(".flags");
  if (flags.price) { const t = document.createElement("span"); t.className = "tag warn"; t.textContent = "价格异常"; fl.appendChild(t); }
  if (flags.ship) { const t = document.createElement("span"); t.className = "tag danger"; t.textContent = amz.status === "unavailable" ? "无货" : "不支持发中国"; fl.appendChild(t); }

  const at = node.querySelector(".amazon-title");
  if (amz.matchedTitle) {
    at.textContent = amz.matchedTitle; at.href = amz.url || "#"; at.title = amz.matchedTitle; at.classList.add("clamp");
  } else {
    at.textContent = amz.status === "not_found" ? "亚马逊未找到匹配商品" : "尚未抓取亚马逊";
    at.removeAttribute("href"); at.style.color = "var(--muted)"; at.style.fontWeight = "400";
  }
  node.querySelector(".amazon-total").textContent = amz.totalCny != null ? cny(amz.totalCny) : "—";
  node.querySelector(".usd").textContent = amz.total != null ? (amz.currency === "CNY" ? "亚马逊人民币价" : `≈ ${usd(amz.total)}`) : "";

  const bd = [];
  if (amz.priceCny != null) bd.push(`商品 ${cny(amz.priceCny)}`);
  if (amz.feeCombinedCny != null) bd.push(`运费+进口税 ${cny(amz.feeCombinedCny)}`);
  else { if (amz.shippingCny != null) bd.push(`运费 ${cny(amz.shippingCny)}`); if (amz.importFeeCny != null) bd.push(`进口税 ${cny(amz.importFeeCny)}`); }
  node.querySelector(".breakdown").textContent = bd.length ? bd.join(" + ") : "";

  const rt = node.querySelector(".right-tags");
  const add = (cls, txt) => { const t = document.createElement("span"); t.className = "tag " + cls; t.textContent = txt; rt.appendChild(t); };
  if (amz.status === "ok") { add("ok", "可发中国"); if (amz.inStock === false) add("danger", "无货"); }
  else if (amz.status === "not_found") add("gray", "未匹配");
  else if (amz.status === "unavailable") add("danger", "无价格/无货");
  else if (amz.status === "error") add("gray", "抓取失败");

  node.querySelector(".note").textContent = amz.note || "";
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
  $("#subline").textContent = `${state.data?.shop?.name || ""} · 淘宝更新：${s.lastTaobaoUpdate || "未更新"} · 亚马逊更新：${s.lastAmazonUpdate || "未更新"}`;
  $("#rate").textContent = `汇率：1 USD ≈ ${s.rate ?? "—"} CNY`;
}

async function load() {
  if (window.__DATA__) {
    state.data = window.__DATA__;
    render();
    return;
  }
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
  if (!res.ok) { const j = await res.json().catch(() => ({})); alert(j.error || "启动失败"); return; }
  poll();
}

function poll() {
  if (state.polling) return;
  const bar = $("#progressbar"), fill = $("#progressfill"), txt = $("#progresstext");
  bar.classList.add("on"); setBusy(true);
  state.polling = setInterval(async () => {
    const st = await (await fetch("/api/status")).json();
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 8;
    fill.style.width = pct + "%";
    txt.textContent = `${st.message || ""} ${st.total ? `(${st.done}/${st.total})` : ""}`;
    if (!st.running) {
      clearInterval(state.polling); state.polling = null; setBusy(false);
      txt.textContent = st.error ? "更新失败：" + st.error : "更新完成";
      fill.style.width = "100%";
      await load();
      setTimeout(() => bar.classList.remove("on"), 1600);
    }
  }, 1200);
}

function setBusy(b) { ["#btn-taobao", "#btn-amazon", "#btn-all"].forEach((s) => { const el = $(s); if (el) el.disabled = b; }); }

const on = (sel, evt, fn) => { const el = $(sel); if (el) el.addEventListener(evt, fn); };
document.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => setFilter(b.dataset.filter)));
document.querySelectorAll(".kpi").forEach((b) => b.addEventListener("click", () => setFilter(b.dataset.filter)));
on("#search", "input", (e) => { state.q = e.target.value.trim(); render(); });
on("#btn-taobao", "click", () => startRefresh("taobao"));
on("#btn-amazon", "click", () => startRefresh("amazon"));
on("#btn-all", "click", () => startRefresh("all"));

load();
