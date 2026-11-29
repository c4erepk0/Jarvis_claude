// A.T.O.M. — дашборд. Без сборки и фреймворков: модули ES.
// Два режима: с сервером (REST + WebSocket к Python) и «только iPhone» — ядро работает прямо в Safari
// (core/*.js), память — GitHub-репозиторий с хранилищем Obsidian. Интерфейс один и тот же.
import { Reactor } from "./reactor.js?v=36";
import { Voice } from "./voice.js?v=36";
import { stagger } from "./motion.js?v=36";
import { BrainPicker } from "./brain-picker.js?v=36";
import { WindowManager } from "./windows.js?v=36";
import { esc, fmtDay, plural, todayISO } from "./util.js?v=36";

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const CLIENT = Math.random().toString(36).slice(2, 10);
const store = {
  get(k, d) { try { const v = localStorage.getItem(`jarvis.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`jarvis.${k}`, JSON.stringify(v)); } catch { /* приватный режим */ } },
};

let S = null;                 // состояние с сервера
let projects = [];            // живой статус проектов
let diag = null;
let taskView = "today";
let ws = null;
let greeted = false;
let local = null;             // ядро Atom в браузере (режим «только iPhone»)
let SA = null;                // модуль standalone.js
const reactor = new Reactor($("#reactor"));
const voice = new Voice({
  onCommand: (t) => send(t),
  onState: (s) => setMode(s),
  onLevel: (l) => reactor.setLevel(l),
  onHeard: (t) => { $("#heard").textContent = t; },
});

// ---------- API ----------
async function api(path, { method = "GET", body, form, timeout = 30000 } = {}) {
  if (local) {
    try { return await local.request(method, path, body || {}); }
    catch (e) { throw Object.assign(new Error(e.message || String(e)), { status: e.status, data: e.data }); }
  }
  const opts = { method, credentials: "same-origin", headers: {} };
  if (form) opts.body = form;
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers["Content-Type"] = "application/json"; }
  // зависший запрос на мобильной сети иначе оставляет интерфейс в «АНАЛИЗ» навсегда
  const ctrl = new AbortController();
  const ms = form ? Math.max(timeout, 120000) : timeout;
  const timer = setTimeout(() => ctrl.abort(), ms);
  opts.signal = ctrl.signal;
  let r;
  try { r = await fetch(path, opts); }
  catch (e) {
    if (e.name === "AbortError") throw Object.assign(new Error("сервер не ответил вовремя"), { status: 0, timeout: true });
    throw e;
  } finally { clearTimeout(timer); }
  if (r.status === 401) { showLogin(); throw new Error("нужен вход"); }
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error((data && data.error) || `HTTP ${r.status}`), { status: r.status, data });
  return data;
}

// ---------- загрузка ----------
async function boot() {
  const lines = ["> инициализация ядра…", "> подключение памяти: Obsidian", "> синхронизация каналов связи",
    "> калибровка голосового модуля", "> все системы в норме"];
  const log = $("#boot-log");
  for (const l of lines) { log.textContent += l + "\n"; await new Promise((r) => setTimeout(r, 170)); }
  const server = await fetch("api/session", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!server || server.standalone) {
    // сервера нет (GitHub Pages / с экрана «Домой») — Atom работает прямо на телефоне
    SA = await import("./standalone.js?v=36");
    document.body.classList.add("standalone");
    if (!SA.hasSettings()) { hideBoot(); openSettings(true); return; }
    try {
      local = await SA.createLocal(SA.loadSettings());
    } catch (e) {
      hideBoot();
      toast(`Не удалось открыть память: ${e.message}`, "error");
      openSettings(false, e.message);
      return;
    }
    await start();
    hideBoot();
    if (SA.needsSeed(local)) offerSeed();
    return;
  }
  const invite = new URLSearchParams(location.search).get("invite");
  if (invite) { hideBoot(); showGate("invite", invite); return; }
  if (server.role === "operator") { hideBoot(); startOperator(); return; }
  if (server.setup) { hideBoot(); showGate("setup"); return; }
  if (server.auth && !server.logged_in) {
    hideBoot();
    let wasOperator = false;
    try { wasOperator = localStorage.getItem("atom.role") === "operator"; } catch { /* приватный режим */ }
    if (wasOperator) $("#login-op").click(); else showLogin();   // здесь работал оператор — сразу его вход
    return;
  }
  try { localStorage.setItem("atom.role", "owner"); } catch { /* приватный режим */ }
  await start();
  hideBoot();
}

// ---------- первый запуск, приглашение, кабинет оператора ----------
async function startOperator() {
  document.querySelector("header.top")?.classList.add("hidden");
  const { OperatorApp } = await import("./operator-app.js?v=36");
  try { await new OperatorApp($("#opapp"), { api, toast }).start(); }
  catch (e) { toast(`Кабинет оператора: ${e.message}`, "error"); }
}

async function acceptInvite(text, password = "", password2 = null) {
  const { inviteToken } = await import("./team.js?v=36");
  const token = inviteToken(text);
  if (!token) throw new Error("Вставьте ссылку-приглашение целиком или код из неё");
  if (password2 !== null && password !== password2) throw new Error("Пароли не совпадают");
  await api("/api/invite/accept", { method: "POST", body: { token, password } });
  location.replace(location.pathname);              // без ?invite= в адресе — и сразу кабинет оператора
}

async function operatorLogin(name, password) {
  await api("/api/op-login", { method: "POST", body: { name, password } });
  location.replace(location.pathname);
}

async function showGate(mode, token = "") {
  const g = $("#gate");
  g.classList.remove("hidden");
  if (mode === "invite") {
    let name = "", hasPassword = false;
    try { ({ name, has_password: hasPassword } = await api(`/api/invite?token=${encodeURIComponent(token)}`)); }
    catch (e) {
      g.innerHTML = `<div class="gate-box panel"><div class="panel-h">Приглашение</div><p>${esc(e.message)}</p>
        <p class="muted">Попросите владельца прислать новую ссылку.</p><a class="btn ghost" href="./">На главную</a></div>`;
      return;
    }
    g.innerHTML = `<form class="gate-box panel" id="gate-accept"><div class="panel-h">Приглашение в Atom</div>
      <p>Вас приглашают как оператора: <b>${esc(name)}</b>.</p>
      <p class="muted">В кабинете — порученные вам задачи и встречи, свой список задач и заметки, общие проекты и чат с владельцем.</p>
      <p class="muted small">${hasPassword ? "Пароль у вас уже есть — можно задать новый или оставить поля пустыми." : "Придумайте пароль: с ним вы войдёте с телефона и других устройств (имя — «" + esc(name) + "»)."}</p>
      <input type="password" name="p1" placeholder="${hasPassword ? "Новый пароль (необязательно)" : "Пароль (от 6 символов)"}" ${hasPassword ? "" : "required minlength=\"6\""} autocomplete="new-password">
      <input type="password" name="p2" placeholder="Ещё раз" autocomplete="new-password">
      <button class="btn primary">Принять приглашение</button><p class="err" id="gate-err"></p></form>`;
    $("#gate-accept").addEventListener("submit", (e) => {
      e.preventDefault();
      acceptInvite(token, e.target.p1.value, e.target.p2.value).catch((err) => { $("#gate-err").textContent = err.message; });
    });
    return;
  }
  g.innerHTML = `<div class="gate-wrap"><div class="gate-logo">A.T.O.M.</div><h2>Кто вы?</h2>
    <div class="gate-cards">
      <form class="gate-box panel" id="gate-owner"><div class="panel-h">Я владелец</div>
        <p class="muted">Полный доступ: задачи, финансы, проекты, память, команда. Задайте пароль — тогда можно приглашать операторов.</p>
        <input type="password" name="p1" placeholder="Пароль (от 6 символов)" minlength="6" autocomplete="new-password">
        <input type="password" name="p2" placeholder="Ещё раз" autocomplete="new-password">
        <button class="btn primary">Войти как владелец</button>
        <button type="button" class="link" id="gate-open">Без пароля — Atom только у меня на компьютере</button>
        <p class="err" id="gate-owner-err"></p></form>
      <div class="gate-box panel" id="gate-op-box"><div class="panel-h">Я оператор</div>
        <div class="seg" id="gate-op-seg"><button type="button" data-m="login" class="on">Имя и пароль</button><button type="button" data-m="link">Приглашение</button></div>
        <form id="gate-op-login" class="gate-sub"><input name="name" placeholder="Имя" autocomplete="username" required>
          <input name="password" type="password" placeholder="Пароль" autocomplete="current-password" required>
          <button class="btn">Войти как оператор</button></form>
        <form id="gate-op" class="gate-sub hidden"><p class="muted">Впервые? Вставьте ссылку-приглашение от владельца (или просто откройте её).</p>
          <input name="link" placeholder="https://…/?invite=…" autocomplete="off" required>
          <button class="btn">Дальше</button></form>
        <p class="err" id="gate-op-err"></p></div>
    </div></div>`;
  $("#gate-owner").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, p1 = f.p1.value, p2 = f.p2.value;
    if (p1.length < 6) { $("#gate-owner-err").textContent = "Пароль — от 6 символов (или войдите без пароля)"; return; }
    if (p1 !== p2) { $("#gate-owner-err").textContent = "Пароли не совпадают"; return; }
    try { await api("/api/setup", { method: "POST", body: { mode: "password", password: p1 } }); g.classList.add("hidden"); await start(); }
    catch (err) { $("#gate-owner-err").textContent = err.message; }
  });
  $("#gate-open").addEventListener("click", async () => {
    try { await api("/api/setup", { method: "POST", body: { mode: "open" } }); g.classList.add("hidden"); await start(); }
    catch (err) { $("#gate-owner-err").textContent = err.message; }
  });
  $("#gate-op-seg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-m]"); if (!b) return;
    $$("#gate-op-seg button").forEach((x) => x.classList.toggle("on", x === b));
    $("#gate-op-login").classList.toggle("hidden", b.dataset.m !== "login");
    $("#gate-op").classList.toggle("hidden", b.dataset.m !== "link");
  });
  $("#gate-op-login").addEventListener("submit", (e) => {
    e.preventDefault();
    operatorLogin(e.target.name.value, e.target.password.value).catch((err) => { $("#gate-op-err").textContent = err.message; });
  });
  $("#gate-op").addEventListener("submit", async (e) => {
    e.preventDefault();
    const { inviteToken } = await import("./team.js?v=36");
    const t = inviteToken(e.target.link.value);
    if (!t) { $("#gate-op-err").textContent = "Вставьте ссылку-приглашение целиком или код из неё"; return; }
    showGate("invite", t);                         // дальше — задать пароль
  });
}
function hideBoot() { $("#boot").classList.add("off"); setTimeout(() => $("#boot").remove(), 700); }

function showLogin() {
  $("#login").classList.remove("hidden");
  $("#login-code").focus();
}
$("#login-op").addEventListener("click", () => { $("#login").classList.add("hidden"); showGate("setup").then(() => {
  $("#gate-owner")?.remove();
  document.querySelector(".gate-wrap h2").textContent = "Вход оператора";
  document.querySelector(".gate-wrap").insertAdjacentHTML("beforeend", `<p><a class="link" href="./">← Я владелец</a></p>`);
}); });
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-err").textContent = "";
  try {
    await api("/api/login", { method: "POST", body: { code: $("#login-code").value } });
    $("#login").classList.add("hidden");
    const s = await api("/api/session");
    if (s.role === "operator") { startOperator(); return; }
    await start();
  } catch (err) { $("#login-err").textContent = err.message; }
});

async function start() {
  await loadState(true);
  stagger($$(".layout .panel, .layout .reactor-wrap, .layout .command"));   // панели появляются по очереди
  if (local) {
    local.on(handleEvent);
    chip("#chip-sync", "on");
    setInterval(() => local.tick().catch(() => {}), 5000);
    setInterval(() => api("/api/diagnostics").then(renderDiag).catch(() => {}), 30000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") local.tick({ pollEvery: 0 }).catch(() => {});
    });
  } else connect();
  loadProjects();
  loadApps();
  loadMeetings();
  loadTeamBadge();
  setInterval(loadProjects, 120000);
  setInterval(() => loadWeather(), 15 * 60000);
  loadWeather();
  api("/api/diagnostics").then(renderDiag).catch(() => {});
  say(`${greeting()}, ${S.title}. A.T.O.M. на связи. ${S.llm ? "" : "Работаю в режиме команд."}`, { speak: false });
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Доброй ночи" : h < 12 ? "Доброе утро" : h < 18 ? "Добрый день" : h < 23 ? "Добрый вечер" : "Доброй ночи";
}

let stateTimer = null;
async function loadState(first = false) {
  S = await api("/api/state");
  if (first) {
    voice.wake = (S.voice.wake_word || "атом").toLowerCase();
    voice.serverTTS = S.voice.server;
    if (SA) voice.preferredVoice = SA.loadSettings().voiceName;
    voice.muted = S.voice.muted || store.get("muted", false);
    $("#opt-mute").checked = voice.muted;
    renderLog(S.events);
  }
  renderAll();
}
function refreshSoon(what) {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    loadState().catch(() => {});
    if (what === "projects" || what === "all") { loadProjects(); loadApps(); }
    if (what === "tasks" || what === "all") loadMeetings();
  }, 250);
}
async function loadProjects() {
  try { projects = await api("/api/projects"); renderProjects(); } catch { /* офлайн */ }
}
async function loadWeather() {
  try {
    const w = (await api("/api/weather")).weather;
    if (w) $("#weather").innerHTML = `<b>${w.temp > 0 ? "+" : ""}${w.temp}°</b> ${esc(w.city)}<br><span class="muted">${esc(w.text)} · ${w.min}…${w.max}°</span>`;
  } catch { /* нет сети */ }
}

// ---------- WebSocket ----------
let wsDelay = 1000;
function connect() {
  if (document.hidden) return;                  // в фоне не долбим сервер; вернёмся по visibilitychange
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => { wsDelay = 1000; chip("#chip-sync", "on"); };
  ws.onclose = () => {
    chip("#chip-sync", "bad");
    if (document.hidden) return;
    const wait = wsDelay;
    wsDelay = Math.min(30000, Math.round(wsDelay * 1.8));   // backoff: 1с → 30с, без шквала запросов
    setTimeout(connect, wait);
  };
  ws.onmessage = (m) => {
    let e; try { e = JSON.parse(m.data); } catch { return; }
    handleEvent(e);
  };
}
addEventListener("visibilitychange", () => {
  if (!document.hidden && (!ws || ws.readyState > WebSocket.OPEN)) { wsDelay = 1000; connect(); }
});

function handleEvent(e) {
    const d = e.data || {};
    switch (e.type) {
      case "refresh":
        refreshSoon(d.what);
        if (d.what === "notes" || d.what === "memory") notes?.refresh();
        if (["notes", "memory", "tasks", "projects", "all"].includes(d.what)) fm?.refresh();
        break;
      case "open_note": openNote(d.path); break;
      case "open_files": openFiles(); break;
      case "open_map": openWindow("map", d); break;
      case "open_globe": openGlobe(); break;
      case "appdata": wins.get("viewer")?.onAppData(d); break;
      case "news": {
        const globe = wins.get("globe");
        globe?.onNews(d);
        if (!globe?.isOpen) for (const it of (d.items || []).filter((i) => i.economic).slice(0, 2)) addLog({ type: "log", ts: e.ts, data: { text: `🌐 Прогноз: ${it.title}` } });
        break;
      }
      case "chat":
        if (d.message?.from === "operator") { toast(`${d.name}: ${d.message.text.slice(0, 140)}`, "info"); loadTeamBadge(); }
        wins.get("team")?.onEvent("chat", d);
        break;
      case "operators": wins.get("team")?.onEvent("operators", d); loadTeamBadge(); break;
      case "open_project": openFiles({ kind: "project", name: d.name }); break;
      case "open_synthesis": openFiles({ kind: "synthesis", name: null }); break;
      case "vault":
        notes?.refresh();
        fm?.refresh();
        chip("#chip-sync", "on", true);
        addLog({ type: "log", ts: e.ts, data: { text: `Obsidian: изменено заметок — ${d.count}` } });
        break;
      case "reply":
        if (d.client && d.client === CLIENT) break;
        $("#heard").textContent = `${d.via === "telegram" ? "✈ " : ""}${d.request || ""}`;
        showReply(d, { speak: false });
        break;
      case "alert": onAlert(d, e.ts); break;
      case "log": addLog(e); break;
      case "diag": renderDiag(d); break;
      case "pending": refreshSoon("pending"); break;
      case "focus": S.focus_until = d.until; renderFocus(); break;
      case "voice": voice.muted = d.muted; $("#opt-mute").checked = d.muted; renderChips(); break;
      case "tool": setMode("thinking"); $("#heard").textContent = `⚙ ${toolName(d.name)}…`; break;
      case "workshop": workshop(d); break;
      case "job": workshop({ text: `— ${d.project}: ${d.status} ${d.result ? "· " + d.result.slice(0, 300) : ""}` });
        toast(`Мастерская: ${d.project} — ${d.status === "done" ? "готово" : d.status}`, d.status === "done" ? "ok" : "warn"); break;
      case "sync": chip("#chip-sync", d.ok ? "on" : "bad"); if (!d.ok) $("#chip-sync").title = `Синхронизация: ${d.error}`; break;
      default: break;
    }
}
const TOOL_NAMES = { memory_search: "ищу в памяти", tasks_list: "смотрю задачи", task_add: "записываю задачу",
  map_open: "открываю карту", meetings: "смотрю встречи", money_add: "записываю операцию", finance_report: "считаю финансы", finance_analytics: "анализирую финансы",
  assets_report: "оцениваю активы", projects_status: "проверяю проекты",
  memory_remember: "запоминаю", note_read: "читаю заметку", web_search: "ищу в интернете", project_delegate: "готовлю поручение",
  notes_list: "смотрю заметки", note_show: "открываю заметку", note_create: "создаю заметку", note_edit: "правлю заметку",
  note_move: "перекладываю заметку", note_delete: "готовлю удаление", project_create: "создаю проект",
  project_update: "меняю проект", project_overview: "смотрю проект" };
const toolName = (n) => TOOL_NAMES[n] || n;

// ---------- диалог ----------
async function send(text, { source = "dashboard" } = {}) {
  text = text.trim();
  if (!text) return;
  voice.unlock();
  $("#heard").textContent = text;
  setMode("thinking");
  try {
    const note = notes?.path && !$("#holo").classList.contains("hidden") ? notes.path : undefined;
    const r = await api("/api/command", { method: "POST", body: { text, source, client: CLIENT, note } });
    showReply(r);
  } catch (e) {
    showReply({ text: `Связь потеряна: ${e.message}`, kind: "error", speech: "" });
  }
}

function showReply(r, { speak = true } = {}) {
  const said = $("#said");
  said.className = `said ${r.kind || ""}`;
  typeText(said, r.text || "");
  if (r.confirm) renderConfirms([r.confirm]);
  if (r.kind === "error") setMode("error"); else setMode(r.kind === "warn" ? "alert" : "idle");
  if (speak && r.speech !== "") say(r.speech ?? r.text);
}

function say(text, { speak = true } = {}) {
  if (!speak) { typeText($("#said"), text); return; }
  if (!voice.muted) voice.say(text);
}

let typing = null;
function typeText(el, text) {
  clearInterval(typing);
  el.textContent = "";
  let i = 0;
  const step = Math.max(1, Math.ceil(text.length / 90));
  typing = setInterval(() => { i += step; el.textContent = text.slice(0, i); if (i >= text.length) clearInterval(typing); }, 16);
}

function setMode(m) {
  const labels = { idle: "ОЖИДАНИЕ", listening: voice.wakeMode ? `СЛУШАЮ «${voice.wake.toUpperCase()}»` : "СЛУШАЮ",
    armed: "СЛУШАЮ…", thinking: "АНАЛИЗ", speaking: "ГОВОРЮ", alert: "ВНИМАНИЕ", error: "СБОЙ", denied: "НЕТ ДОСТУПА К МИКРОФОНУ" };
  reactor.setState({ armed: "listening", denied: "error" }[m] || m);
  $("#reactor-state").textContent = labels[m] || "";
  $("#btn-mic").classList.toggle("live", m === "listening" || m === "armed");
  if (m === "denied") toast("Браузер не дал доступ к микрофону.", "error");
}

function onAlert(d, ts) {
  toast(d.text, d.level);
  addLog({ type: "alert", ts, data: d });
  const focus = S && S.focus_until && S.focus_until * 1000 > Date.now();
  if (d.speak && (!focus || d.level === "error")) voice.say(d.text);
  if (d.level === "error") setMode("error");
}

// ---------- отрисовка ----------
function renderAll() {
  if (!S) return;
  renderChips(); renderTasks(); renderProtocols(); renderFacts(); renderFinance(); renderConfirms(); renderFocus();
  if (!projects.length) renderProjects();
  updateMetrics();
}

function chip(sel, cls, flash = false) {
  const el = $(sel);
  el.classList.remove("on", "warn", "bad");
  if (cls) el.classList.add(cls);
  if (flash) { el.style.boxShadow = "0 0 14px var(--holo)"; setTimeout(() => { el.style.boxShadow = ""; }, 600); }
}
let brainPicker = null;
function renderChips() {
  if (!brainPicker && $("#btn-brain")) {
    brainPicker = new BrainPicker($("#btn-brain"), { api, toast, onSettings: () => openWindow("system"),
      onChange: () => refreshSoon("brain") });
  }
  brainPicker?.render(S);
  chip("#chip-brain", S.llm ? "on" : "warn");
  $("#chip-brain").title = S.llm ? `${S.brain || "Claude"}: ${S.model}` : "Модель не подключена — только команды";
  chip("#chip-voice", voice.muted ? "warn" : "on");
  chip("#chip-tg", S.telegram ? "on" : "");
}

function dueLabel(t) {
  if (!t.due) return "";
  const today = S.now.slice(0, 10);
  if (t.due < today) return `<div class="t-meta over">ПРОСРОЧЕНО · ${t.due.slice(5)}</div>`;
  if (t.due === today) return `<div class="t-meta today">СЕГОДНЯ</div>`;
  const d = new Date(t.due + "T00:00");
  return `<div class="t-meta">${d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" }).toUpperCase()}</div>`;
}
function renderTasks() {
  const list = taskView === "today" ? S.tasks.today : taskView === "week" ? S.tasks.week : S.tasks.nodate;
  const done = taskView === "today" ? S.tasks.done_today : [];
  const sm = S.tasks.summary;
  $("#tasks-meta").textContent = `${sm.open} ОТКР · ${sm.done_today} ГОТОВО${sm.overdue ? ` · ${sm.overdue} ПРОСР` : ""}`;
  const items = [...list, ...done].filter((t) => !(t.tags || []).includes("встреча"));   // встречи — в своей панели
  $("#tasks-list").innerHTML = items.length ? items.map((t) => `
    <li class="task ${t.status === "done" ? "done" : ""} prio-${t.priority}" data-id="${esc(t.id)}">
      <button class="check" aria-label="Выполнено" ${t.status === "done" ? "disabled" : ""}></button>
      <div class="t-text">${esc(t.text)}${t.tags.map((g) => `<span class="tag">#${esc(g)}</span>`).join("")}</div>
      ${dueLabel(t)}
    </li>`).join("") : `<li class="empty">${taskView === "today" ? "На сегодня задач нет. Можно выдохнуть." : "Пусто."}</li>`;
}
$("#tasks-list").addEventListener("click", async (e) => {
  const btn = e.target.closest(".check");
  if (!btn) return;
  const li = btn.closest(".task");
  li.classList.add("done");
  try { await api(`/api/tasks/${encodeURIComponent(li.dataset.id)}/status`, { method: "POST", body: { status: "done" } }); }
  catch (err) { li.classList.remove("done"); toast(err.message, "error"); }
});
$("#tasks-seg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  taskView = b.dataset.view;
  $$("#tasks-seg button").forEach((x) => x.classList.toggle("on", x === b));
  renderTasks();
});
$("#task-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#task-input").value.trim();
  if (v) { send(`добавь задачу ${v}`); $("#task-input").value = ""; }
});

function renderProtocols() {
  $("#protocols").innerHTML = S.protocols.map((p) => `
    <button class="btn ghost proto" data-name="${esc(p.name)}">${esc(p.title)}<small>${esc(p.description)}</small></button>`).join("");
}
$("#protocols").addEventListener("click", (e) => {
  const b = e.target.closest(".proto"); if (b) send(`протокол ${b.dataset.name}`);
});

function renderFacts(hits) {
  $("#memory-meta").textContent = `${S.memory.notes} ЗАМЕТОК`;
  if (hits) {
    $("#facts").innerHTML = hits.length ? hits.map((h) => `<li class="hit" data-path="${esc(h.path)}"><b>${esc(h.title)}</b><small>${esc(h.snippet)}</small></li>`).join("")
      : `<li class="empty">Ничего не нашлось.</li>`;
    return;
  }
  const facts = [...S.memory.facts].reverse();
  $("#facts").innerHTML = facts.length ? facts.map((f) => `<li>${esc(f.text)}<small>${esc(f.date || "")}</small></li>`).join("")
    : `<li class="empty">Скажите «запомни, что…» — и я сохраню это в Obsidian.</li>`;
}
$("#mem-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#mem-q").value.trim();
  if (!q) { renderFacts(); return; }
  const r = await api(`/api/memory?q=${encodeURIComponent(q)}`);
  renderFacts(r.hits);
});
$("#facts").addEventListener("click", (e) => { const li = e.target.closest(".hit"); if (li) openNote(li.dataset.path); });

// финансы — приложение из каталога (окно finance.js): при новых операциях открытое окно обновляется
// ---------- окна: один менеджер на всё приложение ----------
// Раньше каждый экран повторял «загрузить модуль → создать → показать → закрыть», а Esc знал про каждое окно
// отдельно. Теперь окна регистрируются здесь, создаются лениво и на экране всегда одно.
const wins = new WindowManager();
const openWindow = (id, arg) => wins.open(id, arg).catch((err) => { toast(err.message, "error"); return null; });

wins.register("finance", { load: async () => new (await import("./finance.js?v=36")).FinanceWindow($("#fw"),
  { api, toast, store, openNote, today: () => todayISO(S?.now) }) });
wins.register("map", { load: async () => new (await import("./map.js?v=36")).MapWindow($("#mw"),
  { api, toast, store, speak: (t) => { if (!voice.muted) voice.say(t); } }) });
wins.register("exchange", { load: async () => new (await import("./exchange.js?v=36")).ExchangeWindow($("#xw"),
  { api, toast, mode: "owner" }) });
wins.register("team", { load: async () => new (await import("./team-admin.js?v=36")).TeamWindow($("#ow"),
  { api, toast, store, today: () => todayISO(S?.now), standalone: Boolean(local) }) });
wins.register("apps", { load: async () => {
  const { AppsWindow } = await import("./apps-window.js?v=36");
  const w = new AppsWindow($("#aw"), { api, toast, standalone: Boolean(local), launch: launchApp,
    openApp: (app) => openWindow("viewer", app),
    openPage: (a) => (a.kind === "project" ? openFiles({ kind: "project", name: a.name }) : openNote(a.note)) });
  new MutationObserver(() => markTab()).observe($("#aw"), { attributes: true, attributeFilter: ["class"] });
  return w;
} });
wins.register("viewer", { load: async () => new (await import("./app-viewer.js?v=36")).AppViewer($("#av"),
  { api, toast }) });
wins.register("globe", { load: async () => new (await import("./globe.js?v=36")).GlobeWindow($("#gw"),
  { api, toast, store }) });
wins.register("system", { load: async () => new (await import("./system.js?v=36")).SystemWindow($("#sysw"),
  { api, toast, store, standalone: Boolean(local), device: () => api("/api/diagnostics"),
    settings: () => openSettings(false) }) });
wins.register("journal", { load: async () => new (await import("./journal.js?v=36")).JournalWindow($("#jw"),
  { api, toast }) });
wins.register("calendar", { load: async () => new (await import("./calendar.js?v=36")).CalendarWindow($("#calw"),
  { api, toast }) });
wins.register("files", { load: () => fileManager() });

/** Открыть своё окно по id каталога. Особые случаи — только там, где нужен другой режим или проверка. */
function openTeam(opts) {
  return openWindow("team", opts).then((w) => { if (w) loadTeamBadge(); return w; });
}
function openFiles(view) { return openWindow("files", view); }
function openExchange() {
  if (local) { toast("«Обмен файлами» работает с сервером Atom: файлы лежат на нём", "warn"); return null; }
  return openWindow("exchange");
}
function openGlobe() {
  if (local) { toast("«Глобус» работает с сервером Atom: из браузера ленты новостей недоступны", "warn"); return null; }
  return openWindow("globe");
}

// финансы — приложение из каталога (окно finance.js): при новых операциях открытое окно обновляется
let finTimer = null;
function renderFinance() {
  const win = wins.get("finance");
  if (!win?.isOpen) return;
  clearTimeout(finTimer);
  finTimer = setTimeout(() => win.reload({ quotes: false }).catch(() => {}), 300);
}

$("#meet-open").addEventListener("click", () => openTeam({ tab: "meet" }));
async function loadTeamBadge() {
  if (local) return;
  try {
    const r = await api("/api/admin/operators");
    const n = r.operators.reduce((s, o) => s + (o.unread || 0), 0);
    $("#team-badge").textContent = n || ""; $("#team-badge").classList.toggle("hidden", !n);
  } catch { /* старый сервер */ }
}

// встречи на главной: ближайшие, отметить «состоялась»
async function loadMeetings() {
  let m;
  try { m = await api("/api/meetings"); } catch { return; }
  const today = todayISO(S.now);
  $("#meet-meta").textContent = m.today ? `${m.today} СЕГОДНЯ` : m.upcoming.length ? `${m.upcoming.length} ВПЕРЕДИ` : "";
  $("#meet-list").innerHTML = m.upcoming.slice(0, 6).map((x) => `<li class="task meet" data-id="${esc(x.id)}">
    <button class="check" aria-label="Состоялась"></button>
    <div class="t-text"><b>${esc(x.title)}</b><small class="muted">${x.due ? esc(fmtDay(x.due)) : ""}${x.time ? ` · ${esc(x.time)}` : ""}${x.place ? ` · 📍 ${esc(x.place)}` : ""}</small></div>
    <div class="t-meta ${x.due && x.due < today ? "over" : x.due === today ? "today" : ""}">${x.due === today ? "СЕГОДНЯ" : ""}</div></li>`).join("")
    || `<li class="empty">Встреч не назначено. «⤢» — назначить, или задача с тегом #встреча.</li>`;
}
$("#meet-list").addEventListener("click", async (e) => {
  const b = e.target.closest(".check"); if (!b) return;
  const li = b.closest("[data-id]");
  li.classList.add("done");
  try { await api(`/api/tasks/${encodeURIComponent(li.dataset.id)}/status`, { method: "POST", body: { status: "done" } }); toast("Встреча отмечена", "ok"); loadMeetings(); }
  catch (err) { li.classList.remove("done"); toast(err.message, "error"); }
});

// каталог приложений: встроенные приложения (apps-catalog.js) и свои программы
function loadApps() { const win = wins.get("apps"); if (win?.isOpen) win.reload(); }
/** Встроенное приложение из каталога: graph — голограмма, остальные — окно с тем же id. */
function launchApp(id) {
  if (id === "graph") return openHolo();
  if (id === "exchange") return openExchange();
  if (id === "globe") return openGlobe();
  return openWindow(id);
}
$("#btn-apps").addEventListener("click", () => openWindow("apps"));

function ciBadge(ci) {
  if (!ci) return `<span class="badge">CI —</span>`;
  if (ci.status !== "completed") return `<span class="badge run">CI ИДЁТ</span>`;
  const ok = ci.conclusion === "success";
  return `<span class="badge ${ok ? "ok" : "bad"}">CI ${ok ? "OK" : esc((ci.conclusion || "FAIL").toUpperCase())}</span>`;
}
const PROJECT_STATUS = { idea: "идея", active: "в работе", paused: "на паузе", done: "завершён" };
function renderProjects() {
  const list = projects.length ? projects : (S ? S.projects : []);
  if (!list.length) { $("#projects").innerHTML = `<p class="empty">Проектов пока нет: «＋» сверху или заметка в Projects/.</p>`; return; }
  $("#projects").innerHTML = list.map((p) => {
    const gh = p.github || {}, st = p.stats && !p.stats.error ? p.stats : null;
    const h = p.health;
    const dot = h ? (h.ok ? "ok" : "bad") : gh.ci && gh.ci.status !== "completed" ? "run" : gh.url ? "ok" : "";
    // Короткая строка фактов вместо трёх больших KPI: карточка занимает втрое меньше места.
    const facts = [];
    if (p.repo || gh.url) {
      const issues = (gh.issues || []).length;
      facts.push(`${(gh.pulls || []).length} PR`, `${issues} ${plural(issues, ["задача", "задачи", "задач"])}`);
    }
    if (st) {
      if ("users" in st) facts.push(`${st.users} ${plural(st.users, ["пользователь", "пользователя", "пользователей"])}`);
      if ("active_subs" in st) facts.push(`${st.active_subs} ${plural(st.active_subs, ["подписка", "подписки", "подписок"])}`);
      if ("new_users_24h" in st) facts.push(`+${st.new_users_24h} за сутки`);
      if ("stars_24h" in st) facts.push(`★ ${st.stars_24h}`);
    }
    if (h && h.latency_ms) facts.push(`${h.latency_ms} мс`);
    const c = gh.last_commit;
    const status = PROJECT_STATUS[p.status];
    return `<article class="proj" data-name="${esc(p.name)}">
      <div class="proj-h">${dot ? `<span class="dot ${dot}"></span>` : ""}<span class="proj-name">${esc(p.name)}</span>
        ${status && p.status !== "active" ? `<span class="proj-status ${esc(p.status)}">${esc(status)}</span>` : ""}
        ${gh.url || p.repo ? ciBadge(gh.ci) : ""}</div>
      ${p.description ? `<div class="proj-desc">${esc(p.description)}</div>` : ""}
      ${facts.length ? `<div class="proj-facts">${esc(facts.join(" · "))}</div>` : ""}
      ${c ? `<div class="proj-commit" title="${esc(c.message)}">⎇ ${esc(c.sha)} ${esc(c.message)}</div>` : ""}
      ${p.github_error ? `<div class="proj-err">⚠ ${esc(p.github_error)}</div>` : ""}
      ${st && (st.open_reports || st.pending_devs || st.pending_apps) ? `<div class="proj-err">⚑ ждут вас: жалобы ${st.open_reports || 0}, заявки ${st.pending_devs || 0}, приложения ${st.pending_apps || 0}</div>` : ""}
      ${h && h.ok === false ? `<div class="proj-err">⚠ сервис не отвечает${h.status ? ` (HTTP ${h.status})` : ""}</div>` : ""}
      <div class="proj-actions">
        ${gh.url ? `<a class="btn ghost" href="${esc(gh.url)}" target="_blank" rel="noopener">GitHub</a>` : ""}
        ${p.deploy_workflow ? `<button class="btn warn" data-act="deploy">Деплой</button>` : ""}
        <button class="btn ghost" data-act="page">Открыть</button>
      </div></article>`;
  }).join("");
}
$("#projects").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const name = b.closest(".proj").dataset.name;
  if (b.dataset.act === "page") openFiles({ kind: "project", name });
  if (b.dataset.act === "deploy") {
    try { const r = await api(`/api/projects/${encodeURIComponent(name)}/deploy`, { method: "POST", body: {} }); renderConfirms([r.confirm]); }
    catch (err) { toast(err.message, "error"); }
  }
});
$("#projects-new").addEventListener("click", async () => { (await fileManager()).newProject(); });
$("#mem-files").addEventListener("click", () => openFiles());
$("#projects-refresh").addEventListener("click", () => { $("#projects").style.opacity = ".5"; loadProjects().finally(() => { $("#projects").style.opacity = ""; }); });

function delegateForm(name) {
  modal(`ПОРУЧЕНИЕ · ${name.toUpperCase()}`, `
    <form id="dlg-form">
      <div class="form-row"><label>ЧТО СДЕЛАТЬ</label><textarea id="dlg-task" required placeholder="Например: добавить экспорт статистики в CSV для админа, с тестом"></textarea></div>
      <div class="form-row"><label>КАК</label><select id="dlg-mode">
        <option value="github">Задача для @claude на GitHub — он сделает PR</option>
        <option value="local">Claude Code на этом компьютере (папка path из заметки)</option></select></div>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>ОТМЕНА</button><button class="btn primary">ДАЛЕЕ</button></div>
    </form>`);
  $("#dlg-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api(`/api/projects/${encodeURIComponent(name)}/delegate`, { method: "POST",
        body: { task: $("#dlg-task").value, mode: $("#dlg-mode").value } });
      closeModal();
      renderConfirms([r.confirm]);
    } catch (err) { toast(err.message, "error"); }
  });
}

function renderConfirms(extra = []) {
  const items = new Map();
  for (const p of [...(S ? S.pending : []), ...extra]) if (p) items.set(p.id, p);
  $("#confirms").innerHTML = [...items.values()].map((p) => `
    <div class="confirm" data-id="${esc(p.id)}"><p><b>ТРЕБУЕТСЯ ПОДТВЕРЖДЕНИЕ</b>${esc(p.title)}</p>
      <button class="btn warn" data-c="yes">ПОДТВЕРДИТЬ</button><button class="btn ghost" data-c="no">✕</button></div>`).join("");
}
$("#confirms").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-c]"); if (!b) return;
  const card = b.closest(".confirm"), id = card.dataset.id;
  card.remove();
  if (S) S.pending = S.pending.filter((p) => p.id !== id);
  const r = await api(`/api/${b.dataset.c === "yes" ? "confirm" : "cancel"}/${id}`, { method: "POST", body: {} });
  showReply(r);
});

// показатели сервера — в приложении «Настройки и диагностика»; здесь — только нагрузка для дуги ядра
function renderDiag(d) {
  if (!d) return;
  diag = { cpu: d.mode === "device" ? Math.round((d.load || 0) * 100) : d.cpu || 0 };
  updateMetrics();
}

// ---------- настройки (режим «только iPhone») ----------
function openSettings(first = false, error = "") {
  const s = SA.loadSettings();
  const tokens = Object.entries(s.statsTokens || {}).map(([k, v]) => `${k}=${v}`).join("\n");
  const voices = ("speechSynthesis" in window ? speechSynthesis.getVoices() : []).filter((v) => /^(ru|en-GB)/.test(v.lang));
  modal(first ? "ПЕРВЫЙ ЗАПУСК · НАСТРОЙКА" : "НАСТРОЙКИ", `
    ${first ? `<p>Jarvis работает прямо на iPhone. Память — ваше хранилище Obsidian в приватном репозитории GitHub
      (на телефоне его синхронизирует плагин <b>Obsidian Git</b>). Ключи хранятся только на этом устройстве.
      Можно начать без настройки — в демо-режиме заметки останутся в браузере.</p>` : ""}
    ${error ? `<p class="err">${esc(error)}</p>` : ""}
    <form id="set-form">
      <div class="form-row"><label>КАК ОБРАЩАТЬСЯ</label><input name="title" value="${esc(s.title)}"></div>
      <div class="form-row"><label>КЛЮЧ CLAUDE API (console.anthropic.com) — свободная речь, фото</label>
        <input name="anthropicKey" type="password" autocomplete="off" value="${esc(s.anthropicKey)}" placeholder="sk-ant-…"></div>
      <div class="form-row"><label>ТОКЕН GITHUB — память и проекты</label>
        <input name="githubToken" type="password" autocomplete="off" value="${esc(s.githubToken)}" placeholder="github_pat_…"></div>
      <div class="form-row"><label>РЕПОЗИТОРИЙ ПАМЯТИ (владелец/имя)</label>
        <input name="vaultRepo" value="${esc(s.vaultRepo)}" placeholder="c4erepk0/jarvis-vault" autocapitalize="off"></div>
      <div class="form-row"><label>ГОРОД ДЛЯ ПОГОДЫ</label>
        <div class="inline-add" style="margin:0"><input name="city" value="${esc(s.city)}">
        <button type="button" class="btn ghost" id="set-geo">⌖ ЗДЕСЬ</button></div>
        <input type="hidden" name="lat" value="${s.lat}"><input type="hidden" name="lon" value="${s.lon}"></div>
      <div class="form-row"><label>ГОЛОС</label><select name="voiceName"><option value="">автоматически (русский мужской)</option>
        ${voices.map((v) => `<option ${v.name === s.voiceName ? "selected" : ""}>${esc(v.name)}</option>`).join("")}</select></div>
      <div class="form-row"><label>ГЛУБИНА РАЗМЫШЛЕНИЙ CLAUDE</label><select name="effort">
        ${["low", "medium", "high"].map((x) => `<option value="${x}" ${x === s.effort ? "selected" : ""}>${{ low: "быстро (голос)", medium: "сбалансированно", high: "глубоко" }[x]}</option>`).join("")}</select></div>
      <div class="form-row"><label>ТОКЕНЫ МЕТРИК ПРОЕКТОВ (Имя=токен, по строке)</label>
        <textarea name="statsTokens" rows="2" placeholder="IPAStore=…">${esc(tokens)}</textarea></div>
      <p class="err" id="set-err"></p>
      <div class="modal-actions">
        ${first ? `<button type="button" class="btn ghost" id="set-demo">ДЕМО БЕЗ НАСТРОЙКИ</button>` : `<button type="button" class="btn ghost danger" id="set-reset">СБРОСИТЬ</button>`}
        <button class="btn primary">СОХРАНИТЬ</button></div>
    </form>`);
  const f = $("#set-form");
  $("#set-geo").addEventListener("click", () => navigator.geolocation && navigator.geolocation.getCurrentPosition((pos) => {
    f.lat.value = pos.coords.latitude.toFixed(4); f.lon.value = pos.coords.longitude.toFixed(4);
    toast("Координаты обновлены", "ok");
  }, () => toast("Нет доступа к геопозиции", "warn")));
  if ($("#set-demo")) $("#set-demo").addEventListener("click", () => { SA.saveSettings(SA.loadSettings()); location.reload(); });
  if ($("#set-reset")) $("#set-reset").addEventListener("click", () => {
    if (confirm("Удалить ключи и настройки с этого устройства?")) { SA.clearSettings(); location.reload(); }
  });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const n = { ...s };
    for (const k of ["title", "anthropicKey", "githubToken", "vaultRepo", "city", "voiceName", "effort"]) n[k] = f[k].value.trim();
    n.lat = Number(f.lat.value) || s.lat; n.lon = Number(f.lon.value) || s.lon;
    n.vaultRepo = n.vaultRepo.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
    n.statsTokens = Object.fromEntries(f.statsTokens.value.split("\n").map((l) => l.split("=")).filter((x) => x.length >= 2)
      .map(([k, ...v]) => [k.trim(), v.join("=").trim()]));
    $("#set-err").textContent = "";
    try {
      if (n.githubToken && n.vaultRepo) {
        if (!/^[\w.-]+\/[\w.-]+$/.test(n.vaultRepo)) throw new Error("репозиторий — в виде владелец/имя");
        const info = await SA.checkVaultRepo(n.githubToken, n.vaultRepo);
        n.vaultBranch = info.branch;
        if (!info.private) toast("Внимание: репозиторий памяти публичный — лучше сделать его приватным.", "warn");
      }
      SA.saveSettings(n);
      location.reload();
    } catch (err) { $("#set-err").textContent = err.message; }
  });
}

function offerSeed() {
  renderConfirmsRaw(`<div class="confirm" id="seed-card"><p><b>ПАМЯТЬ ПУСТА</b>Создать в хранилище стартовую структуру:
    задачи, финансы, проекты, протоколы?</p><button class="btn warn" id="seed-yes">СОЗДАТЬ</button></div>`);
  $("#seed-yes").addEventListener("click", async () => {
    $("#seed-card").remove();
    toast("Создаю заметки…", "info");
    try { const n = await SA.seedVault(local); toast(`Готово: заметок — ${n}`, "ok"); refreshSoon("all"); }
    catch (e) { toast(`Не получилось: ${e.message}`, "error"); }
  });
}
function renderConfirmsRaw(html) { $("#confirms").insertAdjacentHTML("afterbegin", html); }

function updateMetrics() {
  if (!S) return;
  const t = S.tasks.summary, total = t.done_today + t.today;
  reactor.setMetrics([
    { label: "ЗАДАЧИ", value: total ? t.done_today / total : 0 },
    { label: "БЮДЖЕТ", value: (S.finance.budget_percent || 0) / 100 },
    { label: "НАГРУЗКА", value: diag ? diag.cpu / 100 : 0 },
  ]);
}

function renderFocus() {
  const el = $("#focus-timer");
  const until = S && S.focus_until;
  if (!until || until * 1000 < Date.now()) { el.classList.add("hidden"); reactor.focus = null; return; }
  reactor.focus = { until, total: 25 * 60 };
  el.classList.remove("hidden");
}
setInterval(() => {
  const el = $("#focus-timer");
  if (S && S.focus_until && S.focus_until * 1000 > Date.now()) {
    const s = Math.round(S.focus_until - Date.now() / 1000);
    el.textContent = `ФОКУС ${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  } else if (!el.classList.contains("hidden")) renderFocus();
}, 1000);

// ---------- журнал, мастерская, уведомления ----------
function renderLog(events) { $("#log").innerHTML = ""; (events || []).forEach(addLog); }
function addLog(e) {
  const d = e.data || {};
  const li = document.createElement("li");
  li.className = e.type === "alert" ? (d.level === "error" ? "error" : d.level === "ok" ? "ok" : "alert") : "";
  const time = new Date((e.ts || Date.now() / 1000) * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  li.innerHTML = `<time>${time}</time><span>${esc(d.text || d.project || e.type)}</span>`;
  const log = $("#log");
  log.prepend(li);
  while (log.children.length > 80) log.lastChild.remove();
}
function workshop(d) {
  $("#p-workshop").classList.remove("hidden");
  const pre = $("#workshop");
  pre.textContent += (d.project ? `[${d.project}] ` : "") + d.text + "\n";
  pre.scrollTop = pre.scrollHeight;
}
function toast(text, level = "info") {
  const el = document.createElement("div");
  el.className = `toast ${level}`;
  el.textContent = text;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 7000);
}

// ---------- модальные окна, заметки ----------
function modal(title, html) {
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = html;
  $("#modal").classList.remove("hidden");
}
function closeModal() { $("#modal").classList.add("hidden"); }
$("#modal-close").addEventListener("click", closeModal);
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal" || e.target.closest("[data-close]")) closeModal(); });
// Заметки открываются в голограмме: узел подсвечивается, граф поворачивается к нему, рядом — панель заметки.
async function openNote(path) {
  try {
    await openHolo();
    const panel = await notePanel();
    await panel.open(path);
  } catch (err) { toast(err.message, "error"); }
}

// ---------- ввод ----------
$("#cmd-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#cmd").value;
  $("#cmd").value = "";
  send(v);
});
$("#btn-mic").addEventListener("click", () => {
  voice.unlock();
  if (!voice.supported) { toast("Этот браузер не распознаёт речь. Попробуйте Chrome или Safari.", "warn"); return; }
  voice.listenOnce();
});
$("#reactor-wrap").addEventListener("click", () => { voice.unlock(); if (voice.supported) voice.listenOnce(); });
$("#opt-wake").addEventListener("change", (e) => {
  const on = voice.setWakeMode(e.target.checked);
  e.target.checked = on;
  store.set("wake", on);
  if (e.target.checked && !on) toast("Распознавание речи недоступно в этом браузере.", "warn");
});
$("#opt-fx").checked = store.get("fx", true);
voice.setFx($("#opt-fx").checked);
$("#opt-fx").addEventListener("change", (e) => { voice.setFx(e.target.checked); store.set("fx", e.target.checked); });
$("#opt-mute").addEventListener("change", (e) => {
  voice.muted = e.target.checked;
  store.set("muted", voice.muted);
  api("/api/voice", { method: "POST", body: { muted: voice.muted } }).catch(() => {});
  if (voice.muted && "speechSynthesis" in window) speechSynthesis.cancel();
});
$("#scan-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  $("#heard").textContent = "📷 анализ изображения…";
  setMode("thinking");
  try {
    if (local) {
      const img = await shrinkImage(file);
      showReply(await api("/api/scan", { method: "POST", body: img }));
    } else {
      const form = new FormData();
      form.append("image", file, file.name);
      showReply(await api("/api/scan", { method: "POST", form }));
    }
  } catch (err) { showReply({ text: err.message, kind: "error", speech: "" }); }
});

// Фото с iPhone большие — уменьшаем до 1568 px по длинной стороне (так их видит Claude) и шлём JPEG.
async function shrinkImage(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const data = c.toDataURL("image/jpeg", 0.85);
  return { base64: data.split(",")[1], mediaType: "image/jpeg" };
}
document.addEventListener("pointerdown", () => {
  voice.unlock();
  if (!greeted && S) { greeted = true; if (store.get("wake", false)) { $("#opt-wake").checked = voice.setWakeMode(true); } }
}, { once: false });
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
    e.preventDefault(); $("#cmd").focus();
  }
  if (e.key === "Escape") {
    if (!$("#modal").classList.contains("hidden")) closeModal();
    else if (!wins.dismiss() && !$("#holo").classList.contains("hidden")) {
      if (notes?.isOpen && notes.mode === "view") notes.close();
    }
  }
});

// вкладки на телефоне: главная, задачи, проекты и приложения (карта, финансы, файлы — в каталоге приложений)
let curTab = "core";
function markTab() {
  const on = wins.isOpen("apps") ? "apps" : curTab;
  $$("#tabs button").forEach((b) => {
    const active = b.dataset.tab === on;
    b.classList.toggle("on", active);
    if (active) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
}
function setTab(tab) {
  const map = { core: ".col-center", missions: ".col-left", projects: ".col-right" };
  curTab = map[tab] ? tab : "core";
  $$(".col").forEach((c) => c.classList.remove("active"));
  $(map[curTab]).classList.add("active");
  markTab();
}
$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.tab === "apps") { openWindow("apps"); return; }
  wins.close("apps");
  setTab(b.dataset.tab);
  scrollTo({ top: 0, behavior: "smooth" });
});
setTab("core");

// часы
function tick() {
  const n = new Date();
  $("#clock-time").textContent = n.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  $("#clock-date").textContent = n.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });
}
tick(); setInterval(tick, 1000);

// ---------- хранилище: менеджер заметок и проектов (files.js) ----------
let fm = null;
async function fileManager() {
  if (fm) return fm;
  const { FileManager } = await import("./files.js?v=36");
  fm = new FileManager($("#fm"), {
    api, toast, store,
    projects: () => (S ? S.projects : []),
    openHolo: (path) => openNote(path),
    delegate: (name) => delegateForm(name),
    dictate: voice.supported ? () => voice.dictate() : null,
    today: todayISO,
  });
  return fm;
}

// ---------- голограмма ----------
let holo = null;
let notes = null;          // панель заметки в голограмме (note-panel.js)
let holoTitles = new Map();   // название заметки (строчными) → путь — для [[ссылок]]

async function loadGraph() {
  const [g, syn] = await Promise.all([api("/api/graph"), api("/api/synthesis").catch(() => null)]);
  // синтез проектов: кандидаты в проекты светятся в графе золотым
  for (const n of g.nodes) n.syn = syn?.highlight?.[n.id]?.kind || "";
  holoTitles = new Map(g.nodes.map((n) => [n.title.toLowerCase(), n.id]));
  holo.setData(g);
}

async function openHolo() {
  const el = $("#holo");
  const wasHidden = el.classList.contains("hidden");
  el.classList.remove("hidden");
  if (!holo) {
    const { Hologram } = await import("./hologram.js?v=36");
    holo = new Hologram(el, {
      onOpen: openNote,
      onStatus: (s) => { $("#holo-stats").textContent = s; },
      gestureAction: (name) => notes?.gestureAction(name) || null,   // ✊ ✌ 👍 и взмах — для открытой заметки
    });
    holo.gestureListeners.add((e) => { if (e.type === "gaze-click") gazeClicked(e.record); });
    await loadGraph();
  } else if (wasHidden) {
    holo.running = true;
    requestAnimationFrame(holo.loop);
    await loadGraph();
  }
}

// Панель заметки занимает часть экрана: справа на компьютере, снизу на телефоне — центр голограммы сдвигается.
function panelInset() {
  return matchMedia("(max-width: 760px)").matches ? { bottom: Math.round(innerHeight * 0.58) }
    : { right: Math.min(540, Math.round(innerWidth * 0.44)) + 24 };
}

async function notePanel() {
  if (notes) return notes;
  const { NotePanel } = await import("./note-panel.js?v=36");
  notes = new NotePanel($("#holo"), {
    api, toast,
    resolve: (name) => holoTitles.get(String(name).toLowerCase()) || holoTitles.get(String(name).split("/").pop().toLowerCase()) || null,
    today: todayISO,
    onShow: (path) => { holo?.setInset(panelInset()); holo?.highlight(path); holo?.focus(path); },
    onClose: () => { holo?.highlight(null); holo?.setInset({}); },
    onCreated: () => loadGraph(),
    dictate: voice.supported ? () => voice.dictate() : null,     // ✌ в правке — строка голосом
  });
  addEventListener("resize", () => { if (notes?.isOpen) holo?.setInset(panelInset()); });
  return notes;
}

$("#btn-holo").addEventListener("click", async () => {
  try { await openHolo(); } catch (err) { $("#holo-stats").textContent = `голограмма недоступна: ${err.message}`; }
});
$("#holo-layout").addEventListener("click", () => { holo?.resetLayout(); toast("Раскладка графа сброшена", "ok"); });
$("#holo-new").addEventListener("click", async () => {
  try { (await notePanel()).startCreate(); } catch (err) { toast(err.message, "error"); }
});
$("#holo-close").addEventListener("click", () => {
  if (notes && !notes.close()) return;          // несохранённые правки — спросили, владелец передумал
  $("#holo").classList.add("hidden");
  if (tutorial) tutorial.close();
  if (gazeCal?.active) gazeCal.close();
  if (holo) { holo.running = false; holo.disableGestures(); $("#holo-gestures").classList.remove("primary"); }
  eyesOff();
});

// Первоначальное обучение жестам: показывается при первом включении, повторить — кнопка «?».
// Кто прошёл прежнее обучение (gestures_trained: true), тому при включении показываются только новые жесты.
const TRAINING_VERSION = 2;          // = TRAINING_VERSION в gesture-coach.js
let tutorial = null;
async function startCamera() {
  await holo.startGestures($("#holo-video"), $("#holo-hands"));
  $("#holo-gestures").classList.add("primary");
}
async function openTutorial({ from = null } = {}) {
  if (!holo) return;
  try {
    const { GestureTutorial } = await import("./gesture-tutorial.js?v=36");
    tutorial ??= new GestureTutorial({
      root: $("#holo"), holo, startCamera,
      say: (text) => { if (!voice.muted) voice.say(text); },
      onFinish: () => store.set("gestures_trained", TRAINING_VERSION),
      onError: (err) => toast(`Жесты недоступны: ${err.message}`, "error"),
    });
    if (!tutorial.active) tutorial.open({ from });
  } catch (err) { toast(`Обучение недоступно: ${err.message}`, "error"); }
}
$("#holo-gestures").addEventListener("click", async () => {
  if (!holo) return;
  voice.unlock();
  const trained = store.get("gestures_trained", false);
  if (!holo.hands && !trained) { openTutorial(); return; }
  try {
    const on = await holo.enableGestures($("#holo-video"), $("#holo-hands"));
    $("#holo-gestures").classList.toggle("primary", on);
    if (!on && tutorial) tutorial.close();
    if (!on) eyesOff();                          // без камеры нет и взгляда
    if (on && Number(trained) < TRAINING_VERSION) openTutorial({ from: "press" });   // true → 1: новые жесты для заметок
  } catch (err) { toast(`Жесты недоступны: ${err.message}`, "error"); }
});
$("#holo-train").addEventListener("click", () => { voice.unlock(); openTutorial(); });

// Управление взглядом: взгляд — курсор, жесты — действия (короткий щипок — нажать). Модель хранится на этом
// устройстве (повернули экран или сменили устройство — калибровать заново). При каждом включении — привязка
// по 3 точкам, после каждого нажатия — поправка сдвига (gaze.js: AdaptiveGaze).
// Записи калибровок и журнал нажатий уходят в хранилище (Jarvis/Gaze) — для анализа: scripts/gaze_eval.mjs.
const GAZE_FEATURES = 3;      // = FEATURE_VERSION в gaze.js
let gazeCal = null;
let gazeClicks = [];          // нажатия взглядом, ещё не записанные в хранилище
let gazeSaveTimer = null;
function savedGaze() {
  const s = store.get("gaze_model", null);
  // прежний формат или другие признаки — откалибровать заново
  if (!s?.adaptive || !s.w || !s.h || s.adaptive.featureVersion !== GAZE_FEATURES) return null;
  const sameShape = (s.w > s.h) === (innerWidth > innerHeight) && Math.abs(s.w / innerWidth - 1) < 0.25;
  return sameShape ? s : null;
}
function saveGazeModel(model, errorPx) {
  store.set("gaze_model", { adaptive: model.toJSON(), errorPx, w: innerWidth, h: innerHeight });
}
async function gazeRecord(record) {
  const r = await api("/api/gaze", { method: "POST", body: record });
  return r.path;
}
function flushGazeClicks() {
  if (!gazeClicks.length) return;
  const clicks = gazeClicks;
  gazeClicks = [];
  import("./gaze.js?v=36").then(({ BLEND_KEYS, RAW_LANDMARKS }) => gazeRecord({
    kind: "jarvis-gaze-usage", version: 1, created: new Date().toISOString(),
    screen: { w: innerWidth, h: innerHeight }, landmarks: RAW_LANDMARKS, blend: BLEND_KEYS, clicks,
  })).catch(() => { gazeClicks = clicks.concat(gazeClicks).slice(-200); });   // нет связи — попробуем позже
}
function gazeClicked(record) {
  gazeClicks.push(record);
  if (gazeClicks.length >= 10) flushGazeClicks();
  clearTimeout(gazeSaveTimer);                // курсор поправился — сохранить (не чаще раза в 2 с)
  gazeSaveTimer = setTimeout(() => { if (holo?.gaze?.model?.toJSON) saveGazeModel(holo.gaze.model, holo.gaze.errorPx); }, 2000);
}
addEventListener("pagehide", flushGazeClicks);
document.addEventListener("visibilitychange", () => { if (document.hidden) flushGazeClicks(); });
function eyesOff() {
  flushGazeClicks();
  holo?.stopGaze();
  if (gazeCal?.active) gazeCal.close();
  $("#holo-eyes").classList.remove("primary");
  $("#holo").classList.remove("eyes");
}
async function calibrateEyes({ mode = null } = {}) {
  const { GazeCalibration } = await import("./gaze-calibration.js?v=36");
  gazeCal ??= new GazeCalibration({
    root: $("#holo"), holo,
    say: (text) => { if (!voice.muted) voice.say(text); },
    onDone: (model, errorPx, session) => { saveGazeModel(model, errorPx); return gazeRecord(session); },   // и привязку тоже
    onMagnet: (level) => store.set("gaze_magnet", level),
    onCancel: () => { if (!holo.gaze?.model) eyesOff(); },   // без калибровки курсора нет — выключаем
  });
  if (tutorial?.active) tutorial.close();
  if (!gazeCal.active) gazeCal.open({ mode });
}
async function eyesOn() {
  const saved = savedGaze();
  const { AdaptiveGaze, DEFAULT_MAGNET } = await import("./gaze.js?v=36");
  await holo.startGaze($("#holo-video"), $("#holo-hands"), {
    ...(saved ? { model: AdaptiveGaze.fromJSON(saved.adaptive), errorPx: saved.errorPx } : {}),
    magnet: store.get("gaze_magnet", DEFAULT_MAGNET),
  });
  $("#holo-gestures").classList.add("primary");
  $("#holo-eyes").classList.add("primary");
  $("#holo").classList.add("eyes");
  // модели нет — калибровка; есть — привязка по 3 точкам: убирает сдвиг этой сессии (свет, поза)
  await calibrateEyes({ mode: saved ? "anchor" : null });
}
$("#holo-eyes").addEventListener("click", async () => {
  if (!holo) return;
  voice.unlock();
  if (holo.gaze) { eyesOff(); return; }
  try { await eyesOn(); } catch (err) { eyesOff(); toast(`Взгляд недоступен: ${err.message}`, "error"); }
});
$("#holo-gaze-cal").addEventListener("click", () => {
  if (holo?.gaze) calibrateEyes().catch((err) => toast(err.message, "error"));
});
addEventListener("orientationchange", () => {
  if (holo?.gaze?.model) toast("Экран повернули — откалибруйте взгляд заново: кнопка ◎.", "warn");   // привязки тут мало
});


// PWA: новый воркер забирает управление — перезагружаемся один раз, иначе страница живёт на старых ?v=
let swReloading = false;
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (swReloading) return;
    swReloading = true;
    location.reload();
  });
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

boot();
