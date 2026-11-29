// Окно «Журнал»: что Atom сделал, кто попросил, чем это закончилось и что можно отменить.
// Данные — /api/audit (только владелец); откат правки заметки — POST /api/audit/{id}/undo.
// Журнал — append-only JSONL с цепочкой хешей (jarvis/audit.py): подмена строки видна кнопкой «Проверить».
import { esc } from "./markdown.js?v=36";

const RISK = { 0: "чтение", 1: "запись", 2: "внешнее", 3: "необратимое" };
const FILTERS = [["", "Всё"], ["note", "Заметки"], ["task", "Задачи"], ["money", "Деньги"],
  ["confirm", "Подтверждения"], ["system", "Система"], ["operator", "Команда"]];

const when = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

export class JournalWindow {
  constructor(root, { api, toast }) {
    Object.assign(this, { root, api, toast });
    this.kind = "";
    root.innerHTML = `
      <div class="fw-top">
        <div class="fw-title">Журнал <span class="muted" data-el="count"></span></div>
        <div class="seg fw-tabs" data-el="tabs">${FILTERS.map(([k, l]) => `<button data-kind="${k}">${l}</button>`).join("")}</div>
        <button class="btn ghost" data-act="verify" title="Проверить целостность журнала">✓ Проверить</button>
        <button class="btn ghost" data-act="refresh" title="Обновить" aria-label="Обновить">⟳</button>
        <button class="btn ghost" data-act="close" title="Закрыть (Esc)" aria-label="Закрыть">✕</button>
      </div>
      <div class="fw-body jw" data-el="body"><p class="empty">Загружаю…</p></div>`;
    this.el = (n) => root.querySelector(`[data-el="${n}"]`);
    root.addEventListener("click", (e) => this.onClick(e));
  }

  get isOpen() { return !this.root.classList.contains("hidden"); }

  async show(kind = null) {
    if (kind !== null) this.kind = kind;
    this.root.classList.remove("hidden");
    document.body.classList.add("fw-on");
    await this.reload();
  }

  close() {
    this.root.classList.add("hidden");
    document.body.classList.remove("fw-on");
  }

  async reload() {
    this.el("tabs").querySelectorAll("[data-kind]").forEach((b) => b.classList.toggle("on", b.dataset.kind === this.kind));
    let data;
    try { data = await this.api(`/api/audit?limit=100${this.kind ? `&kind=${this.kind}` : ""}`); }
    catch (e) { this.el("body").innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
    const items = data.items || [];
    this.items = items;
    this.el("count").textContent = items.length ? `${items.length}` : "";
    if (!items.length) {
      this.el("body").innerHTML = `<p class="empty">Пока пусто: Atom ещё ничего не менял — или журнал начат с этого обновления.</p>`;
      return;
    }
    this.el("body").innerHTML = items.map((it, i) => `
      <article class="jw-row" data-i="${i}">
        <time class="jw-time">${esc(when(it.ts))}</time>
        <div class="jw-main"><div class="jw-sum">${esc(it.summary || it.action)}</div>
          <div class="jw-meta"><span class="jw-kind k-${esc(it.kind)}">${esc(it.kind)}</span>
            <span class="muted">${esc(it.actor || "")}</span>
            ${it.target ? `<span class="jw-target muted">${esc(it.target)}</span>` : ""}
            <span class="jw-risk r-${Number(it.risk) || 0}" title="Класс риска">${esc(RISK[it.risk] || "")}</span></div></div>
        ${it.undo ? `<button class="btn ghost" data-act="undo" data-id="${esc(it.id)}" title="Вернуть текст заметки «до»">↶ Отменить</button>` : ""}
      </article>`).join("");
  }

  async onClick(e) {
    const b = e.target.closest("[data-act],[data-kind]");
    if (!b) return;
    try {
      if (b.dataset.kind !== undefined) { this.kind = b.dataset.kind; await this.reload(); return; }
      const act = b.dataset.act;
      if (act === "close") this.close();
      else if (act === "refresh") await this.reload();
      else if (act === "verify") {
        const r = await this.api("/api/audit/verify");
        this.toast(r.ok ? `Журнал цел: ${r.message}` : `Журнал повреждён: ${r.message}`, r.ok ? "ok" : "error");
      } else if (act === "undo") {
        const r = await this.api(`/api/audit/${b.dataset.id}/undo`, { method: "POST", body: {} });
        this.toast(`Отменено: ${r.path}`, "ok");
        await this.reload();
      }
    } catch (err) { this.toast(err.message, "error"); }
  }
}
