/* Warden console client */
"use strict";

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

const CAT = {
  water:   { label: "Water",   icon: "💧" },
  food:    { label: "Food",    icon: "🍞" },
  medical: { label: "Medical", icon: "🩺" },
  trapped: { label: "Trapped", icon: "🚨" },
  other:   { label: "Other",   icon: "❗" },
};

let lastChatId = 0;
let peopleSig = "";
let sosSig = "";
let alertSig = "";
let missingSig = "";
let toastTimer = null;

function toast(text) {
  const t = $("#toast");
  if (!t) return;
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2200);
}

function ago(iso) {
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

function fmtClock(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  let h = d.getHours();
  const ampm = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  return `${h}:${pad2(d.getMinutes())} ${ampm}`;
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

function refreshAgoTimes() {
  document.querySelectorAll(".ago[data-created]").forEach((node) => {
    node.textContent = ago(node.dataset.created);
  });
  document.querySelectorAll(".pmute[data-until]").forEach((node) => {
    const ms = muteLeft(node.dataset.until);
    if (ms <= 0) {
      node.remove();
      const row = node.closest(".prow");
      if (row) row.classList.remove("muted");
    } else {
      node.textContent = "muted " + muteLabel(node.dataset.until);
    }
  });
}

function initTabs() {
  document.querySelectorAll("#subtabs button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#subtabs button").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".sub").forEach((s) => s.classList.remove("active"));
      btn.classList.add("active");
      const target = $("#sub-" + btn.dataset.sub);
      if (target) target.classList.add("active");
    });
  });
}

function renderStats(s) {
  const box = $("#stats");
  if (!box) return;
  box.textContent = "";
  const items = [
    ["Online", s.online, "ok"],
    ["On Wi-Fi", s.devices === null || s.devices === undefined ? "—" : s.devices, ""],
    ["Open SOS", s.open, "warn"],
    ["Being helped", s.taken, ""],
    ["Done today", s.done_today, "dim"],
  ];
  for (const [label, value, cls] of items) {
    const card = el("div", "stat " + cls);
    card.append(el("div", "stat-val", String(value)), el("div", "stat-label", label));
    box.append(card);
  }
}

function muteLeft(iso) {
  if (!iso) return 0;
  return new Date(iso).getTime() - Date.now();
}

function muteLabel(iso) {
  const ms = muteLeft(iso);
  if (ms <= 0) return "";
  const mins = Math.ceil(ms / 60000);
  return mins >= 60 ? Math.ceil(mins / 60) + "h" : mins + "m";
}

function renderPeople(list) {
  const box = $("#people");
  if (!box) return;
  const sig = JSON.stringify(list.map((u) => [u.id, u.online, u.last_seen, u.muted_until]));
  if (sig === peopleSig) return;
  peopleSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "Nobody has joined yet."));
    return;
  }
  for (const u of list) {
    const muted = muteLeft(u.muted_until) > 0;
    const row = el("div", "prow" + (u.online ? " on" : "") + (muted ? " muted" : ""));
    row.append(
      el("span", "pdot"),
      el("span", "pname", u.name),
      el("span", "proom", "Rm " + u.room)
    );
    if (muted) {
      const badge = el("span", "pmute", "muted " + muteLabel(u.muted_until));
      badge.dataset.until = u.muted_until;
      row.append(badge);
    }
    row.append(el("span", "ptime", u.online ? "online" : ago(u.last_seen)));

    const sel = el("select", "timeout-select");
    sel.setAttribute("aria-label", "Timeout " + u.name);
    const options = [
      ["", "⏱ Timeout"],
      ["1", "1 min"],
      ["5", "5 min"],
      ["15", "15 min"],
      ["60", "1 hour"],
      ["0", "Allow chat"],
    ];
    for (const [value, label] of options) {
      const opt = el("option", "", label);
      opt.value = value;
      sel.append(opt);
    }
    sel.addEventListener("change", async () => {
      if (sel.value === "") return;
      const minutes = Number(sel.value);
      const ok = await post(`/api/admin/user/${u.id}/timeout`, { minutes });
      if (ok) {
        toast(minutes
          ? `${u.name} timed out for ${minutes} min`
          : `${u.name} can chat again`);
      }
      sel.value = "";
    });
    row.append(sel);
    box.append(row);
  }
}

function renderSos(list) {
  const box = $("#sos");
  if (!box) return;
  const sig = JSON.stringify(list.map((r) => [r.id, r.status, r.taker]));
  if (sig === sosSig) return;
  sosSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "No open SOS right now."));
    return;
  }
  for (const r of list) {
    const meta = CAT[r.category] || CAT.other;
    const card = el("div", "scard p-" + r.category);
    const top = el("div", "stop");
    top.append(
      el("span", "sico", meta.icon),
      el("span", "stitle", meta.label),
      el("span", "stag " + r.status, r.status === "taken" ? "being helped" : "open")
    );
    card.append(top);
    card.append(el("div", "swhere", "Room " + r.room + " · " + r.requester + " · " + ago(r.created_at)));
    if (r.note) card.append(el("div", "snote", r.note));
    if (r.taker) card.append(el("div", "swho", "🙋 " + r.taker + " is on it"));

    const done = el("button", "sdone", "Mark done ✅");
    done.addEventListener("click", () => post(`/api/admin/request/${r.id}/done`));
    card.append(done);
    box.append(card);
  }
}

function renderChat(list) {
  const box = $("#achat");
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  for (const m of list) {
    if (m.id <= lastChatId) continue;
    lastChatId = m.id;
    const wrap = el("div", "amsg" + (m.is_system ? " warden" : ""));
    const meta = el("div", "ameta");
    const who = el("span", "who",
      m.is_system ? "🛡️ Warden (you)" : `${m.name} · Rm ${m.room}`);
    const when = el("span", "when");
    const agoSpan = el("span", "ago", ago(m.created_at));
    agoSpan.dataset.created = m.created_at;
    when.append(agoSpan, document.createTextNode(` · ${fmtClock(m.created_at)} · ${fmtDate(m.created_at)}`));
    meta.append(who, document.createTextNode(" "), when);
    wrap.append(meta, el("div", "abody", m.body));
    box.append(wrap);
  }
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

function renderAlerts(list) {
  const box = $("#alert-history");
  if (!box) return;
  const sig = JSON.stringify(list.map((a) => [a.id, a.yes, a.no, a.responses.length]));
  if (sig === alertSig) return;
  alertSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "No alerts sent yet."));
    return;
  }
  for (const a of list) {
    const card = el("div", "acard " + a.kind);
    const head = el("div", "ahead");
    head.append(
      el("span", "akind", a.kind === "urgent" ? "🚨 Urgent" : "📋 Yes / No"),
      el("span", "atime", ago(a.created_at))
    );
    card.append(head, el("div", "atext", a.message));

    if (a.kind === "poll") {
      const counts = el("div", "acounts");
      counts.append(
        el("span", "yes", "✅ " + a.yes + " yes"),
        el("span", "no", "❌ " + a.no + " no")
      );
      card.append(counts);
      for (const r of a.responses.slice(0, 25)) {
        card.append(el("div", "aresp",
          `${r.name} · Rm ${r.room} → ${r.answer === "yes" ? "Yes" : "No"}`));
      }
    }
    box.append(card);
  }
}

/* --------------------------------------------------------------- missing */

function renderMissing(list) {
  const box = $("#amissing");
  if (!box) return;

  const sig = JSON.stringify(list.map((p) => [p.id, p.status, p.comments.length]));
  if (sig === missingSig) return;

  const drafts = {};
  let focusedPost = null;
  box.querySelectorAll(".mcard").forEach((card) => {
    const input = card.querySelector(".mcard-form input");
    if (input && input.value) drafts[card.dataset.id] = input.value;
    if (input && document.activeElement === input) focusedPost = card.dataset.id;
  });
  missingSig = sig;

  box.textContent = "";
  if (!list.length) {
    box.append(el("div", "empty", "No missing-person reports yet."));
    return;
  }
  for (const p of list) box.append(missingAdminCard(p, drafts[p.id] || ""));

  if (focusedPost) {
    const input = box.querySelector(`.mcard[data-id="${focusedPost}"] .mcard-form input`);
    if (input) { input.value = drafts[focusedPost] || ""; input.focus(); }
  }
}

function missingAdminCard(p, draft) {
  const card = el("div", "mcard" + (p.status === "found" ? " found" : ""));
  card.dataset.id = String(p.id);

  const head = el("div", "mcard-head");
  head.append(
    el("span", "mcard-name", p.name),
    el("span", "mcard-tag " + p.status, p.status === "found" ? "found ✅" : "missing")
  );
  card.append(head);

  const facts = [];
  if (p.age) facts.push("Age " + p.age);
  if (p.height) facts.push("Height " + p.height);
  facts.push("By " + p.reporter + " · Rm " + p.reporter_room);
  card.append(el("div", "mcard-facts", facts.join(" · ")));

  if (p.photo) {
    const img = el("img", "mcard-photo");
    img.src = "/uploads/missing/" + p.photo;
    img.alt = "Photo of " + p.name;
    img.loading = "lazy";
    card.append(img);
  }

  if (p.description) card.append(el("div", "mcard-desc", p.description));

  const when = el("div", "mcard-when");
  const agoSpan = el("span", "ago", ago(p.created_at));
  agoSpan.dataset.created = p.created_at;
  when.append(agoSpan, document.createTextNode(
    " · " + fmtClock(p.created_at) + " · " + fmtDate(p.created_at)));
  card.append(when);

  const comments = el("div", "mcard-comments");
  for (const c of p.comments) {
    const row = el("div", "mc-row" + (c.is_system ? " warden" : ""));
    row.append(
      el("div", "mc-meta",
        (c.is_system ? "🛡️ Warden" : `${c.name} · Rm ${c.room}`) + " · " + ago(c.created_at)),
      el("div", "mc-body", c.body)
    );
    comments.append(row);
  }
  if (comments.childNodes.length) card.append(comments);

  if (p.status !== "found") {
    const form = el("form", "mcard-form");
    const input = el("input");
    input.maxLength = 300;
    input.placeholder = "Reply as Warden…";
    if (draft) input.value = draft;
    const send = el("button", "mcard-send", "Send");
    form.append(input, send);
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const ok = await post(`/api/admin/missing/${p.id}/comment`, { body: text });
      if (ok) input.value = "";
    });
    card.append(form);

    const done = el("button", "mcard-done", "Mark found ✅");
    done.addEventListener("click", () => post(`/api/admin/missing/${p.id}/found`));
    card.append(done);
  }
  return card;
}

/* ------------------------------------------------------------------- map */

let amapFloorId = null;
let amapImgSrc = "";

function renderFloorList(floors) {
  const box = $("#floor-list");
  if (!box) return;
  box.textContent = "";
  if (!floors.length) {
    box.append(el("div", "empty", "No floor plans uploaded yet."));
    return;
  }
  for (const f of floors) {
    const row = el("div", "floor-row");
    row.append(el("span", "floor-row-name", f.name));
    const del = el("button", "floor-del", "Delete");
    del.addEventListener("click", async () => {
      if (!window.confirm(`Delete floor plan "${f.name}"?`)) return;
      const ok = await post(`/api/admin/floor/${f.id}/delete`);
      if (ok) toast("Floor deleted");
    });
    row.append(del);
    box.append(row);
  }
}

function renderMap(floors, people, sos) {
  const stage = $("#amap-stage");
  if (!stage) return;
  const tabs = $("#amap-floors");
  const img = $("#amap-img");
  const pins = $("#amap-pins");
  const empty = $("#amap-empty");
  const count = $("#amap-count");

  if (!floors || !floors.length) {
    if (tabs) tabs.textContent = "";
    if (img) { img.classList.add("hidden"); img.removeAttribute("src"); }
    if (pins) pins.textContent = "";
    if (empty) empty.classList.remove("hidden");
    if (count) count.textContent = "0 here";
    amapImgSrc = "";
    return;
  }
  if (empty) empty.classList.add("hidden");

  if (amapFloorId === null || !floors.some((f) => f.id === amapFloorId)) {
    amapFloorId = floors[0].id;
  }

  if (tabs) {
    tabs.textContent = "";
    for (const f of floors) {
      const here = (people || []).filter((p) => p.floor_id === f.id).length;
      const btn = el("button", "map-floor" + (f.id === amapFloorId ? " active" : ""),
        f.name + (here ? ` (${here})` : ""));
      btn.addEventListener("click", () => {
        amapFloorId = f.id;
        renderMap(floors, people, sos);
      });
      tabs.append(btn);
    }
  }

  const floor = floors.find((f) => f.id === amapFloorId);
  const src = "/uploads/floors/" + floor.image;
  if (img && src !== amapImgSrc) {
    amapImgSrc = src;
    img.src = src;
    img.classList.remove("hidden");
  }

  if (pins) {
    pins.textContent = "";
    const onFloor = (people || []).filter((p) => p.floor_id === amapFloorId);
    for (const p of onFloor) {
      const pin = el("div", "map-pin " + (p.online ? "on" : "off"));
      pin.style.left = p.pos_x + "%";
      pin.style.top = p.pos_y + "%";
      pin.title = p.name + " · Rm " + p.room;
      pin.append(el("span", "dot"));
      pin.append(el("span", "tag", p.name));
      pins.append(pin);
    }
    for (const s of (sos || []).filter((s) => s.floor_id === amapFloorId)) {
      const pin = el("div", "map-pin sos");
      pin.style.left = s.pos_x + "%";
      pin.style.top = s.pos_y + "%";
      pin.title = "SOS · " + s.requester + " · Rm " + s.room;
      pin.append(el("span", "dot"));
      pin.append(el("span", "tag", "🆘 " + s.requester));
      pins.append(pin);
    }
    if (count) count.textContent = onFloor.length + " here";
  }
}

async function post(url, payload) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!res.ok) throw new Error();
    poll();
    return true;
  } catch (_) {
    toast("Action failed");
    return false;
  }
}

async function poll() {
  try {
    const res = await fetch("/api/admin/state", {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (res.status === 401) { location.href = "/admin/login"; return; }
    if (!res.ok) throw new Error();

    const d = await res.json();
    renderStats(d.stats);
    renderPeople(d.users);
    renderSos(d.requests);
    renderMissing(d.missing || []);
    renderFloorList(d.floors || []);
    renderMap(d.floors || [], d.people || [], d.sos || []);
    renderChat(d.messages);
    renderAlerts(d.alerts);

    const online = $("#a-online");
    if (online) online.textContent = d.stats.online;
  } catch (_) {
    /* keep the last good view */
  }
}

async function sendAlert(kind) {
  const input = $("#alert-text");
  const message = input.value.trim();
  if (!message) { toast("Type a message first"); input.focus(); return; }

  const ok = await post("/api/admin/announce",
    { kind, message, duration_ms: 5000 });
  if (ok) {
    input.value = "";
    toast(kind === "urgent" ? "Urgent alert sent" : "Yes/No question sent");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  if (!$("#stats")) return; // not the admin page

  initTabs();

  const floorForm = $("#floor-form");
  if (floorForm) {
    floorForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const name = $("#floor-name").value.trim();
      const file = $("#floor-image").files && $("#floor-image").files[0];
      if (!name || !file) { toast("Name and image required"); return; }

      const fd = new FormData();
      fd.append("name", name);
      fd.append("image", file);
      const btn = floorForm.querySelector('button[type="submit"]');
      if (btn) { btn.disabled = true; btn.textContent = "Uploading…"; }
      try {
        const res = await fetch("/api/admin/floor", { method: "POST", body: fd });
        if (!res.ok) {
          let msg = "Upload failed";
          try {
            const data = await res.json();
            if (data && data.error) msg = data.error;
          } catch (_) { /* keep default */ }
          toast(msg);
          return;
        }
        floorForm.reset();
        toast("Floor plan uploaded");
        poll();
      } catch (_) {
        toast("Upload failed — check the connection");
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = "Upload floor plan"; }
      }
    });
  }

  const chatForm = $("#achat-form");
  if (chatForm) {
    chatForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = $("#achat-input");
      const body = input.value.trim();
      if (!body) return;
      input.value = "";
      post("/api/admin/chat", { body });
    });
  }

  const urgent = $("#send-urgent");
  if (urgent) urgent.addEventListener("click", () => sendAlert("urgent"));
  const pollBtn = $("#send-poll");
  if (pollBtn) pollBtn.addEventListener("click", () => sendAlert("poll"));

  poll();
  setInterval(poll, 2000);
  setInterval(refreshAgoTimes, 30000);
});
