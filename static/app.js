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
let mutedUntil = null;
let missingSig = "";
let photoBlob = null;
let photoJob = null;
let photoError = "";
let previewUrl = null;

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
  document.querySelectorAll(".ago[data-created]").forEach((node) => {
    node.textContent = timeAgo(node.dataset.created);
  });
}

function showStatus(show) {
  const box = $("#chat-status");
  if (box) box.classList.toggle("hidden", !show);
}

/* -------------------------------------------------------------- chat mute */

function fmtRemain(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function applyMute(until) {
  const input = $("#chat-input");
  const btn = $("#chat-form button");
  const banner = $("#mute-banner");
  const ms = until ? new Date(until).getTime() - Date.now() : 0;
  const active = ms > 0;

  if (input) {
    input.disabled = active;
    input.placeholder = active ? "Timed out by a warden" : "Message everyone…";
  }
  if (btn) btn.disabled = active;
  if (banner) {
    banner.classList.toggle("hidden", !active);
    if (active) {
      banner.textContent =
        "🛡️ A warden has timed you out. Chat reopens in " + fmtRemain(ms) + ".";
    }
  }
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
  if (input.disabled) { toast("You're timed out"); return; }

  const fd = new FormData();
  fd.append("body", body);
  try {
    const res = await fetch("/api/message", { method: "POST", body: fd });
    if (!res.ok) {
      let msg = "Message not sent";
      let until = null;
      try {
        const data = await res.json();
        if (data && data.error) msg = data.error;
        if (data && data.muted_until) until = data.muted_until;
      } catch (_) { /* keep default */ }
      if (until) { mutedUntil = until; applyMute(until); }
      toast(msg);
      return;
    }
    input.value = "";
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

/* --------------------------------------------------------------- missing */

function renderMissing(list) {
  const box = $("#missing-feed");
  if (!box) return;

  const sig = JSON.stringify(list.map((p) => [p.id, p.status, p.comments.length]));
  if (sig === missingSig) return;

  // keep a half-typed comment and focus across refreshes
  const drafts = {};
  let focusedPost = null;
  box.querySelectorAll(".mpost").forEach((card) => {
    const input = card.querySelector(".mcomment-form input");
    if (input && input.value) drafts[card.dataset.id] = input.value;
    if (input && document.activeElement === input) focusedPost = card.dataset.id;
  });
  missingSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "No missing-person reports yet."));
    return;
  }
  for (const p of list) box.append(missingCard(p, drafts[p.id] || ""));

  if (focusedPost) {
    const input = box.querySelector(`.mpost[data-id="${focusedPost}"] .mcomment-form input`);
    if (input) { input.value = drafts[focusedPost] || ""; input.focus(); }
  }
}

function missingCard(p, draft) {
  const card = el("article", "mpost" + (p.status === "found" ? " found" : ""));
  card.dataset.id = String(p.id);

  const head = el("div", "mpost-head");
  head.append(
    el("span", "mname", p.name),
    el("span", "mtag " + p.status, p.status === "found" ? "found ✅" : "missing")
  );
  card.append(head);

  const facts = [];
  if (p.age) facts.push("Age " + p.age);
  if (p.height) facts.push("Height " + p.height);
  facts.push("Reported by " + p.reporter + " · Rm " + p.reporter_room);
  card.append(el("div", "mfacts", facts.join(" · ")));

  if (p.photo) {
    const img = el("img", "mphoto");
    img.src = "/uploads/missing/" + p.photo;
    img.alt = "Photo of " + p.name;
    img.loading = "lazy";
    img.addEventListener("click", () => openLightbox(img.src));
    card.append(img);
  }

  if (p.description) card.append(el("div", "mdesc", p.description));

  const when = el("div", "mwhen");
  const agoSpan = el("span", "ago", timeAgo(p.created_at));
  agoSpan.dataset.created = p.created_at;
  when.append(agoSpan, document.createTextNode(
    " · " + fmtClock(p.created_at) + " · " + fmtDate(p.created_at)));
  card.append(when);

  const comments = el("div", "mcomments");
  if (p.comments.length) {
    for (const c of p.comments) {
      const row = el("div", "mcomment" + (c.is_system ? " warden" : ""));
      const meta = el("div", "mcmeta");
      const cAgo = el("span", "ago", timeAgo(c.created_at));
      cAgo.dataset.created = c.created_at;
      meta.append(
        el("span", "mcwho", c.is_system ? "🛡️ Warden" : c.name + " · Rm " + c.room),
        document.createTextNode(" "),
        cAgo
      );
      row.append(meta, el("div", "mcbody", c.body));
      comments.append(row);
    }
  } else {
    comments.append(el("div", "mempty", "No information yet. Add what you know."));
  }
  card.append(comments);

  if (p.status !== "found") {
    const form = el("form", "mcomment-form");
    const input = el("input");
    input.maxLength = 300;
    input.placeholder = "I have information…";
    if (draft) input.value = draft;
    const send = el("button", "mcomment-send", "Send");
    form.append(input, send);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const ok = await postMissingComment(p.id, text);
      if (ok) input.value = "";
      else toast("Could not post comment");
    });
    card.append(form);
  }
  return card;
}

async function postMissingComment(postId, body) {
  try {
    const res = await fetch(`/api/missing/${postId}/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) return false;
    poll();
    return true;
  } catch (_) {
    return false;
  }
}

function openMissingForm() {
  const sheet = $("#missing-form");
  if (!sheet) return;
  sheet.classList.remove("hidden");
  const hint = $("#missing-photo-hint");
  if (hint && !hint.textContent) {
    hint.textContent = "JPEG or PNG works best. If the photo picker won't open, " +
      "use Chrome/Safari instead of the Wi-Fi popup.";
  }
  const name = sheet.querySelector('input[name="name"]');
  if (name) name.focus();
}

function closeMissingForm() {
  const sheet = $("#missing-form");
  if (sheet) sheet.classList.add("hidden");
  const form = $("#missing-form-el");
  if (form) form.reset();
  photoBlob = null;
  photoJob = null;
  photoError = "";
  const hint = $("#missing-photo-hint");
  if (hint) hint.textContent = "";
  const prev = $("#missing-preview");
  if (prev) { prev.classList.add("hidden"); prev.removeAttribute("src"); }
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("bad image")); };
    img.src = url;
  });
}

/* Shrink on the phone before upload: smaller file, no EXIF/GPS left in it. */
async function downscaleImage(file, maxDim = 1200, quality = 0.82, attempt = 0) {
  let src = null;
  if (window.createImageBitmap) {
    try { src = await createImageBitmap(file); } catch (_) { src = null; }
  }
  if (!src) src = await loadImageFile(file);

  const sw = src.width || src.naturalWidth || 0;
  const sh = src.height || src.naturalHeight || 0;
  if (!sw || !sh) throw new Error("bad image");

  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0, w, h);
  if (src.close) src.close();

  const blob = await new Promise((resolve) => {
    if (canvas.toBlob) {
      canvas.toBlob(resolve, "image/jpeg", quality);
    } else {
      try { resolve(dataUrlToBlob(canvas.toDataURL("image/jpeg", quality))); }
      catch (_) { resolve(null); }
    }
  });
  if (!blob) throw new Error("encode failed");

  // Still large? Try a smaller pass.
  if (blob.size > 1.6 * 1024 * 1024 && attempt < 2) {
    return downscaleImage(file, Math.max(700, Math.round(maxDim * 0.7)), 0.7, attempt + 1);
  }
  return blob;
}

function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(",");
  const mime = (head.match(/:(.*?);/) || [])[1] || "image/jpeg";
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

async function submitMissing(ev) {
  ev.preventDefault();
  const form = ev.target;
  const name = form.querySelector('input[name="name"]').value.trim();
  if (!name) { toast("Name is required"); return; }

  const fd = new FormData();
  fd.append("name", name);
  fd.append("age", form.querySelector('input[name="age"]').value.trim());
  fd.append("height", form.querySelector('input[name="height"]').value.trim());
  fd.append("description", form.querySelector('textarea[name="description"]').value.trim());

  const fileInput = $("#missing-photo");
  const file = fileInput && fileInput.files && fileInput.files[0];

  if (photoError && file) { toast(photoError); return; }

  const btn = form.querySelector('button[type="submit"]');
  if (btn) { btn.disabled = true; btn.textContent = "Posting…"; }
  try {
    let blob = photoBlob;
    if (photoJob) {
      try { blob = await photoJob; } catch (_) { blob = null; }
    }
    if (!blob && file) blob = file;
    if (blob) fd.append("photo", blob, "photo.jpg");

    const res = await fetch("/api/missing", { method: "POST", body: fd });
    if (!res.ok) {
      let msg = "Could not post — try again";
      try {
        const data = await res.json();
        if (data && data.error) msg = data.error;
      } catch (_) { /* keep default */ }
      toast(msg);
      return;
    }
    toast("Missing-person post created");
    closeMissingForm();
    poll();
  } catch (_) {
    toast("Could not post — check the Wi-Fi and try again");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Post"; }
  }
}

function openLightbox(src) {
  const lb = $("#lightbox");
  if (!lb) return;
  const img = lb.querySelector("img");
  if (img) img.src = src;
  lb.classList.remove("hidden");
}

function closeLightbox() {
  const lb = $("#lightbox");
  if (!lb) return;
  lb.classList.add("hidden");
  const img = lb.querySelector("img");
  if (img) img.removeAttribute("src");
}

/* ------------------------------------------------------------------- map */

let mapFloorId = null;
let mapImgSrc = "";

function renderMap(floors, people, sos, me) {
  const stage = $("#map-stage");
  if (!stage) return;
  const tabs = $("#map-floors");
  const img = $("#map-img");
  const pins = $("#map-pins");
  const empty = $("#map-empty");
  const count = $("#map-count");
  const hint = $("#map-hint");

  if (!floors || !floors.length) {
    if (tabs) tabs.textContent = "";
    if (img) { img.classList.add("hidden"); img.removeAttribute("src"); }
    if (pins) pins.textContent = "";
    if (empty) empty.classList.remove("hidden");
    if (count) count.textContent = "0 here";
    mapImgSrc = "";
    return;
  }
  if (empty) empty.classList.add("hidden");

  if (mapFloorId === null || !floors.some((f) => f.id === mapFloorId)) {
    const own = me && me.floor_id && floors.some((f) => f.id === me.floor_id);
    mapFloorId = own ? me.floor_id : floors[0].id;
  }

  if (tabs) {
    tabs.textContent = "";
    for (const f of floors) {
      const here = (people || []).filter((p) => p.floor_id === f.id).length;
      const btn = el("button", "map-floor" + (f.id === mapFloorId ? " active" : ""),
        f.name + (here ? ` (${here})` : ""));
      btn.addEventListener("click", () => {
        mapFloorId = f.id;
        renderMap(floors, people, sos, me);
      });
      tabs.append(btn);
    }
  }

  const floor = floors.find((f) => f.id === mapFloorId);
  const src = "/uploads/floors/" + floor.image;
  if (img && src !== mapImgSrc) {
    mapImgSrc = src;
    img.src = src;
    img.classList.remove("hidden");
  }

  if (pins) {
    pins.textContent = "";
    const onFloor = (people || []).filter((p) => p.floor_id === mapFloorId);
    for (const p of onFloor) {
      const mine = me && p.id === me.id;
      const pin = el("div", "map-pin " + (mine ? "me " : "") + (p.online ? "on" : "off"));
      pin.style.left = p.pos_x + "%";
      pin.style.top = p.pos_y + "%";
      pin.title = p.name + " · Rm " + p.room;
      pin.append(el("span", "dot"));
      pin.append(el("span", "tag", mine ? "You" : p.name));
      pins.append(pin);
    }
    for (const s of (sos || []).filter((s) => s.floor_id === mapFloorId)) {
      const pin = el("div", "map-pin sos");
      pin.style.left = s.pos_x + "%";
      pin.style.top = s.pos_y + "%";
      pin.title = "SOS · " + s.requester + " · Rm " + s.room;
      pin.append(el("span", "dot"));
      pin.append(el("span", "tag", "🆘 " + s.requester));
      pins.append(pin);
    }
    if (count) count.textContent = onFloor.length + " here";
    if (hint) hint.textContent = "Tap the map to move your pin on " + floor.name + ".";
  }
}

async function setMyLocation(floorId, x, y) {
  try {
    const res = await fetch("/api/location", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ floor_id: floorId, x, y }),
    });
    return res.ok;
  } catch (_) {
    return false;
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
    mutedUntil = (data.me && data.me.muted_until) || null;
    applyMute(mutedUntil);

    if (data.messages.length) appendMessages(data.messages);
    renderRequests(data.requests);
    renderMissing(data.missing || []);
    renderMap(data.floors || [], data.people || [], data.sos || [], data.me);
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

  const missingNew = $("#missing-new");
  if (missingNew) missingNew.addEventListener("click", openMissingForm);
  const missingCancel = $("#missing-cancel");
  if (missingCancel) missingCancel.addEventListener("click", closeMissingForm);
  const missingForm = $("#missing-form-el");
  if (missingForm) missingForm.addEventListener("submit", submitMissing);
  const sheet = $("#missing-form");
  if (sheet) {
    sheet.addEventListener("click", (ev) => {
      if (ev.target === sheet) closeMissingForm();
    });
  }
  const photoInput = $("#missing-photo");
  if (photoInput) {
    photoInput.addEventListener("change", () => {
      const file = photoInput.files && photoInput.files[0];
      const hint = $("#missing-photo-hint");
      photoBlob = null;
      photoJob = null;
      photoError = "";
      if (!file) {
        if (hint) hint.textContent = "";
        return;
      }
      if (!file.size) {
        photoError = "That photo is empty (still in iCloud/cloud?). " +
          "Download it, then try again.";
        if (hint) hint.textContent = photoError;
        return;
      }
      if (/hei[cf]/i.test(file.type || "") || /\.(heic|heif)$/i.test(file.name || "")) {
        photoError = "HEIC photos aren't supported — set the camera to " +
          "\"Most Compatible\" or pick a JPEG/PNG.";
        if (hint) hint.textContent = photoError;
        return;
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(file);
      const prev = $("#missing-preview");
      if (prev) { prev.src = previewUrl; prev.classList.remove("hidden"); }
      if (hint) hint.textContent = "Preparing photo…";

      photoJob = downscaleImage(file)
        .then((blob) => {
          photoBlob = blob;
          if (hint) hint.textContent = "Photo ready (" + Math.round(blob.size / 1024) + " KB)";
          return blob;
        })
        .catch(() => {
          const kind = file.type || "unknown type";
          const kb = Math.round((file.size || 0) / 1024);
          if (hint) {
            hint.textContent = "Couldn't resize (" + kind + ", " + kb +
              " KB) — sending the original photo.";
          }
          return null;
        });
    });
  }
  const mapStage = $("#map-stage");
  if (mapStage) {
    mapStage.addEventListener("click", async (ev) => {
      const img = $("#map-img");
      if (!mapFloorId || !img || img.classList.contains("hidden")) return;
      const rect = img.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ((ev.clientX - rect.left) / rect.width) * 100;
      const y = ((ev.clientY - rect.top) / rect.height) * 100;
      if (x < 0 || x > 100 || y < 0 || y > 100) return;
      const ok = await setMyLocation(mapFloorId, x, y);
      if (ok) { toast("Location updated"); poll(); }
      else toast("Could not update location");
    });
  }
  const lightbox = $("#lightbox");
  if (lightbox) lightbox.addEventListener("click", closeLightbox);

  startPolling();
  setInterval(refreshAgoTimes, 30000);
  setInterval(() => {
    if (!mutedUntil) return;
    if (new Date(mutedUntil).getTime() <= Date.now()) {
      mutedUntil = null;
      applyMute(null);
      return;
    }
    applyMute(mutedUntil);
  }, 1000);
});
