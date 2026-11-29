// Окно «Календарь»: подписки .ics и встречи из задач в одном списке на две недели.
// Данные — /api/calendar (jarvis/calendar.py) и /api/meetings; обновление подписок — POST /api/calendar/refresh.
// Только сервер: в браузере к чужим .ics без CORS не обратиться (как у «Глобуса»).
import { esc } from "./markdown.js?v=36";

const WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function dayTitle(iso) {
  const today = new Date(); const t = dayKey(today);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  if (iso === t) return "Сегодня";
  if (iso === dayKey(tomorrow)) return "Завтра";
  const d = new Date(`${iso}T00:00`);
  return `${WD[d.getDay()]}, ${d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" })}`;
}

const timeOf = (iso) => (String(iso).includes("T") ? String(iso).slice(11, 16) : "");

export class CalendarWindow {
  constructor(root, { api, toast }) {
    Object.assign(this, { root, api, toast });
    root.innerHTML = `
      <div class="fw-top">
        <div class="fw-title">Календарь <span class="muted" data-el="sub"></span></div>
        <button class="btn ghost" data-act="refresh" title="Обновить подписки .ics">⟳ Обновить</button>
        <button class="btn ghost" data-act="close" title="Закрыть (Esc)" aria-label="Закрыть">✕</button>
      </div>
      <div class="fw-body cal" data-el="body"><p class="empty">Загружаю…</p></div>`;
    this.el = (n) => root.querySelector(`[data-el="${n}"]`);
    root.addEventListener("click", (e) => this.onClick(e));
  }

  get isOpen() { return !this.root.classList.contains("hidden"); }

  async show() {
    this.root.classList.remove("hidden");
    document.body.classList.add("fw-on");
    await this.reload();
  }

  close() {
    this.root.classList.add("hidden");
    document.body.classList.remove("fw-on");
  }

  async reload() {
    let cal, meet;
    try {
      [cal, meet] = await Promise.all([
        this.api("/api/calendar?days=14"),
        this.api("/api/meetings").catch(() => null),
      ]);
    } catch (e) {
      this.el("body").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
      return;
    }
    this.cal = cal;
    const items = [];
    for (const e of cal.events || []) {
      items.push({ date: String(e.start).slice(0, 10), time: e.all_day ? "" : timeOf(e.start), title: e.title,
        where: e.location || "", kind: "event", all_day: e.all_day });
    }
    for (const m of (meet?.upcoming || [])) {
      if (!m.due) continue;
      items.push({ date: m.due, time: m.time || "", title: m.title, where: m.place || "", kind: "meeting" });
    }
    items.sort((a, b) => (a.date + (a.time || "99:99")).localeCompare(b.date + (b.time || "99:99")));
    this.el("sub").textContent = items.length ? `${items.length}` : "";
    const sources = cal.sources || 0;
    const updated = cal.updated ? `обновлено ${esc(cal.updated.replace("T", " "))}` : "ещё не обновлялся";
    const footer = `<p class="cal-foot muted">${sources ? `Подписок: ${sources} · ${updated}` : "Подписки .ics не настроены"}
      ${(cal.errors || []).length ? ` · ошибок: ${cal.errors.length}` : ""}</p>`;

    if (!items.length) {
      this.el("body").innerHTML = cal.configured
        ? `<p class="empty">На две недели событий нет. «⟳ Обновить» — перечитать подписки.</p>${footer}`
        : `<div class="cal-hint"><b>Календарь пока пуст.</b><p>Добавьте в <code>.env</code> ссылку на календарь:
            <code>CALENDAR_ICS=https://…/export/ics.xml?…</code> — через запятую можно несколько (Яндекс, Google,
            Nextcloud). Пароли не нужны: это ссылка на .ics. После сохранения — «⟳ Обновить».</p></div>${footer}`;
      return;
    }
    let html = "", last = "";
    for (const it of items) {
      if (it.date !== last) {
        html += `<h3 class="cal-day">${esc(dayTitle(it.date))}</h3>`;
        last = it.date;
      }
      html += `<article class="cal-item ${it.kind}">
        <span class="cal-time">${it.all_day ? "весь день" : esc(it.time || "—")}</span>
        <div><div class="cal-title">${esc(it.title)}</div>
          <div class="cal-where muted">${it.kind === "meeting" ? "встреча из задач" : "календарь"}${it.where ? ` · ${esc(it.where)}` : ""}</div></div>
      </article>`;
    }
    this.el("body").innerHTML = html + footer;
  }

  async onClick(e) {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "close") return this.close();
    if (b.dataset.act === "refresh") {
      b.disabled = true;
      try {
        const r = await this.api("/api/calendar/refresh", { method: "POST", body: {} });
        this.toast(`Календарь: событий — ${(r.events || []).length}`, "ok");
        await this.reload();
      } catch (err) { this.toast(err.message, "error"); }
      finally { b.disabled = false; }
    }
  }
}
