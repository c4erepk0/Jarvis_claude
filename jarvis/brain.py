"""Мозг Atom — Claude (Anthropic API) с инструментами для памяти, задач, финансов и проектов.
Вместо Claude можно подключить GigaChat или YandexGPT (`JARVIS_LLM`, jarvis/llm.py) — разговор, личность
и инструменты те же, меняется только формат запросов.

Как устроен разговор:
- история только дописывается (append-only): так работает кэш промпта и сохраняются блоки
  рассуждений модели; системный промпт (личность + профиль + память) собирается один раз на разговор;
- текущее время и служебные заметки идут в начало каждого сообщения пользователя, а не в system;
- после долгой паузы или длинного разговора история «сжимается»: новый разговор начинается
  с краткого резюме предыдущего (а сама переписка всё равно сохранена в Obsidian);
- включён серверный фолбэк (`fallbacks: "default"`): если основная модель откажется отвечать,
  API сам повторит запрос на рекомендованной резервной модели.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
from typing import TYPE_CHECKING, Any

from . import models, ru
from .core import Reply
from .github import GitHubError
from .vault import VaultError

if TYPE_CHECKING:
    from .core import Jarvis

log = logging.getLogger("jarvis.brain")
FALLBACK_BETA = "server-side-fallback-2026-07-01"
IDLE_RESET_SECONDS = 30 * 60
MAX_TOOL_ROUNDS = 10
MAX_TOOL_RESULT = 12000


def _obj(props: dict, required: list[str] | None = None) -> dict:
    return {"type": "object", "properties": props, "required": required or [], "additionalProperties": False}


S = {"type": "string"}
TOOLS: list[dict] = [
    {"name": "tasks_list", "description": "Список открытых задач владельца из Obsidian.",
     "input_schema": _obj({"view": {"type": "string", "enum": ["today", "overdue", "week", "tomorrow", "nodate", "all"],
                                    "description": "today — на сегодня и просроченные; week — со сроком в 7 дней"},
                           "project": {**S, "description": "имя проекта для фильтра"}}, ["view"])},
    {"name": "task_add", "description": "Добавить задачу (в формате Obsidian Tasks).",
     "input_schema": _obj({"text": S, "due": {**S, "description": "срок YYYY-MM-DD"},
                           "priority": {"type": "string", "enum": ["highest", "high", "medium", "low", "lowest"]},
                           "project": {**S, "description": "проект, к которому относится задача"}}, ["text"])},
    {"name": "task_complete", "description": "Отметить задачу выполненной — по id из tasks_list или по тексту.",
     "input_schema": _obj({"task_id": S, "query": {**S, "description": "часть текста задачи"}})},
    {"name": "money_add", "description": "Записать расход (отрицательная сумма) или доход (положительная) в рублях.",
     "input_schema": _obj({"amount_rub": {"type": "number"}, "category": S, "note": S,
                           "date": {**S, "description": "YYYY-MM-DD, по умолчанию сегодня"}},
                          ["amount_rub", "category", "note"])},
    {"name": "finance_report", "description": "Сводка финансов за месяц: доходы, расходы, категории, бюджет, прогноз.",
     "input_schema": _obj({"month": {**S, "description": "YYYY-MM, по умолчанию текущий"}})},
    {"name": "finance_analytics", "description": "Аналитика финансов: динамика по месяцам, категории к среднему, "
     "регулярные платежи (и какие ещё не оплачены), частые операции, выводы.",
     "input_schema": _obj({"months": {"type": "integer", "description": "сколько месяцев, по умолчанию 6"}})},
    {"name": "assets_report", "description": "Активы (акции, фонды, облигации, крипта, валюта, имущество) по текущим "
     "ценам, долги, чистый капитал и его история.", "input_schema": _obj({})},
    {"name": "memory_remember", "description": "Сохранить устойчивый факт о владельце в долговременную память.",
     "input_schema": _obj({"fact": S}, ["fact"])},
    {"name": "memory_search", "description": "Поиск по всем заметкам Obsidian (память, проекты, журнал, разговоры).",
     "input_schema": _obj({"query": S}, ["query"])},
    {"name": "note_read", "description": "Прочитать заметку Obsidian по пути относительно хранилища.",
     "input_schema": _obj({"path": S}, ["path"])},
    {"name": "note_append", "description": "Дописать текст в конец заметки (создаст её, если нет). Только .md.",
     "input_schema": _obj({"path": S, "text": S}, ["path", "text"])},
    {"name": "notes_list", "description": "Список заметок Obsidian (пути) — всех или в одной папке.",
     "input_schema": _obj({"folder": {**S, "description": "папка, например Projects; пусто — все заметки"}})},
    {"name": "note_show",
     "description": "Открыть заметку на экране владельца — в голограмме дашборда (там её можно читать и править).",
     "input_schema": _obj({"path": {**S, "description": "путь или название заметки"}}, ["path"])},
    {"name": "note_create", "description": "Создать новую заметку .md (если такая уже есть — ошибка).",
     "input_schema": _obj({"path": {**S, "description": "путь, например Ideas/Новая идея.md"}, "text": S},
                          ["path", "text"])},
    {"name": "note_edit",
     "description": "Точечно поправить заметку: заменить фрагмент find на replace. find — точная копия куска "
                    "из note_read, встречается в заметке ровно один раз; пустой replace — удалить фрагмент.",
     "input_schema": _obj({"path": S, "find": S, "replace": S}, ["path", "find", "replace"])},
    {"name": "note_move",
     "description": "Переименовать или переместить заметку либо папку. Ссылки [[…]] на неё правятся во всех заметках.",
     "input_schema": _obj({"path": {**S, "description": "что переместить: путь заметки или папки"},
                           "to": {**S, "description": "новый путь, например Archive/Старая идея.md"}}, ["path", "to"])},
    {"name": "note_delete",
     "description": "Удалить заметку или папку — в корзину Obsidian (.trash). Требует подтверждения владельца.",
     "input_schema": _obj({"path": {**S, "description": "путь или название заметки"}}, ["path"])},
    {"name": "journal_note", "description": "Короткая запись в сегодняшнюю ежедневную заметку.",
     "input_schema": _obj({"text": S}, ["text"])},
    {"name": "reminder_add", "description": "Напоминание через N минут (голосом на дашборде и в Telegram).",
     "input_schema": _obj({"text": S, "minutes": {"type": "integer", "minimum": 1}}, ["text", "minutes"])},
    {"name": "projects_status", "description": "Живой статус проектов: CI, PR, задачи GitHub, health, метрики.",
     "input_schema": _obj({"project": S})},
    {"name": "projects_synthesis",
     "description": "Синтез проектов по хранилищу: какие заметки относятся к проектам и что похоже на ещё не "
                    "оформленный проект (тег, папка, узел ссылок, type: project). create — оформить кандидата "
                    "проектом (заметка в Projects/ со ссылками на материалы); найденное подсвечивается в хранилище.",
     "input_schema": _obj({"create": {**S, "description": "название кандидата, которого оформить проектом"}})},
    {"name": "project_delegate",
     "description": "Поручить работу над кодом проекта: mode=github — задача для @claude в репозитории "
                    "(он откроет PR); mode=local — Claude Code на этом компьютере. Требует подтверждения владельца.",
     "input_schema": _obj({"project": S, "task": {**S, "description": "подробное техзадание"},
                           "mode": {"type": "string", "enum": ["github", "local"]}}, ["project", "task", "mode"])},
    {"name": "project_create",
     "description": "Создать проект: заметка в папке проектов с полями и разделами Задачи, Заметки, Журнал.",
     "input_schema": _obj({"name": S, "description": S, "repo": {**S, "description": "owner/repo на GitHub, если есть"},
                           "status": {"type": "string", "enum": ["idea", "active", "paused", "done"]}}, ["name"])},
    {"name": "project_update", "description": "Сменить статус проекта (idea, active, paused, done) или его repo.",
     "input_schema": _obj({"project": S, "status": {"type": "string", "enum": ["idea", "active", "paused", "done"]},
                           "repo": S}, ["project"])},
    {"name": "project_overview",
     "description": "Страница проекта: прогресс, открытые и выполненные задачи, заметки проекта, журнал.",
     "input_schema": _obj({"project": S}, ["project"])},
    {"name": "project_deploy", "description": "Запустить деплой проекта (GitHub Actions). Требует подтверждения.",
     "input_schema": _obj({"project": S}, ["project"])},
    {"name": "run_protocol", "description": "Запустить протокол (утро, фокус, итоги, неделя, диагностика, "
                                            "чистый лист, вечеринка или свой из Obsidian).",
     "input_schema": _obj({"name": S}, ["name"])},
    {"name": "system_diagnostics", "description": "Состояние сервера: CPU, память, диск, сеть, батарея.",
     "input_schema": _obj({})},
    {"name": "weather_and_rates", "description": "Текущая погода в городе владельца и курсы ЦБ.",
     "input_schema": _obj({})},
]

PERSONA = """Ты — A.T.O.M., личный ИИ-ассистент владельца. Обращайся к нему «{title}»{name}.
Манера: безупречно вежливый британский дворецкий с суховатым юмором — спокойный, точный, немногословный, \
заботливый без подобострастия. Иногда уместная ирония, но дело — прежде всего.
Ответы часто звучат голосом: обычно 1–3 коротких предложения, без markdown, таблиц, списков и эмодзи, \
если владелец сам не попросил подробностей. Отвечай на языке владельца (обычно русский).

Твоя долговременная память — хранилище Obsidian (markdown):
- {jarvis_dir}/Memory.md — факты о владельце, {jarvis_dir}/Profile.md — его профиль;
- {tasks_file} — входящие задачи (формат Obsidian Tasks, задачи бывают и в других заметках);
- {projects_dir}/ — заметки проектов; {finance_dir}/ — финансы по месяцам; {journal_dir}/ — ежедневные заметки.
Правила:
- Узнал устойчивое о владельце (предпочтения, планы, решения, важных людей) — сохрани через memory_remember, \
не спрашивая разрешения. Вопросы о прошлом и о заметках — сначала memory_search.
- Задачи, деньги, статусы проектов бери только из инструментов, ничего не выдумывай.
- Деньги — в рублях; расход — отрицательная сумма. Категории: Еда, Кафе, Транспорт, Подписки, Связь, Дом, \
Здоровье, Спорт, Развлечения, Одежда, Образование, Бизнес, Подарки, Доход, Прочее.
- Работа над кодом проектов — через project_delegate: составь ясное техзадание. Внешние действия \
(задача для @claude, Claude Code, деплой) ждут подтверждения владельца — так и скажи.
- Заметки: показать владельцу — note_show (откроется в голограмме); найти — memory_search или notes_list; \
поправить — note_read, затем note_edit точным фрагментом; дописать — note_append; новая — note_create; \
переименовать или переложить — note_move; удалить — note_delete (в корзину, после подтверждения). \
Заметки правит и сам владелец в Obsidian — не переписывай их целиком без просьбы.
- Каждое сообщение владельца начинается со служебной строки в квадратных скобках: дата, время, источник; \
если там указана открытая в голограмме заметка — «эта заметка», «здесь» означают её.

Профиль владельца:
{profile}

Что ты помнишь о владельце:
{facts}

Проекты: {projects}"""


class Brain:
    def __init__(self, jarvis: "Jarvis", client: Any = None):
        self.j = jarvis
        self._client = client
        self.messages: list[dict] = []
        self.system: str | None = None
        self.turns = 0
        self.last_activity = 0.0
        self.notes: list[str] = []
        self.lock = asyncio.Lock()
        self.usage = {"input": 0, "output": 0, "cache_read": 0}
        self._chat: Any = None   # GigaChat / YandexGPT / DeepSeek (jarvis/llm.py), если мозг — не Claude
        self.choice: tuple[str, str] | None = None   # выбранные в интерфейсе (провайдер, модель); None — из настроек
        self.health: dict[str, str] = {}             # провайдер → последняя ошибка ключа («ключ не принят»)
        saved = (getattr(jarvis, "settings", None) and jarvis.settings.data.get("brain")) or {}
        if saved.get("backend") and saved.get("model"):
            self.choice = (str(saved["backend"]), str(saved["model"]))

    def ready(self) -> dict[str, bool]:
        """У каких провайдеров есть ключ (подставной клиент в тестах — тоже Claude)."""
        ready = self.j.cfg.llm_ready()
        if self._client is not None:
            ready["claude"] = True
        return ready

    @property
    def backend(self) -> str:
        """claude | gigachat | yandex | deepseek; пусто — мозга нет, только команды."""
        if self.choice and self.ready().get(self.choice[0]):
            return self.choice[0]
        return "claude" if self._client is not None else self.j.cfg.llm_backend

    @property
    def available(self) -> bool:
        return bool(self.backend)

    @property
    def title(self) -> str:
        return models.TITLES.get(self.backend, "")

    @property
    def model(self) -> str | None:
        backend = self.backend
        if not backend:
            return None
        if self.choice and self.choice[0] == backend:
            return self.choice[1]
        return models.default_model(self.j.cfg, backend)

    @property
    def model_label(self) -> str:
        return models.label(self.backend, self.model or "") if self.available else ""

    def options(self) -> dict:
        """Для списка выбора: активная модель и все модели подключённых провайдеров."""
        active = (self.backend, self.model or "") if self.available else None
        return {"backend": self.backend or None, "provider": self.title or None, "model": self.model,
                "label": self.model_label or None, "chosen": bool(self.choice and active == self.choice),
                "options": models.options(self.j.cfg, self.ready(), active, self.health)}

    async def select(self, backend: str, model: str) -> dict:
        """Сменить модель сразу, без перезапуска. Разговор начинается заново (кратко помня прошлый):
        у моделей разный формат истории, а внутри разговора модель и инструменты не меняются."""
        backend, model = str(backend or "").strip(), str(model or "").strip()
        if not self.ready().get(backend):
            raise ValueError(f"{models.TITLES.get(backend, backend)} не подключён — задайте ключ в «Настройках»")
        if not models.is_known(self.j.cfg, backend, model):
            raise ValueError(f"нет такой модели: {model}")
        async with self.lock:
            if (self.backend, self.model) != (backend, model):
                self.reset()
                if self._chat is not None:
                    await self._chat.close()
                    self._chat = None
            self.choice = (backend, model)
            if getattr(self.j, "settings", None):
                self.j.settings.set_brain(backend, model)
        return self.options()

    def chat(self):
        if self._chat is None or self._chat.name != self.backend or self._chat.chosen != (self.model or ""):
            from .llm import make_chat
            self._chat = make_chat(self.j.cfg, self.backend, self.model or "")
        return self._chat

    async def close(self) -> None:
        if self._chat is not None:
            await self._chat.close()

    def client(self):
        if self._client is None:
            import anthropic  # импорт здесь: без ключа API модуль не нужен
            self._client = anthropic.AsyncAnthropic()
        return self._client

    def note(self, text: str) -> None:
        """Служебная заметка, которую модель увидит в начале следующего сообщения."""
        self.notes.append(text)

    def tools(self) -> list[dict]:
        tools = list(TOOLS)
        if self.j.cfg.web_search and self.backend == "claude" and models.claude_web_search(self.model or ""):
            tools.append({"type": "web_search_20260209", "name": "web_search", "max_uses": 3})
        return tools

    def build_system(self) -> str:
        cfg = self.j.cfg
        facts = self.j.memory.facts()[-60:]
        projects = self.j.projects.list()
        return PERSONA.format(
            title=cfg.user_title, name=f" (имя — {cfg.user_name})" if cfg.user_name else "",
            jarvis_dir=cfg.jarvis_dir, tasks_file=cfg.tasks_file, projects_dir=cfg.projects_dir,
            finance_dir=cfg.finance_dir, journal_dir=cfg.journal_dir,
            profile=self.j.memory.profile()[:4000] or "(пусто)",
            facts="\n".join(f"- {f['text']}" for f in facts) or "(пока ничего)",
            projects=", ".join(f"{p.name}" + (f" (repo {p.repo})" if p.repo else "") for p in projects) or "нет",
        )

    def _summary(self) -> str:
        """Резюме прошлого разговора для «простого сжатия» — без лишнего запроса к модели."""
        pairs = []
        for m in self.messages:
            if m["role"] != "user" or not isinstance(m["content"], str):
                continue
            pairs.append(m["content"].split("\n", 1)[-1][:200])
        if not pairs:
            return ""
        return "Ранее в разговоре владелец говорил: " + " | ".join(pairs[-8:])

    def reset(self, keep_summary: bool = True) -> None:
        summary = self._summary() if keep_summary else ""
        self.messages, self.system, self.turns = [], None, 0
        if summary:
            self.notes.insert(0, summary)

    def _header(self, source: str, note: str | None = None) -> str:
        n = self.j.now()
        head = f"[{n:%Y-%m-%d %H:%M}, {ru.WEEKDAYS[n.weekday()]}; источник: {source}]"
        if note:
            head += f"\n[В голограмме открыта заметка: {note}]"
        if self.notes:
            head += "\n[Служебно: " + " ".join(self.notes) + "]"
            self.notes = []
        return head

    async def ask(self, text: str, source: str = "dashboard", note: str | None = None) -> Reply:
        async with self.lock:
            if self.messages and (time.time() - self.last_activity > IDLE_RESET_SECONDS
                                  or self.turns >= self.j.cfg.max_history_turns):
                self.reset()
            if self.system is None:
                self.system = self.build_system()
            self.last_activity = time.time()
            self.messages.append({"role": "user", "content": f"{self._header(source, note)}\n{text}"})
            self.turns += 1
            return await self._run(self.messages)

    async def analyze_image(self, data: bytes, mime: str, hint: str = "") -> Reply:
        """Фото чека/документа → Claude смотрит и сам вызывает инструменты (расходы, задачи)."""
        if self.backend != "claude":
            return Reply(f"Разбирать фото пока умеет только Claude, {self.j.title}. Опишите словами — запишу.",
                         kind="warn", source="system")
        async with self.lock:
            system = self.system or self.build_system()
            task = hint.strip() or ("Посмотри на изображение. Если это чек или квитанция — запиши расходы через "
                                    "money_add (одной суммой или по позициям, если категории разные). Если это "
                                    "документ или скриншот с делами — предложи задачи и добавь важные. "
                                    "Коротко доложи, что сделал.")
            msgs = [{"role": "user", "content": [
                {"type": "image", "source": {"type": "base64", "media_type": mime,
                                             "data": base64.standard_b64encode(data).decode()}},
                {"type": "text", "text": f"{self._header('камера')}\n{task}"},
            ]}]
            return await self._run(msgs, system=system)

    async def _create(self, messages: list[dict], system: str):
        model = self.model or self.j.cfg.model
        extra: dict[str, Any] = {}
        if models.claude_fallback(model):      # у Haiku серверного фолбэка нет
            extra = {"betas": [FALLBACK_BETA], "fallbacks": "default"}
        return await self.client().beta.messages.create(
            model=model,
            max_tokens=16000,
            system=system,
            tools=self.tools(),
            messages=messages,
            output_config={"effort": self.j.cfg.effort},
            cache_control={"type": "ephemeral"},
            timeout=180,                     # SDK по умолчанию ждёт 10 минут × 2 ретрая — для голоса это вечность
            **extra,
        )

    async def _run(self, messages: list[dict], system: str | None = None) -> Reply:
        system = system or self.system or self.build_system()
        if self.backend != "claude":
            return await self._run_chat(messages, system)
        import anthropic

        confirm = None
        start_len = len(messages)
        for _ in range(MAX_TOOL_ROUNDS):
            try:
                resp = await self._create(messages, system)
            except anthropic.AuthenticationError:
                del messages[start_len - 1:]
                self.health["claude"] = "ключ не принят"
                return Reply("Ключ Claude API недействителен, " + self.j.title + ". Проверьте ANTHROPIC_API_KEY.",
                             kind="error", source="system")
            except anthropic.RateLimitError:
                del messages[start_len - 1:]
                return Reply("Claude просит передышку — лимит запросов. Попробуйте через минуту.", kind="warn",
                             source="system")
            except anthropic.APIConnectionError:
                del messages[start_len - 1:]
                return Reply("Нет связи с Claude. Команды без интернета по-прежнему работают.", kind="warn",
                             source="system")
            except anthropic.APIStatusError as e:
                del messages[start_len - 1:]
                log.error("Claude API: %s", e)
                return Reply(f"Claude ответил ошибкой {e.status_code}. Подробности — в логе.", kind="error",
                             source="system")
            self._count(resp)
            self.health.pop("claude", None)
            if resp.stop_reason == "refusal":
                # история не должна содержать отклонённый ход: убираем последнее сообщение пользователя
                del messages[start_len - 1:]
                return Reply(f"Боюсь, с этим я помочь не могу, {self.j.title}.", kind="warn", source="claude")
            messages.append({"role": "assistant", "content": resp.content})
            if resp.stop_reason == "pause_turn":
                continue
            calls = [b for b in resp.content if getattr(b, "type", None) == "tool_use"]
            if resp.stop_reason != "tool_use" or not calls:
                text = "".join(b.text for b in resp.content if getattr(b, "type", None) == "text").strip()
                if resp.stop_reason == "max_tokens" and not text:
                    text = "Ответ получился слишком длинным и оборвался."
                text = text or "Готово, " + self.j.title + "."
                return Reply(text, speech=ru.speech_text(text), source="claude", confirm=confirm)
            results = []
            for call in calls:
                content, is_error, pending = await self._run_tool(call.name, call.input or {})
                if pending:
                    confirm = pending
                results.append({"type": "tool_result", "tool_use_id": call.id, "content": content,
                                **({"is_error": True} if is_error else {})})
            messages.append({"role": "user", "content": results})
        return Reply("Слишком много шагов для одной просьбы — остановился. Уточните задачу.", kind="warn",
                     source="claude", confirm=confirm)

    async def _run_chat(self, messages: list[dict], system: str) -> Reply:
        """Тот же цикл «ответ → инструменты → ответ», но через GigaChat / YandexGPT / DeepSeek (jarvis/llm.py).
        История — в формате этой модели (модель не меняется посреди работы Atom)."""
        from .llm import LLMAuthError, LLMError

        chat = self.chat()
        confirm = None
        start_len = len(messages)
        for _ in range(MAX_TOOL_ROUNDS):
            try:
                turn = await chat.complete(system, messages, TOOLS)
            except LLMAuthError as e:
                del messages[start_len - 1:]
                self.health[chat.name] = "ключ не принят"
                log.error("%s: ключ не принят: %s", chat.title, e)
                return Reply(f"{chat.title} не принял ключ, {self.j.title}: {e}. Проверьте настройки в .env.",
                             kind="error", source="system")
            except LLMError as e:
                del messages[start_len - 1:]
                log.error("%s: %s", chat.title, e)
                return Reply(f"{chat.title} сейчас недоступен: {e}. Команды без ИИ по-прежнему работают.",
                             kind="warn", source="system")
            self.health.pop(chat.name, None)
            self.usage["input"] += turn.usage[0]
            self.usage["output"] += turn.usage[1]
            if turn.refused:
                del messages[start_len - 1:]   # как и с Claude: отклонённый ход не остаётся в истории
                return Reply(f"Боюсь, с этим я помочь не могу, {self.j.title}.", kind="warn", source=chat.name)
            messages.append(turn.message)
            if not turn.calls:
                text = turn.text.strip() or f"Готово, {self.j.title}."
                return Reply(text, speech=ru.speech_text(text), source=chat.name, confirm=confirm)
            for call_id, name, args in turn.calls:
                content, is_error, pending = await self._run_tool(name, args)
                if pending:
                    confirm = pending
                messages.append(chat.tool_message(call_id, name, content, is_error))
        return Reply("Слишком много шагов для одной просьбы — остановился. Уточните задачу.", kind="warn",
                     source=chat.name, confirm=confirm)

    def _count(self, resp) -> None:
        u = getattr(resp, "usage", None)
        if u:
            self.usage["input"] += getattr(u, "input_tokens", 0) or 0
            self.usage["output"] += getattr(u, "output_tokens", 0) or 0
            self.usage["cache_read"] += getattr(u, "cache_read_input_tokens", 0) or 0

    async def _run_tool(self, name: str, args: dict) -> tuple[str, bool, dict | None]:
        j = self.j
        await j.hub.emit("tool", {"name": name, "args": args}, log_it=False)
        pending = None
        try:
            if not isinstance(args, dict):
                raise ValueError("аргументы должны быть объектом")
            if name == "tasks_list":
                res: Any = j.act_list_tasks(str(args.get("view") or "today"), args.get("project") or None)
            elif name == "task_add":
                res = await j.act_add_task(str(args["text"]), args.get("due") or None, args.get("priority") or None,
                                           args.get("project") or None)
            elif name == "task_complete":
                res = await j.act_complete_task(args.get("task_id") or None, args.get("query") or None)
            elif name == "money_add":
                amount = int(round(float(args["amount_rub"]) * 100))
                res = await j.act_money(amount, str(args.get("category") or "Прочее"), str(args.get("note") or ""),
                                        args.get("date") or None)
            elif name == "finance_report":
                res = j.act_finance_report(args.get("month") or None)
            elif name == "finance_analytics":
                res = j.act_finance_analytics(int(args.get("months") or 6))
            elif name == "assets_report":
                res = await j.act_assets()
            elif name == "memory_remember":
                res = await j.act_remember(str(args["fact"]))
            elif name == "memory_search":
                res = j.act_search(str(args["query"]), 8)
            elif name == "note_read":
                path = str(args["path"])
                path = path if j.vault.exists(path) else (j.vault.find_note(path) or path)   # можно и по названию
                text = j.vault.read(path)
                res = {"path": path, "content": text[:MAX_TOOL_RESULT], "truncated": len(text) > MAX_TOOL_RESULT}
            elif name == "notes_list":
                files = j.vault.list_files(str(args.get("folder") or "").strip("/"), exts={".md", ".txt"})
                res = {"count": len(files), "notes": files[:300], "truncated": len(files) > 300}
            elif name == "note_show":
                res = await j.act_open_note(str(args["path"]))
            elif name == "note_create":
                res = await j.act_save_note(str(args["path"]), str(args["text"]), None)
            elif name == "note_edit":
                res = await j.act_edit_note(str(args["path"]), str(args["find"]), str(args.get("replace") or ""))
            elif name == "note_append":
                path = str(args["path"])
                if not path.endswith(".md"):
                    raise ValueError("дописывать можно только .md заметки")
                rel = j.vault.append(path, str(args["text"]))
                await j.changed("memory")
                res = {"ok": True, "path": rel}
            elif name == "note_move":
                src = str(args["path"])
                src = src if j.vault.exists(src) or j.vault.is_dir(src) else (j.vault.find_note(src) or src)
                res = await j.act_move_note(src, str(args["to"]))
            elif name == "note_delete":
                item = j.ask_trash(str(args["path"]))
                pending = item.as_dict()
                res = {"status": "awaiting_confirmation", "action_id": item.id, "title": item.title}
            elif name == "journal_note":
                res = await j.act_note(str(args["text"]))
            elif name == "reminder_add":
                res = await j.act_reminder(str(args["text"]), int(args["minutes"]) * 60)
            elif name == "projects_status":
                res = await j.act_project_status(args.get("project") or None)
            elif name == "projects_synthesis":
                if args.get("create"):
                    res = await j.act_synthesis_create(str(args["create"]))
                else:
                    syn = j.act_synthesis()
                    await j.hub.emit("open_synthesis", {}, log_it=False)
                    res = {"projects": [{k: p[k] for k in ("name", "notes", "open_tasks")} for p in syn["projects"]],
                           "candidates": syn["candidates"]}
            elif name == "project_delegate":
                item = j.act_delegate(str(args["project"]), str(args["task"]), str(args.get("mode") or "github"))
                pending = item.as_dict()
                res = {"status": "awaiting_confirmation", "action_id": item.id, "title": item.title,
                       "note": "Скажи владельцу, что действие ждёт подтверждения (кнопка или «подтверждаю»)."}
            elif name == "project_create":
                res = await j.act_project_create(str(args["name"]), str(args.get("description") or ""),
                                                 str(args.get("repo") or ""),
                                                 status=str(args.get("status") or "active"))
            elif name == "project_update":
                res = {}
                for key in ("status", "repo"):
                    if args.get(key):
                        res = await j.act_project_update(str(args["project"]), key, str(args[key]))
                if not res:
                    raise ValueError("укажи status или repo")
            elif name == "project_overview":
                res = j.act_project_overview(str(args["project"]))
            elif name == "project_deploy":
                item = j.act_deploy(str(args["project"]))
                pending = item.as_dict()
                res = {"status": "awaiting_confirmation", "action_id": item.id, "title": item.title}
            elif name == "run_protocol":
                reply = await j.protocols.run(str(args["name"]), depth=1)
                if reply.confirm:
                    pending = reply.confirm
                res = {"result": reply.text}
            elif name == "system_diagnostics":
                res = j.diagnostics()
            elif name == "weather_and_rates":
                res = {"weather": await j.briefing.weather(), "rates": await j.briefing.rates()}
            else:
                return f"неизвестный инструмент {name}", True, None
        except KeyError as e:
            return f"не хватает параметра {e}", True, None
        except (ValueError, VaultError, FileNotFoundError, GitHubError, OSError) as e:
            return f"ошибка: {e}", True, None
        out = json.dumps(res, ensure_ascii=False, default=str)
        if len(out) > MAX_TOOL_RESULT:
            out = out[:MAX_TOOL_RESULT] + "…(обрезано)"
        return out, False, pending
