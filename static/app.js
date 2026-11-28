/* DisasterNet client: polls the Pi every 2s. No frameworks, no CDN, no internet. */
"use strict";

const CATS = {
  water:   { label: "Water",   icon: "💧" },
  food:    { label: "Food",    icon: "🍞" },
  medical: { label: "Medical", icon: "🩺" },
  trapped: { label: "Trapped", icon: "🚨" },
  other:   { label: "Other",   icon: "❗" },
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

let me = null;
let sinceMsg = 0;
let pollTimer = null;
let seenReqSig = "";
let toastTimer = null;

/* --------------------------------------------------------------- helpers */

function toast(text) {
  const t = $("#toast");
  if (!t) return;
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2200);
}

function timeAgo(iso) {
  const then = new Date(iso).getTime();
  if (!then) return "";
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (secs < 45) return "just now";
  if (secs < 3600) return Math.floor(secs / 60) + "m ago";
  if (secs < 86400) return Math.floor(secs / 3600) + "h ago";
  return Math.floor(secs / 86400) + "d ago";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/* Local clock time, e.g. "1:45 pm" */
function fmtClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  let h = d.getHours();
  const ampm = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  return `${h}:${pad2(d.getMinutes())} ${ampm}`;
}

/* Local calendar date, e.g. "2/12/2026" (day/month/year) */
function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

function refreshAgoTimes() {
  document.querySelectorAll(".meta .ago[data-created]").forEach((node) => {
    node.textContent = timeAgo(node.dataset.created);
  });
}

function showStatus(show) {
  const box = $("#chat-status");
  if (box) box.classList.toggle("hidden", !show);
}

/* ------------------------------------------------------------------ chat */

function appendMessages(list) {
  const box = $("#messages");
  if (!box) return;
  const nearBottom =
    box.scrollHeight - box.scrollTop - box.clientHeight < 120;

  for (const m of list) {
    const mine = me && m.name === me.name;
    const wrap = el("div", "msg" + (mine ? " mine" : ""));
    const meta = el("div", "meta");
    const who = el("span", "who",
      mine ? "You"
           : (m.name === "Warden" ? "🛡️ Warden" : `${m.name} · Rm ${m.room}`));
    const when = el("span", "when");
    const agoSpan = el("span", "ago", timeAgo(m.created_at));
    agoSpan.dataset.created = m.created_at;
    when.append(agoSpan, document.createTextNode(` · ${fmtClock(m.created_at)} · ${fmtDate(m.created_at)}`));
    meta.append(who, document.createTextNode(" "), when);
    const bubble = el("div", "bubble", m.body);
    wrap.append(meta, bubble);
    box.append(wrap);
    if (m.id > sinceMsg) sinceMsg = m.id;
  }

  if (nearBottom) box.scrollTop = box.scrollHeight;
}

async function sendMessage(ev) {
  ev.preventDefault();
  const input = $("#chat-input");
  const body = input.value.trim();
  if (!body) return;
  input.value = "";

  const fd = new FormData();
  fd.append("body", body);
  try {
    const res = await fetch("/api/message", { method: "POST", body: fd });
    if (!res.ok) toast("Message not sent");
    poll();
  } catch {
    toast("No connection to the box");
  }
}

/* ------------------------------------------------------------------ help */

function buildCatGrid() {
  const grid = $("#cat-grid");
  if (!grid) return;
  for (const [key, meta] of Object.entries(CATS)) {
    const btn = el("button");
    btn.dataset.cat = key;
    btn.append(el("span", "ico", meta.icon), el("span", "", meta.label));
    btn.addEventListener("click", () => createRequest(key));
    grid.append(btn);
  }
}

async function createRequest(category) {
  const label = CATS[category].label;
  const note = prompt(`Describe your ${label.toLowerCase()} need (optional)`, "") || "";
  try {
    const res = await fetch("/api/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category, note }),
    });
    if (!res.ok) throw new Error();
    toast(`Help request sent: ${label}`);
    poll();
  } catch {
    toast("Could not send request");
  }
}

async function act(reqId, action) {
  try {
    const res = await fetch(`/api/request/${reqId}/${action}`, { method: "POST" });
    if (res.status === 409) toast("Status changed — refreshing");
    if (!res.ok) throw new Error();
    poll();
  } catch {
    toast("Action failed");
  }
}

function renderRequests(list) {
  const box = $("#requests");
  if (!box) return;

  const sig = JSON.stringify(list.map((r) => [r.id, r.status, r.taker]));
  const count = $("#req-count");
  if (count) count.textContent = list.length;

  if (sig === seenReqSig) return;
  seenReqSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "No open requests. Tap a category above to ask for help."));
    return;
  }

  for (const r of list) {
    const meta = CATS[r.category] || CATS.other;
    const card = el("div", `req p-${r.category}` + (r.status === "taken" ? " taken" : ""));

    const top = el("div", "top");
    top.append(
      el("span", "ico", meta.icon),
      el("span", "title", meta.label),
      el("span", `tag ${r.status}`, r.status === "taken" ? "being handled" : "open")
    );

    const where = el("div", "where", `Room ${r.room} · ${r.requester} · ${timeAgo(r.created_at)}`);
    card.append(top, where);

    if (r.note) card.append(el("div", "note", r.note));
    if (r.status === "taken" && r.taker) {
      card.append(el("div", "who", `🙋 ${r.taker} is on it · ${timeAgo(r.taken_at)}`));
    }

    const actions = el("div", "actions");
    if (r.status === "open") {
      const take = el("button", "take", "🙋 I'll help");
      take.addEventListener("click", () => act(r.id, "take"));
      actions.append(take);
    }
    const mine = me && r.requester_id === me.id;
    const done = el("button", "done", mine ? "✅ Got it" : "✅ Done");
    done.addEventListener("click", () => act(r.id, "done"));
    actions.append(done);

    card.append(actions);
    box.append(card);
  }
}

/* ------------------------------------------------------------------ state */

async function poll() {
  try {
    const res = await fetch(`/api/state?since_msg=${sinceMsg}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (res.status === 401) { location.href = "/join"; return; }
    if (!res.ok) throw new Error();

    const data = await res.json();
    me = data.me;

    if (data.messages.length) appendMessages(data.messages);
    renderRequests(data.requests);
    handleAlerts(data.alerts || []);

    const online = $("#online-count");
    if (online) online.textContent = data.online;

    showStatus(false);
  } catch {
    showStatus(true);
  }
}

/* ------------------------------------------------------- urgent / poll alerts */

let alertQueue = [];
let alertShowing = false;
const alertsShown = new Set();

function handleAlerts(list) {
  let added = false;
  for (const a of list) {
    if (alertsShown.has(a.id)) continue;
    alertsShown.add(a.id);
    alertQueue.push(a);
    added = true;
  }
  if (added) drainAlerts();
}

function drainAlerts() {
  if (alertShowing) return;
  const a = alertQueue.shift();
  if (!a) return;
  alertShowing = true;
  if (a.kind === "poll") showPoll(a);
  else showUrgent(a);
}

function finishAlert() {
  alertShowing = false;
  setTimeout(drainAlerts, 250);
}

function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.65);
  } catch (_) { /* audio is a bonus, never a blocker */ }
}

function markSeen(id) {
  fetch(`/api/alert/${id}/seen`, { method: "POST" }).catch(() => {});
}

function showUrgent(a) {
  const overlay = el("div", "urgent-overlay");
  const card = el("div", "urgent-card");
  card.append(el("div", "urgent-title", "🚨 URGENT"));
  card.append(el("div", "urgent-text", a.message));

  const close = el("button", "urgent-close", "Close ✕");
  card.append(close);
  overlay.append(card);
  document.body.append(overlay);

  markSeen(a.id);
  if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 400]);
  beep();

  const duration = Math.max(2000, Math.min(a.duration_ms || 5000, 15000));
  const timer = setTimeout(() => {
    overlay.remove();
    finishAlert();
  }, duration);

  close.addEventListener("click", () => {
    clearTimeout(timer);
    overlay.remove();
    finishAlert();
  });
}

function showPoll(a) {
  const overlay = el("div", "urgent-overlay poll");
  const card = el("div", "urgent-card");
  card.append(el("div", "urgent-title", "📋 Please answer"));
  card.append(el("div", "urgent-text", a.message));

  const row = el("div", "poll-btns");
  const yes = el("button", "poll-yes", "✅ Yes");
  const no = el("button", "poll-no", "❌ No");
  row.append(yes, no);
  card.append(row);
  overlay.append(card);
  document.body.append(overlay);

  if (navigator.vibrate) navigator.vibrate([150, 80, 150]);
  beep();

  const answer = async (value) => {
    try {
      const res = await fetch(`/api/alert/${a.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: value }),
      });
      if (!res.ok) throw new Error();
      overlay.remove();
      toast(value === "yes" ? "Answer sent: Yes" : "Answer sent: No");
      finishAlert();
    } catch (_) {
      alertsShown.delete(a.id);
      toast("Could not send answer, try again");
    }
  };

  yes.addEventListener("click", () => answer("yes"));
  no.addEventListener("click", () => answer("no"));
}

function startPolling() {
  poll();
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, 2000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) poll();
  });
}

/* ------------------------------------------------------------------- boot */

function initTabs() {
  document.querySelectorAll(".tabs button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      const tab = $("#tab-" + btn.dataset.tab);
      if (tab) tab.classList.add("active");
    });
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const chatForm = $("#chat-form");
  if (!chatForm) return; // join page

  initTabs();
  buildCatGrid();
  chatForm.addEventListener("submit", sendMessage);
  startPolling();
  setInterval(refreshAgoTimes, 30000);
});
