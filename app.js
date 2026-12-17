/* YumFit Kitchen POS
 *
 * Every sale is written to this phone first, then sent to Supabase. If the signal
 * drops, sales wait in the "outbox" and go up when it returns.
 */
(() => {
"use strict";

const CFG = window.YUMFIT_CONFIG || {};
const LIVE = Boolean(CFG.supabaseUrl && CFG.supabaseKey);
const POLL_MS = 5000;
const PAY = { cash: "Cash", card: "Card", qr: "QR" };

// ------------------------------------------------------------------ helpers

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const round2 = (n) => Math.round(n * 100) / 100;
const money = (n) => "Rs " + Number(n).toLocaleString("en-LK",
  Number.isInteger(Number(n)) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clock = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Colombo" });

// The trading day runs 4 AM to 4 AM Sri Lanka time. Same sum as business_date in supabase.sql.
const businessDay = (when = Date.now()) => new Date(new Date(when).getTime() + 90 * 60000).toISOString().slice(0, 10);
const dayName = (day) => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" });
const soldAt = (iso) => `${new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Colombo" })}, ${clock(iso)}`;

// Practice and live data never share a key, so practice sales cannot leak into the database.
const LS = {
  key: (k) => `yumfit.${LIVE ? "live" : "practice"}.${k}`,
  get(k, fallback) {
    try { return JSON.parse(localStorage.getItem(this.key(k))) ?? fallback; } catch { return fallback; }
  },
  set(k, v) { localStorage.setItem(this.key(k), JSON.stringify(v)); },
  del(k) { localStorage.removeItem(this.key(k)); },
};
const cacheSet = (k, v) => { try { LS.set(k, v); } catch { /* a missing cache is only slower */ } };

const ICON = {
  sell: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  orders: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>',
  sales: '<path d="M4 20h16M7 16v-5M12 16V6M17 16V9"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-5 4-7 8-7s7 2 8 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`;

// ------------------------------------------------------------------ state

const PRACTICE_MENU = [
  ["Chicken Caesar Salad", "Salad", "caesar-salad"], ["Chipotle Chicken Wrap", "Wraps", "chipotle-wrap"],
  ["Tandoori Paneer & Mint Wrap", "Wraps", "paneer-wrap"],
  ["California Chicken & Avocado Sourdough", "Sourdough", "california-sourdough"],
  ["Greek Chicken Rice Bowl", "Signature Bowls", "greek-bowl"], ["Mexican Chipotle Chicken Bowl", "Signature Bowls", "mexican-bowl"],
  ["Hawaiian Mango Prawn Bowl", "Signature Bowls", "mango-prawn-bowl"], ["Dark Chocolate Fudge Brownie", "Dessert", "fudge-brownie"],
].map(([name, category, img], i) => ({ id: img, name, description: "", category, price: null,
  image: `img/${img}.webp`, available: true, archived: false, sort: (i + 1) * 10 }));

const S = {
  tab: "sell",
  me: LS.get("me", null),                 // { user_id, name, role }
  code: LS.get("code", LIVE ? null : "A"), // this phone's letter
  products: LS.get("products", LIVE ? [] : PRACTICE_MENU),
  day: businessDay(),
  orders: new Map(),                      // today's orders as the database last told us
  loaded: !LIVE,                          // have we had a full answer since opening?
  lastSync: LS.get("lastSync", null),
  online: true,
  problem: "",                            // a sync problem that is not simply "no signal"
  cart: LS.get("cart", {}),               // product id -> quantity
  note: "",
  pay: "cash",
  tendered: "",
  ordersView: "open",
  salesDay: null,                         // null = today
  history: null,                          // { day, orders } for a past day
  historyError: "",
};
{
  const saved = LS.get("orders", null);
  if (saved?.day === S.day) S.orders = new Map(saved.list.map((o) => [o.id, o]));
}
const isOwner = () => S.me?.role === "owner";
const product = (id) => S.products.find((p) => p.id === id);
const menu = () => S.products.filter((p) => !p.archived).sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));

// ------------------------------------------------------------------ database

const secretKey = (() => {
  const k = CFG.supabaseKey || "";
  if (k.startsWith("sb_secret_")) return true;
  try { return JSON.parse(atob(k.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role === "service_role"; } catch { return false; }
})();

// Give up on a stuck connection after 12 seconds so the outbox can try again.
const fetchWithLimit = (url, opts = {}) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  opts.signal?.addEventListener("abort", () => ctl.abort());
  return fetch(url, { ...opts, signal: ctl.signal }).finally(() => clearTimeout(timer));
};
let sb = null;
let configProblem = "";
if (LIVE) {
  if (secretKey) configProblem = "config.js contains the secret key. Replace it with the publishable key, then delete that secret key in Supabase, because anyone who opened this site could have copied it.";
  else {
    try { sb = window.supabase.createClient(new URL(CFG.supabaseUrl.trim()).origin, CFG.supabaseKey.trim(), { global: { fetch: fetchWithLimit } }); }
    catch (e) { configProblem = `The Supabase address in config.js is not valid (${e.message}).`; }
  }
}

class DbError extends Error {
  constructor(error, status) {
    super(error?.message || "Unknown error");
    this.offline = !status;
    this.signedOut = status === 401;
    // Worth trying again by itself: no signal, login refresh, server busy.
    this.temporary = this.offline || this.signedOut || status === 408 || status === 429 || status >= 500;
    this.notSetUp = ["PGRST202", "PGRST205", "42P01"].includes(error?.code);
  }
}
async function db(query) {
  const { data, error, status } = await query;
  if (error) throw new DbError(error, status);
  return data;
}
const ORDER_COLS = "id,number,status,payment_method,total,tendered,note,staff_name,voided_by,created_at,updated_at,order_items(product_id,name,unit_price,qty)";

async function fetchOrders(day, sinceMs) {
  const all = [];
  for (let from = 0; ; from += 500) {
    let q = sb.from("orders").select(ORDER_COLS).eq("business_date", day);
    if (sinceMs) q = q.gte("updated_at", new Date(sinceMs).toISOString());
    const page = await db(q.order("updated_at").order("id").range(from, from + 499));
    all.push(...page);
    if (page.length < 500) return all;
  }
}

// ------------------------------------------------------------------ outbox

// Always re-read from storage so a second tab on the same phone is not overwritten.
const outbox = {
  all: () => LS.get("outbox", []),
  add(op) { LS.set("outbox", [...this.all(), { key: crypto.randomUUID(), ...op }]); },
  done(key) { LS.set("outbox", this.all().filter((o) => o.key !== key)); },
  fail(key, error) { LS.set("outbox", this.all().map((o) => (o.key === key ? { ...o, error } : o))); },
  retry() { LS.set("outbox", this.all().map(({ error, ...o }) => o)); },
};

function applyOp(map, op) {
  if (op.type === "order") {
    if (!map.has(op.order.id)) map.set(op.order.id, { ...op.order, unsaved: true });
  } else {
    const o = map.get(op.orderId);
    if (o && o.status !== "void") map.set(o.id, { ...o, status: op.status });
  }
}
/** Today's orders: what the database has plus what this phone has not sent yet. */
function todaysOrders() {
  const map = new Map(S.orders);
  for (const op of outbox.all()) {
    if (op.type === "order" && businessDay(op.order.created_at) !== S.day) continue;
    applyOp(map, op);
  }
  return [...map.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
}

async function sendOutbox() {
  const stuck = new Set();
  for (const op of outbox.all()) {
    const orderId = op.type === "order" ? op.order.id : op.orderId;
    if (op.error || stuck.has(orderId)) { stuck.add(orderId); continue; }
    try {
      if (LIVE) {
        if (op.type === "order") op.order.number = await db(sb.rpc("save_order", { p: op.order }));
        else await db(sb.rpc("set_order_status", { p_id: op.orderId, p_status: op.status }));
      }
    } catch (e) {
      if (e.temporary) throw e;
      outbox.fail(op.key, e.message);
      stuck.add(orderId);
      continue;
    }
    if (op.type !== "order" || businessDay(op.order.created_at) === S.day) {
      applyOp(S.orders, op);
      const o = S.orders.get(orderId);
      if (o) delete o.unsaved;
    }
    outbox.done(op.key);
  }
}

let syncing = false;
let syncAgain = false;
async function sync() {
  if (!S.me || configProblem) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const run = async () => {
    const today = businessDay();
    if (S.day !== today) { S.day = today; S.orders = new Map(); S.loaded = !LIVE; }
    if (LIVE && !S.code) {
      let id = LS.get("device", null);
      if (!id) { id = crypto.randomUUID(); LS.set("device", id); }
      S.code = await db(sb.rpc("register_device", { p_id: id }));
      LS.set("code", S.code);
    }
    await sendOutbox();
    if (LIVE) {
      // Only ask for what changed, with a 10 second overlap for saves that were still in flight.
      const newest = Math.max(0, ...[...S.orders.values()].map((o) => Date.parse(o.updated_at) || 0));
      const [products, changed] = await Promise.all([
        db(sb.from("products").select("id,name,description,category,price,image,available,archived,sort")),
        fetchOrders(S.day, S.loaded && newest ? newest - 10000 : 0),
      ]);
      S.products = products;
      for (const o of changed) S.orders.set(o.id, o);
      S.loaded = true;
    }
    S.lastSync = Date.now();
    cacheSet("products", S.products);
    cacheSet("orders", { day: S.day, list: [...S.orders.values()] });
    cacheSet("lastSync", S.lastSync);
  };
  try {
    // One tab at a time sends, so nothing is processed twice.
    await (navigator.locks ? navigator.locks.request("yumfit-sync", run) : run());
    S.online = true;
    S.problem = "";
  } catch (e) {
    if (!(e instanceof DbError)) console.error(e);
    S.online = !e.offline;
    S.problem = e.offline ? "" : e.signedOut ? "Your login has expired. Sign out and sign in again; unsent orders stay on this phone."
      : e.notSetUp ? "The database is missing parts. Run supabase.sql in Supabase again." : e.message;
  } finally {
    syncing = false;
    paint();
    if (syncAgain) { syncAgain = false; sync(); }
  }
}

// ------------------------------------------------------------------ cart

const cartLines = () => Object.entries(S.cart)
  .map(([id, qty]) => ({ p: product(id), qty }))
  .filter((l) => l.p && !l.p.archived && l.p.price && l.qty > 0)
  .sort((a, b) => a.p.sort - b.p.sort);
const cartTotal = (lines = cartLines()) => round2(lines.reduce((t, l) => t + l.p.price * l.qty, 0));
const cartCount = (lines = cartLines()) => lines.reduce((t, l) => t + l.qty, 0);

function changeQty(id, by) {
  const qty = Math.max(0, (S.cart[id] || 0) + by);
  if (qty) S.cart[id] = qty; else delete S.cart[id];
  cacheSet("cart", S.cart);
}
function clearCart() {
  S.cart = {}; S.note = ""; S.pay = "cash"; S.tendered = "";
  cacheSet("cart", S.cart);
}

/** Next order number for this phone today: A1, A2, ... */
function nextNumber() {
  const c = LS.get("counter", {});
  const n = c.day === businessDay() ? c.n + 1 : 1;
  LS.set("counter", { day: businessDay(), n });
  return S.code + n;
}

let shown = null; // exactly what the checkout is showing, so we charge what staff read out
function charge() {
  if (!shown?.lines.length) return;
  if (!S.code) { toast("This phone needs to connect once before its first sale."); sync(); return; }
  const tendered = S.pay === "cash" && S.tendered !== "" ? round2(Number(S.tendered)) : null;
  if (tendered !== null && !(tendered >= shown.total)) return;
  let order;
  try {
    order = {
      id: crypto.randomUUID(), number: nextNumber(), status: "preparing", payment_method: S.pay,
      total: shown.total, tendered, note: S.note.trim(), staff_name: S.me.name, created_at: new Date().toISOString(),
      order_items: shown.lines.map((l) => ({ product_id: l.p.id, name: l.p.name, unit_price: l.p.price, qty: l.qty })),
    };
    outbox.add({ type: "order", order });
  } catch (e) {
    console.error(e);
    toast("NOT saved: this phone's storage is full or blocked. Write this order down.");
    return;
  }
  clearCart();
  paint();
  openSheet(doneView(order), "done");
  sync();
}

function setStatus(orderId, status) {
  const before = todaysOrders().find((o) => o.id === orderId);
  if (!before) return;
  outbox.add({ type: "status", orderId, status });
  paint();
  sync();
  const word = { ready: "is ready", collected: "collected", preparing: "is back in the kitchen" }[status];
  toast(`${before.number} ${word}`, before.status !== status && { label: "Undo", run: () => { outbox.add({ type: "status", orderId, status: before.status }); paint(); sync(); } });
}

// ------------------------------------------------------------------ menu changes (need a connection)

async function saveProduct(id, changes) {
  if (LIVE) {
    const rows = id ? await db(sb.from("products").update(changes).eq("id", id).select("id"))
      : await db(sb.from("products").insert(changes).select("id"));
    if (!rows.length) throw new Error("Only an owner can change the menu.");
    id = rows[0].id;
  }
  const old = product(id);
  if (old) Object.assign(old, changes);
  else S.products.push({ id: id || crypto.randomUUID(), image: null, available: true, archived: false, description: "", ...changes });
  cacheSet("products", S.products);
}
const why = (e) => (e.offline ? "No connection. Nothing was changed." : e.message);
function readPrice(text) {
  const t = String(text).replace(/rs\.?/i, "").replace(/[,\s]/g, "");
  if (t === "") return null;
  const n = round2(Number(t));
  return n > 0 && n < 1e7 ? n : undefined;
}

// ------------------------------------------------------------------ views

function headerView() {
  const waiting = outbox.all();
  const failed = waiting.filter((o) => o.error).length;
  const orders = waiting.filter((o) => o.type === "order").length;
  const [tone, label] = failed ? ["bad", `${failed} not saved`] : S.problem ? ["bad", "Sync problem"]
    : !S.online ? ["warn", orders ? `Offline · ${orders} waiting` : "Offline"]
    : waiting.length ? ["warn", "Saving"] : LIVE ? ["ok", "Saved"] : ["warn", "Practice"];
  return `<img src="img/mark.webp" alt="" width="36" height="30"><strong>YumFit <span>Kitchen</span></strong>
    <button class="sync ${tone}" data-act="account"><i></i>${label}</button>
    <button class="round" data-act="account" aria-label="Account and staff">${icon("user")}</button>`;
}
function tabsView() {
  const toMake = todaysOrders().filter((o) => o.status === "preparing").length;
  return Object.entries({ sell: "Sell", orders: "Orders", sales: "Sales", menu: "Menu" }).map(([id, name]) =>
    `<button data-act="tab" data-tab="${id}" ${S.tab === id ? 'aria-current="page"' : ""}>${icon(id)}<span>${name}</span>${id === "orders" && toMake ? `<b class="count">${toMake}</b>` : ""}</button>`).join("");
}

const photo = (p) => (p.image ? `<img src="${esc(p.image)}" alt="" decoding="async">` : `<span class="nophoto">${esc(p.name[0])}</span>`);

function sellView() {
  const items = menu();
  if (!items.length) return `<p class="empty">${S.loaded ? "The menu is empty. Add items in Menu." : S.online ? "Loading the menu" : "No connection, and no menu saved on this phone yet."}</p>`;
  return `<div class="grid">${items.map((p) => {
    const off = !p.available || !p.price;
    return `<div class="tile ${off ? "off" : ""}" data-tile="${esc(p.id)}">
      <button class="add" data-act="add" data-id="${esc(p.id)}" ${!p.available ? "disabled" : ""}>
        <span class="pic">${photo(p)}</span>
        <span class="name">${esc(p.name)}</span>
        <span class="price">${!p.available ? "Sold out" : p.price ? money(p.price) : isOwner() ? "Set price" : "No price yet"}</span>
      </button>
      <b class="qty" hidden></b>
      <button class="less" data-act="less" data-id="${esc(p.id)}" aria-label="Remove one ${esc(p.name)}" hidden>${icon("minus")}</button>
    </div>`;
  }).join("")}</div>`;
}
function cartBar() {
  const lines = cartLines();
  return lines.length ? `<button class="go" data-act="checkout"><span>${plural(cartCount(lines), "item")}</span><b>${money(cartTotal(lines))}</b><span>Checkout</span></button>` : "";
}
/** Update quantities without rebuilding the tiles, so fast tapping stays smooth. */
function paintCart() {
  for (const el of document.querySelectorAll("[data-tile]")) {
    const n = S.cart[el.dataset.tile] || 0;
    el.classList.toggle("in", n > 0);
    $(".qty", el).hidden = $(".less", el).hidden = !n;
    $(".qty", el).textContent = n;
  }
  fill("#cartbar", S.tab === "sell" ? cartBar() : "");
}

const itemList = (o) => o.order_items.map((i) => `<li><b>${i.qty}</b> ${esc(i.name)}</li>`).join("");

function ordersView() {
  const all = todaysOrders();
  const open = all.filter((o) => o.status === "preparing" || o.status === "ready");
  const past = all.filter((o) => o.status === "collected" || o.status === "void").reverse();
  const card = (o) => {
    const mins = Math.max(0, Math.floor((Date.now() - new Date(o.created_at)) / 60000));
    return `<article class="ticket ${o.status}">
      <button class="head" data-act="order" data-id="${o.id}"><strong>${esc(o.number)}</strong>
        <span>${o.status === "ready" ? "Ready to collect" : mins < 1 ? "Just now" : `${mins} min`}${o.unsaved ? " · not sent yet" : ""}</span></button>
      <ul>${itemList(o)}</ul>${o.note ? `<p class="note">${esc(o.note)}</p>` : ""}
      <button class="${o.status === "ready" ? "go" : "line"}" data-act="status" data-id="${o.id}" data-to="${o.status === "ready" ? "collected" : "ready"}">${o.status === "ready" ? "Collected" : "Mark ready"}</button>
    </article>`;
  };
  const seg = (id, label) => `<button data-act="ordersView" data-v="${id}" aria-pressed="${S.ordersView === id}">${label}</button>`;
  let body;
  if (S.ordersView === "open") {
    const cook = open.filter((o) => o.status === "preparing");
    const ready = open.filter((o) => o.status === "ready");
    body = open.length ? `${ready.length ? `<h2 class="tag">Ready</h2><div class="tickets">${ready.map(card).join("")}</div>` : ""}
      ${cook.length ? `<h2 class="tag">To make</h2><div class="tickets">${cook.map(card).join("")}</div>` : ""}`
      : '<p class="empty">No open orders. New sales appear here for the kitchen.</p>';
  } else {
    body = past.length ? `<ul class="rows">${past.map((o) => `<li><button data-act="order" data-id="${o.id}">
      <strong>${esc(o.number)}</strong><span>${clock(o.created_at)} · ${o.status === "void" ? "Void" : PAY[o.payment_method]}</span>
      <b class="${o.status === "void" ? "struck" : ""}">${money(o.total)}</b></button></li>`).join("")}</ul>`
      : '<p class="empty">Nothing finished yet today.</p>';
  }
  return `<div class="seg" role="group" aria-label="Show">${seg("open", `Open (${open.length})`)}${seg("past", `Finished (${past.length})`)}</div>${body}`;
}

function salesOrders() {
  if (!S.salesDay || S.salesDay === S.day) return todaysOrders();
  return S.history?.day === S.salesDay ? S.history.orders : null;
}
function salesView() {
  const day = S.salesDay || S.day;
  const orders = salesOrders();
  const picker = `<label class="day"><span>${dayName(day)}</span><input type="date" id="salesDay" value="${day}" max="${S.day}"></label>`;
  if (!orders || (day === S.day && !S.loaded && !S.orders.size)) {
    return picker + `<p class="empty">${esc(S.historyError || (S.online ? "Loading sales" : "No connection, so sales from other phones cannot be loaded."))}</p>`;
  }
  const good = orders.filter((o) => o.status !== "void");
  const voids = orders.length - good.length;
  const sum = (list) => round2(list.reduce((t, o) => t + Number(o.total), 0));
  const items = new Map();
  for (const o of good) for (const i of o.order_items) {
    const r = items.get(i.name) || { qty: 0, amount: 0 };
    r.qty += i.qty; r.amount = round2(r.amount + i.qty * i.unit_price);
    items.set(i.name, r);
  }
  const unsaved = orders.filter((o) => o.unsaved).length;
  const stale = day === S.day && LIVE && !S.online;
  return `${picker}
  ${stale ? `<p class="warnline">Offline since ${S.lastSync ? clock(S.lastSync) : "opening"}. Sales from other phones after that are missing here.</p>` : ""}
  <section class="till">
    <p class="big">${money(sum(good))}</p>
    <p class="sub">${plural(good.length, "order")}${unsaved ? ` · ${unsaved} not sent yet` : ""}${voids ? ` · ${voids} void, not counted` : ""}</p>
    <table><caption>Money taken</caption><tbody>${Object.entries(PAY).map(([k, name]) => {
      const list = good.filter((o) => o.payment_method === k);
      return `<tr><th scope="row">${name}</th><td>${plural(list.length, "order")}</td><td>${money(sum(list))}</td></tr>`;
    }).join("")}</tbody></table>
    ${items.size ? `<table><caption>Items sold</caption><tbody>${[...items].sort((a, b) => b[1].qty - a[1].qty).map(([name, r]) =>
      `<tr><th scope="row">${esc(name)}</th><td>${r.qty}</td><td>${money(r.amount)}</td></tr>`).join("")}</tbody></table>` : ""}
  </section>
  ${orders.length ? '<button class="line wide" data-act="csv">Download as spreadsheet (CSV)</button>' : ""}`;
}

function menuView() {
  const items = menu();
  const missing = items.filter((p) => !p.price).length;
  return `${isOwner() && missing ? `<p class="warnline">${missing === items.length ? "Type a price for each item to start selling." : `${plural(missing, "item")} still ${missing === 1 ? "needs" : "need"} a price.`}</p>` : ""}
  <ul class="items">${items.map((p) => `<li class="${p.available ? "" : "out"}">
    <span class="thumb">${photo(p)}</span>
    <div class="what">${isOwner() ? `<button data-act="edit" data-id="${esc(p.id)}">${esc(p.name)}</button>` : `<b>${esc(p.name)}</b>`}<small>${esc(p.category)}</small></div>
    ${isOwner() ? `<label class="money"><span>Rs</span><input inputmode="decimal" enterkeyhint="next" autocomplete="off" data-price="${esc(p.id)}" aria-label="Price of ${esc(p.name)}" placeholder="Price" value="${p.price ?? ""}"></label>`
      : `<span class="fixed">${p.price ? money(p.price) : "No price"}</span>`}
    <button class="switch" role="switch" aria-checked="${p.available}" data-act="available" data-id="${esc(p.id)}" aria-label="${esc(p.name)} on sale"><i></i><span>${p.available ? "On sale" : "Sold out"}</span></button>
  </li>`).join("")}</ul>
  ${isOwner() ? '<button class="line wide" data-act="edit">Add an item</button>' : ""}`;
}

const VIEWS = { sell: sellView, orders: ordersView, sales: salesView, menu: menuView };
const FRAME = `<header class="top" id="top"></header>
  ${LIVE ? "" : '<p class="practice">Practice mode: sales stay on this phone and are <b>not</b> saved to a database.</p>'}
  <main></main><div id="cartbar"></div><nav class="tabs" id="tabs"></nav>`;

/** Replace one part of the page, only when it really changed. */
function fill(sel, html) {
  const el = $(sel);
  if (el && el.shown !== html) { el.innerHTML = html; el.shown = html; }
}
function paint() {
  if (configProblem) { $("#app").innerHTML = `<div class="gate"><img src="img/logo.webp" alt="YumFit Kitchen" width="200" height="156"><p class="error">${esc(configProblem)}</p></div>`; return; }
  if (!S.me) return; // the sign-in form looks after itself
  if (!$("main")) $("#app").innerHTML = FRAME;
  fill("#top", headerView());
  fill("#tabs", tabsView());
  const main = $("main");
  if (main.className !== S.tab) { main.className = S.tab; main.scrollTop = 0; }
  // Never rebuild a list under someone who is typing in it.
  if (!document.activeElement?.matches("main input")) fill("main", VIEWS[S.tab]());
  paintCart();
  if ($("#sheet").open && $("#sheet").dataset.kind === "checkout") paintCheckout();
}

// ------------------------------------------------------------------ sheets

function openSheet(html, kind = "") {
  const d = $("#sheet");
  document.body.append(toastEl);
  d.innerHTML = html;
  d.dataset.kind = kind;
  if (!d.open) d.showModal();
}
const closeSheet = () => $("#sheet").open && $("#sheet").close();
const sheetHead = (title) => `<div class="sheethead"><h1>${title}</h1><button class="round" data-act="close" aria-label="Close">${icon("close")}</button></div>`;

function checkoutView() {
  return `${sheetHead("Checkout")}
  <div class="body"><ul class="lines" id="lines"></ul>
    <label class="field"><span>Note for the kitchen</span><input id="note" maxlength="200" autocomplete="off" placeholder="For example, no onions" value="${esc(S.note)}"></label>
    <div class="seg big" role="group" aria-label="Payment">${Object.entries(PAY).map(([k, n]) => `<button data-act="pay" data-pay="${k}">${n}</button>`).join("")}</div>
    <div id="cash"><label class="field"><span class="split">Cash received<output id="change"></output></span><input id="tendered" inputmode="decimal" autocomplete="off" placeholder="Exact amount" value="${esc(S.tendered)}"></label>
      <div class="quick" id="quick"></div></div>
  </div>
  <div class="foot"><button class="go" id="charge" data-act="charge"></button></div>`;
}
function paintCheckout() {
  const lines = cartLines();
  if (!lines.length) { closeSheet(); return; }
  const total = cartTotal(lines);
  shown = { lines: lines.map((l) => ({ p: { ...l.p }, qty: l.qty })), total };
  $("#lines").innerHTML = lines.map(({ p, qty }) => `<li><span>${esc(p.name)}<small>${money(p.price)} each${p.available ? "" : " · marked sold out"}</small></span>
    <span class="step"><button data-act="less" data-id="${esc(p.id)}" aria-label="One less ${esc(p.name)}">${icon("minus")}</button><b>${qty}</b><button data-act="more" data-id="${esc(p.id)}" aria-label="One more ${esc(p.name)}">${icon("plus")}</button></span>
    <b>${money(round2(p.price * qty))}</b></li>`).join("");
  for (const b of document.querySelectorAll("[data-pay]")) b.setAttribute("aria-pressed", b.dataset.pay === S.pay);
  $("#cash").hidden = S.pay !== "cash";
  const notes = [...new Set([500, 1000, 2000, 5000].map((n) => Math.ceil(total / n) * n))].filter((n) => n > total).slice(0, 4);
  $("#quick").innerHTML = `<button data-act="tender" data-amount="" aria-pressed="${S.tendered === ""}">Exact</button>` +
    notes.map((n) => `<button data-act="tender" data-amount="${n}" aria-pressed="${Number(S.tendered) === n}">${n.toLocaleString("en-LK")}</button>`).join("");
  const given = S.pay === "cash" && S.tendered !== "" ? Number(S.tendered) : total;
  const ok = given >= total; // also false for text that is not a number
  $("#change").textContent = S.tendered === "" ? "" : ok ? `Change ${money(round2(given - total))}` : given < total ? `${money(round2(total - given))} short` : "Enter an amount in numbers";
  $("#change").className = ok ? "" : "error";
  $("#charge").disabled = !ok;
  $("#charge").innerHTML = `<span>${{ cash: "Take cash", card: "Card paid", qr: "QR paid" }[S.pay]}</span><b>${money(total)}</b>`;
}

function doneView(o) {
  const change = o.tendered === null ? 0 : round2(o.tendered - o.total);
  return `<div class="done"><p>Order</p><strong>${esc(o.number)}</strong><p>${PAY[o.payment_method]} ${money(o.total)}</p>
    ${change ? `<p class="give">Give change <b>${money(change)}</b></p>` : ""}</div>
    <div class="foot two"><button class="line" data-act="receipt" data-id="${o.id}">Receipt</button><button class="go" data-act="close">Next order</button></div>`;
}

const findOrder = (id) => todaysOrders().find((o) => o.id === id) || S.history?.orders.find((o) => o.id === id);
const receiptText = (o) => ["YumFit Kitchen", `Order ${o.number}`, soldAt(o.created_at), "",
  ...o.order_items.map((i) => `${i.qty} x ${i.name}  ${money(round2(i.qty * i.unit_price))}`), "",
  `Total ${money(o.total)}`, `Paid by ${PAY[o.payment_method]}`, "", "Eat fresh. Feel good.", "yumfitkitchen.com"].join("\n");

function orderSheet(o) {
  const change = o.tendered === null ? 0 : round2(o.tendered - o.total);
  return `${sheetHead(`Order ${esc(o.number)}`)}
  <div class="body">
    ${o.status === "void" ? `<p class="warnline">Void${o.voided_by ? ` by ${esc(o.voided_by)}` : ""}. Not counted in sales.</p>` : ""}
    <div id="receipt"><img src="img/logo-ink.webp" alt="YumFit Kitchen" width="110" height="86">
      <p><b>Order ${esc(o.number)}</b><br>${soldAt(o.created_at)}<br>Served by ${esc(o.staff_name)}</p>
      <table><tbody>${o.order_items.map((i) => `<tr><td>${i.qty} × ${esc(i.name)}</td><td>${money(round2(i.qty * i.unit_price))}</td></tr>`).join("")}
      <tr class="sum"><td>Total</td><td>${money(o.total)}</td></tr>
      <tr><td>${PAY[o.payment_method]}</td><td>${money(o.tendered ?? o.total)}</td></tr>
      ${change ? `<tr><td>Change</td><td>${money(change)}</td></tr>` : ""}</tbody></table>
      ${o.note ? `<p>Note: ${esc(o.note)}</p>` : ""}<p>Eat fresh. Feel good.</p>
      <figure class="qr"><img src="img/qr.png" alt="QR code for yumfitkitchen.com" width="132" height="132"><figcaption>Scan to visit yumfitkitchen.com</figcaption></figure></div>
  </div>
  <div class="foot two"><button class="line" data-act="print">Print</button><button class="go" data-act="share" data-id="${o.id}">Share</button>
  ${isOwner() && o.status !== "void" ? `<button class="text" data-act="void" data-id="${o.id}">Void this order</button>` : ""}</div>`;
}

function confirmSheet(title, text, yes, run) {
  openSheet(`${sheetHead(title)}<div class="body"><p>${text}</p></div><div class="foot two"><button class="line" data-act="close">Cancel</button><button class="danger" id="yes">${yes}</button></div>`);
  $("#yes").onclick = async () => {
    $("#yes").disabled = true;
    try { await run(); closeSheet(); } catch (e) { toast(why(e)); $("#yes") && ($("#yes").disabled = false); }
    paint();
  };
}

function editSheet(id) {
  const p = product(id) || { name: "", category: "", description: "", price: null };
  const cats = [...new Set(menu().map((x) => x.category))];
  openSheet(`${sheetHead(id ? "Edit item" : "Add an item")}
  <form id="editform" class="stack"><div class="body">
    <label class="field"><span>Name</span><input name="name" required maxlength="80" autocomplete="off" value="${esc(p.name)}"></label>
    <label class="field"><span>Price (Rs)</span><input name="price" inputmode="decimal" autocomplete="off" value="${p.price ?? ""}"></label>
    <label class="field"><span>Category</span><input name="category" required maxlength="40" list="cats" autocomplete="off" value="${esc(p.category)}"></label>
    <datalist id="cats">${cats.map((c) => `<option value="${esc(c)}">`).join("")}</datalist>
    <label class="field"><span>Description</span><textarea name="description" rows="2" maxlength="300">${esc(p.description)}</textarea></label>
    <p class="error" id="editerror" role="alert"></p>
  </div><div class="foot two">${id ? '<button type="button" class="line" id="remove">Remove</button>' : '<button type="button" class="line" data-act="close">Cancel</button>'}<button class="go">Save</button></div></form>`);
  $("#editform").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const price = readPrice(f.get("price"));
    if (price === undefined) { $("#editerror").textContent = "Enter the price as a number above 0, like 1500."; return; }
    const changes = { name: f.get("name").trim(), category: f.get("category").trim(), description: f.get("description").trim(), price };
    if (!changes.name || !changes.category) { $("#editerror").textContent = "Name and category are both needed."; return; }
    if (!id) changes.sort = Math.max(0, ...S.products.map((x) => x.sort)) + 10;
    const btn = $("#editform .go");
    btn.disabled = true;
    try { await saveProduct(id, changes); closeSheet(); toast("Menu saved"); paint(); }
    catch (err) { btn.disabled = false; $("#editerror").textContent = why(err); }
  };
  if (id) $("#remove").onclick = () => confirmSheet("Remove item", `${esc(p.name)} will leave the menu. Past sales keep it.`, "Remove", () => saveProduct(id, { archived: true }));
}

async function accountSheet() {
  const waiting = outbox.all();
  const failed = waiting.filter((o) => o.error);
  openSheet(`${sheetHead(esc(S.me.name))}<div class="body">
    <p class="sub">${isOwner() ? "Owner" : "Cashier"}${S.code ? ` · this phone's orders start with ${esc(S.code)}` : ""}</p>
    ${LIVE ? `<p>${!waiting.length ? `Everything is saved.${S.lastSync ? ` Last checked ${clock(S.lastSync)}.` : ""}` : `${plural(waiting.length, "change")} waiting on this phone. ${S.online ? "" : "They will be sent when the connection returns. Keep this phone and do not clear its browser data."}`}</p>` : "<p>Practice mode. Add your Supabase details to config.js to start saving sales.</p>"}
    ${S.problem ? `<p class="error">${esc(S.problem)}</p>` : ""}
    ${failed.map((o) => `<p class="error">${esc(o.type === "order" ? `Order ${o.order.number} (${money(o.order.total)})` : "Status change")} was refused: ${esc(o.error)}</p>`).join("")}
    ${waiting.length || S.problem ? '<button class="line wide" data-act="retry">Try again now</button>' : ""}
    ${LIVE && isOwner() ? `<h2 class="tag">Staff</h2><ul class="rows" id="staff"><li class="sub">Loading</li></ul>
    <form id="staffform" class="stack tight"><label class="field"><span>Name</span><input name="name" required maxlength="40" autocomplete="off"></label>
      <label class="field"><span>Their login email</span><input name="email" type="email" required autocomplete="off"></label>
      <label class="field"><span>Role</span><select name="role"><option value="cashier">Cashier: sells, updates orders</option><option value="owner">Owner: also prices, voids, staff</option></select></label>
      <p class="sub">Create the login in Supabase first: Authentication, Users, Add user.</p>
      <p class="error" id="stafferror" role="alert"></p><button class="line wide">Add to staff</button></form>` : ""}
    ${LIVE ? '<button class="text" data-act="signout">Sign out</button>' : ""}</div>`, "account");
  if (!LIVE || !isOwner()) return;
  const load = async () => {
    try {
      const staff = await db(sb.from("staff").select("user_id,name,role").order("name"));
      if ($("#staff")) $("#staff").innerHTML = staff.map((s) => `<li><strong>${esc(s.name)}</strong><span>${s.role === "owner" ? "Owner" : "Cashier"}</span>${s.user_id === S.me.user_id ? "<span>You</span>" : `<button class="text" data-act="removestaff" data-id="${s.user_id}" data-name="${esc(s.name)}">Remove</button>`}</li>`).join("");
    } catch (e) { if ($("#staff")) $("#staff").innerHTML = `<li class="sub">${esc(e.offline ? "No connection" : e.message)}</li>`; }
  };
  $("#staffform").onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target, f = new FormData(form);
    $("#stafferror").textContent = "";
    try { await db(sb.rpc("add_staff", { p_email: f.get("email"), p_name: f.get("name"), p_role: f.get("role") })); form.reset(); toast("Added to staff"); load(); }
    catch (err) { $("#stafferror").textContent = why(err); }
  };
  load();
}

const toastEl = $("#toast");
$("#sheet").addEventListener("close", () => document.body.append(toastEl));
let toastTimer;
function toast(text, action) {
  // A modal sheet covers everything outside it, so show the message inside the sheet when one is open.
  const t = toastEl;
  ($("#sheet").open ? $("#sheet") : document.body).append(t);
  t.innerHTML = `<span>${esc(text)}</span>${action ? `<button>${esc(action.label)}</button>` : ""}`;
  t.classList.add("on");
  if (action) $("button", t).onclick = () => { t.classList.remove("on"); action.run(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), action ? 6000 : 4000);
}

// ------------------------------------------------------------------ actions

async function loadHistory(day) {
  S.history = null;
  S.historyError = LIVE ? "" : "Practice mode only keeps today.";
  paint();
  if (!LIVE) return;
  try {
    const orders = await fetchOrders(day);
    if (S.salesDay === day) S.history = { day, orders };
  } catch (e) { if (S.salesDay === day) S.historyError = e.offline ? "No connection. Reconnect to see past days." : e.message; }
  paint();
}

function downloadCsv() {
  // Text that starts like a formula is quoted so a spreadsheet will not run it.
  const cell = (v) => `"${(typeof v === "string" && /^[=+\-@\t]/.test(v) ? "'" : "") + String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["Trading day", "Time", "Order", "Status", "Payment", "Item", "Qty", "Unit price", "Line total", "Staff", "Note"]];
  const day = S.salesDay || S.day;
  for (const o of salesOrders()) for (const i of o.order_items) {
    rows.push([day, clock(o.created_at), o.number, o.status, PAY[o.payment_method], i.name, i.qty, i.unit_price, round2(i.qty * i.unit_price), o.staff_name, o.note]);
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
  a.download = `yumfit-sales-${day}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

const ACT = {
  tab(d) { S.tab = d.tab; if (d.tab === "sales") { S.salesDay = null; S.history = null; } document.activeElement?.blur(); paint(); sync(); },
  add(d) {
    const p = product(d.id);
    if (!p?.available) return;
    if (!p.price) { if (isOwner()) editSheet(p.id); else toast("An owner needs to set this price first."); return; }
    changeQty(d.id, 1); paintCart();
  },
  more(d) { changeQty(d.id, 1); paint(); },
  less(d) { changeQty(d.id, -1); paint(); },
  checkout() { openSheet(checkoutView(), "checkout"); paintCheckout(); },
  pay(d) { S.pay = d.pay; paintCheckout(); },
  tender(d) { S.tendered = d.amount; $("#tendered").value = d.amount; paintCheckout(); },
  charge,
  close: closeSheet,
  status(d) { setStatus(d.id, d.to); },
  ordersView(d) { S.ordersView = d.v; paint(); },
  order(d) { const o = findOrder(d.id); if (o) openSheet(orderSheet(o)); },
  receipt(d) { ACT.order(d); },
  print() { window.print(); },
  async share(d) {
    const text = receiptText(findOrder(d.id));
    try {
      if (navigator.share) await navigator.share({ text });
      else { await navigator.clipboard.writeText(text); toast("Receipt copied. Paste it into a message."); }
    } catch (e) { if (e.name !== "AbortError") toast("Could not share the receipt."); }
  },
  void(d) {
    const o = findOrder(d.id);
    if (outbox.all().some((op) => (op.order?.id || op.orderId) === o.id)) { toast("This order is still being sent. Try again once it is saved."); return; }
    confirmSheet(`Void order ${esc(o.number)}?`, `${money(o.total)} will be taken out of sales. The order stays on record as void. Give the money back yourself.`, "Void order", async () => {
      if (LIVE) await db(sb.rpc("void_order", { p_id: o.id }));
      const done = { ...o, status: "void", voided_by: S.me.name };
      if (S.orders.has(o.id)) { S.orders.set(o.id, done); cacheSet("orders", { day: S.day, list: [...S.orders.values()] }); }
      if (S.history) S.history.orders = S.history.orders.map((x) => (x.id === o.id ? done : x));
    });
  },
  async available(d, el) {
    const p = product(d.id);
    const to = !p.available;
    el.disabled = true;
    try {
      if (LIVE) await db(sb.rpc("set_available", { p_id: p.id, p_available: to }));
      product(d.id).available = to;
      cacheSet("products", S.products);
    } catch (e) { el.disabled = false; toast(why(e)); }
    paint();
  },
  edit(d) { editSheet(d.id); },
  csv: downloadCsv,
  account: accountSheet,
  async retry() { outbox.retry(); await sync(); accountSheet(); },
  removestaff(d) {
    confirmSheet("Remove from staff", `${esc(d.name)} will not be able to use the POS any more.`, "Remove", () => db(sb.rpc("remove_staff", { p_user: d.id })));
  },
  signout() {
    const n = outbox.all().filter((o) => o.type === "order").length;
    confirmSheet("Sign out?", n ? `<b>${plural(n, "order")} on this phone ${n === 1 ? "is" : "are"} not saved yet.</b> They stay here and will be sent the next time someone signs in on this phone.` : "You will need your email and password to sign in again.", "Sign out", async () => {
      await sb.auth.signOut({ scope: "local" });
      signedOut();
    });
  },
};

document.addEventListener("click", (e) => {
  const sheet = $("#sheet");
  if (e.target === sheet) { closeSheet(); return; } // tap outside the sheet
  const el = e.target.closest("[data-act]");
  if (el && !el.disabled) ACT[el.dataset.act](el.dataset, el);
});
document.addEventListener("input", (e) => {
  if (e.target.id === "note") S.note = e.target.value;
  if (e.target.id === "tendered") { S.tendered = e.target.value.replace(/[,\s]/g, ""); paintCheckout(); }
});
document.addEventListener("change", async (e) => {
  const el = e.target;
  if (el.id === "salesDay") {
    const day = el.value && el.value < S.day ? el.value : null;
    S.salesDay = day;
    el.value = day || S.day;
    el.blur();
    if (day) loadHistory(day); else paint();
  }
  if (el.dataset.price) {
    const p = product(el.dataset.price);
    const price = readPrice(el.value);
    const box = el.parentElement;
    if (price === undefined) { toast("Enter the price as a number above 0, like 1500."); el.value = p.price ?? ""; return; }
    if (price === p.price) return;
    box.className = "money busy";
    try { await saveProduct(p.id, { price }); box.className = "money saved"; }
    catch (err) { box.className = "money"; el.value = p.price ?? ""; toast(why(err)); }
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !e.target.dataset?.price) return;
  const all = [...document.querySelectorAll("[data-price]")];
  const next = all[all.indexOf(e.target) + 1];
  if (next) next.focus(); else e.target.blur();
});
document.addEventListener("focusout", (e) => { if (e.target.matches?.("main input")) setTimeout(paint, 400); });

// ------------------------------------------------------------------ sign in

function signInView(message = "") {
  $("#app").innerHTML = `<form class="gate" id="signin"><img src="img/logo.webp" alt="YumFit Kitchen" width="200" height="156">
    <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required></label>
    <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
    <p class="error" role="alert">${esc(message)}</p><button class="go">Sign in</button></form>`;
  $("#signin").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target), btn = $("#signin .go"), err = $("#signin .error");
    btn.disabled = true; btn.textContent = "Signing in"; err.textContent = "";
    const { data, error } = await sb.auth.signInWithPassword({ email: f.get("email").trim(), password: f.get("password") });
    try {
      if (error) throw error.status ? error : new DbError(error, 0);
      await loadMe(data.user.id);
      start();
    } catch (x) {
      err.textContent = x.offline ? "No connection. You need internet to sign in." : x.message;
      btn.disabled = false; btn.textContent = "Sign in";
    }
  };
}
async function loadMe(userId) {
  let rows;
  try { rows = await db(sb.from("staff").select("user_id,name,role").eq("user_id", userId)); }
  catch (e) { if (e.notSetUp) throw new Error("The database is not set up yet. Run supabase.sql in Supabase, then sign in again."); throw e; }
  if (!rows.length) {
    await sb.auth.signOut({ scope: "local" });
    throw new Error("This login is not on the staff list. An owner can add it under the account button. First time setting up? Run supabase.sql again now that this login exists.");
  }
  S.me = rows[0];
  cacheSet("me", S.me);
}
function signedOut(message) {
  // Unsent orders, this phone's letter and its order counter stay on the phone.
  S.me = null; S.orders = new Map(); S.loaded = false; S.history = null; S.tab = "sell";
  clearCart();
  for (const k of ["me", "orders", "lastSync"]) LS.del(k);
  closeSheet();
  signInView(message);
}

function start() {
  paint();
  sync();
}
const poll = () => { if (document.visibilityState === "visible") sync(); };
setInterval(poll, LIVE ? POLL_MS : 30000);
document.addEventListener("visibilitychange", poll);
addEventListener("online", poll);
addEventListener("offline", () => { if (LIVE) { S.online = false; paint(); } });

(async () => {
  navigator.storage?.persist?.();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("Offline opening is not available:", e.message));
  if (configProblem) return paint();
  if (!LIVE) { S.me = { user_id: "practice", name: "Practice", role: "owner" }; return start(); }
  // With a remembered login we can open and sell straight away, signal or not.
  if (S.me) start();
  const { data, error } = await sb.auth.getSession();
  const userId = data?.session?.user.id;
  if (!userId) {
    if (S.me && error && !error.status) return; // offline with an expired login: keep selling, sync later
    return signedOut(S.me ? "Please sign in again. Unsent orders are still on this phone." : "");
  }
  try { await loadMe(userId); start(); }
  catch (e) { if (!e.temporary) signedOut(e.message); else if (!S.me) signInView(why(e)); }
})();
})();
