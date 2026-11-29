// Сервис-воркер: оболочка дашборда открывается даже без сети; данные всегда берутся с сервера.
// версия одна для CACHE и для ?v= — тест tests/js/assets-version.test.mjs не даст им разойтись
const V = "36";
const CACHE = `atom-v${V}`;
// Весь граф модулей, а не только вход: раньше в офлайне не хватало util/motion/windows, и дашборд не поднимался.
// Список сверяет тест: каждый файл из static/ и static/core/ обязан быть здесь (и с тем же ?v=).
const FILES = [
  "static/app-bridge.js", "static/app-viewer.js", "static/app.js", "static/apps-catalog.js", "static/apps-window.js",
  "static/brain-picker.js", "static/calendar.js", "static/exchange.js", "static/file-tree.js", "static/files.js", "static/fin-charts.js",
  "static/fin3d.js", "static/finance.js", "static/gaze-calibration.js", "static/gaze.js", "static/geo.js",
  "static/geom.js", "static/gesture-coach.js", "static/gesture-tutorial.js", "static/gestures.js",
  "static/globe-geo.js", "static/globe.js", "static/graph-pins.js", "static/hologram.js", "static/journal.js", "static/map.js",
  "static/markdown.js", "static/motion.js", "static/note-gestures.js", "static/note-panel.js", "static/operator-app.js",
  "static/particle-sphere.js", "static/reactor.js", "static/sphere-points.js", "static/standalone.js", "static/system.js",
  "static/team-admin.js", "static/team.js", "static/util.js", "static/voice.js", "static/windows.js", "static/app.css",
];
// ядро для iPhone грузится без ?v= (свои импорты без версии): кэшируем ровно те URL, что просит браузер
const CORE = [
  "static/core/apps.js", "static/core/assets.js", "static/core/brain.js", "static/core/briefing.js",
  "static/core/finance.js", "static/core/github.js", "static/core/intents.js", "static/core/jarvis.js",
  "static/core/meetings.js", "static/core/memory.js", "static/core/models.js", "static/core/notes.js",
  "static/core/places.js", "static/core/projects.js", "static/core/protocols.js", "static/core/ru.js",
  "static/core/synthesis.js", "static/core/tasks.js", "static/core/vault.js",
];
const SHELL = ["./", ...FILES.map((f) => `${f}?v=${V}`), ...CORE, "static/icon.svg?v=" + V,
  "manifest.webmanifest", "static/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/api/") ||
      url.pathname.endsWith("/ws")) return;
  // приглашение (?invite=…) и прочие параметры в кэш не кладём — токен не должен остаться на устройстве
  const cacheable = !url.search || url.search === `?v=${V}`;
  if (e.request.mode === "navigate") {
    // страница: сеть, при её отсутствии — оболочка
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok && cacheable) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request).then((hit) => hit || caches.match("./"))));
    return;
  }
  // статика: сразу из кэша, свежее — в фоне (быстрый повторный старт, без сети — работает)
  e.respondWith(caches.match(e.request).then((hit) => {
    const net = fetch(e.request).then((r) => {
      if (r.ok && cacheable) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => hit);
    return hit || net;
  }));
});
