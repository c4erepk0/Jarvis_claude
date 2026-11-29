"""Календарь по подписке: читаем `.ics` (iCalendar), без OAuth и ключей.

Почему подписка, а не CalDAV: ссылку на `.ics` отдаёт Яндекс, Google, Nextcloud и любой календарь —
её можно вставить в `.env` и не хранить пароли. Запись событий и двусторонняя синхронизация — следующий шаг.
Кэш — `data/calendar.json`, чтобы дашборд открывался без сети. Разбор покрыт `tests/test_calendar.py`.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Awaitable, Callable, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

log = logging.getLogger("jarvis.calendar")
Fetch = Callable[[str], Awaitable[str]]
MAX_EVENTS = 500


@dataclass
class Event:
    uid: str
    title: str
    start: str                  # локальное ISO без секунд: 2026-11-30T15:00 (для DATE — 2026-11-30)
    end: str
    all_day: bool = False
    location: str = ""
    calendar: str = ""

    def as_dict(self) -> dict:
        return asdict(self)


def _unfold(text: str) -> list[str]:
    """Строки iCalendar длиннее 75 символов переносятся: продолжение начинается с пробела или табуляции."""
    out: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and out:
            out[-1] += raw[1:]
        else:
            out.append(raw)
    return out


def _unescape(value: str) -> str:
    return (value.replace("\\n", "\n").replace("\\N", "\n").replace("\\,", ",")
            .replace("\\;", ";").replace("\\\\", "\\").strip())


def _params(name: str) -> tuple[str, dict[str, str]]:
    parts = name.split(";")
    return parts[0].upper(), {p.split("=", 1)[0].upper(): p.split("=", 1)[1] if "=" in p else "" for p in parts[1:]}


def _zone(name: str | None, default):
    if not name:
        return default
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return default


def _parse_dt(value: str, params: dict[str, str], local) -> tuple[datetime, bool]:
    """Дата/время события в локальном поясе. Второе значение — «весь день»."""
    value = value.strip()
    if params.get("VALUE", "").upper() == "DATE" or re.fullmatch(r"\d{8}", value):
        return datetime.strptime(value[:8], "%Y%m%d").replace(tzinfo=local), True
    if value.endswith("Z"):
        dt = datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        return dt.astimezone(local), False
    zone = _zone(params.get("TZID"), local)
    try:
        dt = datetime.strptime(value[:15], "%Y%m%dT%H%M%S")
    except ValueError:
        dt = datetime.strptime(value[:13], "%Y%m%dT%H%M")
    return dt.replace(tzinfo=zone).astimezone(local), False


def _add_months(dt: datetime, n: int) -> datetime:
    month = dt.month - 1 + n
    year = dt.year + month // 12
    month = month % 12 + 1
    day = min(dt.day, _month_days(year, month))
    return dt.replace(year=year, month=month, day=day)


def _month_days(year: int, month: int) -> int:
    nxt = date(year + (month == 12), month % 12 + 1, 1)
    return (nxt - timedelta(days=1)).day


def _rule(prop: str) -> dict:
    out = {}
    for part in prop.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.upper()] = v
    return out


def _occurrences(start: datetime, rule: str, until: datetime, limit: int = 200) -> list[datetime]:
    """Простые повторы iCalendar: DAILY/WEEKLY/MONTHLY, INTERVAL, COUNT, UNTIL, BYDAY для недель."""
    r = _rule(rule)
    freq = r.get("FREQ", "").upper()
    if freq not in ("DAILY", "WEEKLY", "MONTHLY"):
        return [start]
    step = max(1, int(r.get("INTERVAL", "1") or 1))
    count = int(r["COUNT"]) if r.get("COUNT", "").isdigit() else None
    end = until
    if r.get("UNTIL"):
        try:
            end = min(end, _parse_dt(r["UNTIL"], {}, start.tzinfo)[0])
        except ValueError:
            pass
    byday = [d.strip().upper()[:2] for d in r.get("BYDAY", "").split(",") if d.strip()]
    days = {"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}
    out, cur, n = [], start, 0
    while cur <= end and len(out) < limit and (count is None or n < count):
        if freq == "WEEKLY" and byday:
            week = cur - timedelta(days=cur.weekday())
            for code in byday:
                if code in days:
                    cand = week + timedelta(days=days[code])
                    if cand >= start and cand <= end and (count is None or len(out) < count):
                        out.append(cand)
        else:
            out.append(cur)
        n += 1
        if freq == "DAILY":
            cur += timedelta(days=step)
        elif freq == "WEEKLY":
            cur += timedelta(weeks=step)
        else:
            cur = _add_months(cur, step)
    return out


def parse_ics(text: str, *, local, start: datetime | None = None, end: datetime | None = None,
              name: str = "") -> list[Event]:
    """События из текста `.ics` в окне [start, end] (по умолчанию — от вчера на 60 дней вперёд)."""
    now = datetime.now(local)
    window_start = start or now - timedelta(days=1)
    window_end = end or now + timedelta(days=60)
    events: list[Event] = []
    block: dict[str, tuple[str, dict[str, str]]] | None = None
    excludes: set[str] = set()
    for line in _unfold(text):
        if line == "BEGIN:VEVENT":
            block = {}
            excludes = set()
            continue
        if line == "END:VEVENT":
            if block is not None:
                events.extend(_event(block, local, window_start, window_end, name, excludes))
            block = None
            continue
        if block is None or ":" not in line:
            continue
        key, value = line.split(":", 1)
        prop, params = _params(key)
        if prop == "EXDATE":
            for v in value.split(","):
                try:
                    excludes.add(_parse_dt(v, params, local)[0].isoformat())
                except ValueError:
                    pass
        else:
            block[prop] = (value, params)
    events.sort(key=lambda e: (e.start, e.title))
    return events[:MAX_EVENTS]


def _event(block: dict[str, tuple[str, dict[str, str]]], local, window_start: datetime,
           window_end: datetime, name: str, excludes: set[str]) -> list[Event]:
    if "DTSTART" not in block:
        return []
    try:
        start, all_day = _parse_dt(*block["DTSTART"], local)
    except ValueError:
        return []
    if "DTEND" in block:
        try:
            end, _ = _parse_dt(*block["DTEND"], local)
        except ValueError:
            end = start + (timedelta(days=1) if all_day else timedelta(hours=1))
    elif "DURATION" in block:
        end = start + _duration(block["DURATION"][0], all_day)
    else:
        end = start + (timedelta(days=1) if all_day else timedelta(hours=1))
    title = _unescape(block.get("SUMMARY", ("Без названия", {}))[0]) or "Без названия"
    location = _unescape(block.get("LOCATION", ("", {}))[0])
    uid = _unescape(block.get("UID", ("", {}))[0]) or f"{title}:{start.isoformat()}"
    starts = [start]
    if "RRULE" in block:
        starts = _occurrences(start, block["RRULE"][0], window_end)
    out = []
    for st in starts:
        if st.isoformat() in excludes:
            continue
        en = st + (end - start)
        if en < window_start or st > window_end:
            continue
        out.append(Event(uid=uid, title=title, start=_iso(st, all_day), end=_iso(en, all_day),
                         all_day=all_day, location=location, calendar=name))
    return out


def _iso(dt: datetime, all_day: bool) -> str:
    return dt.date().isoformat() if all_day else dt.strftime("%Y-%m-%dT%H:%M")


def _duration(value: str, all_day: bool) -> timedelta:
    m = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?", value.strip().upper())
    if not m:
        return timedelta(days=1) if all_day else timedelta(hours=1)
    return timedelta(days=int(m.group(1) or 0), hours=int(m.group(2) or 0), minutes=int(m.group(3) or 0))


async def _http_get(url: str) -> str:
    import aiohttp
    timeout = aiohttp.ClientTimeout(total=12)
    async with aiohttp.ClientSession(timeout=timeout) as s:
        async with s.get(url, headers={"User-Agent": "Atom calendar"}) as r:
            r.raise_for_status()
            return await r.text(errors="replace")


class Calendar:
    """Подписки `.ics` и кэш на диск: дашборд не ждёт сеть, обновление — по кнопке или при старте."""

    def __init__(self, data_dir: Path, urls: Iterable[str] | str, local, fetch: Fetch | None = None):
        self.path = Path(data_dir) / "calendar.json"
        self.local = local
        self.fetch = fetch or _http_get
        raw = urls.split(",") if isinstance(urls, str) else urls
        self.urls = [u.strip() for u in raw if u and u.strip().startswith(("https://", "http://"))]

    @property
    def configured(self) -> bool:
        return bool(self.urls)

    def load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"updated": "", "events": [], "errors": []}
        if not isinstance(data, dict):
            return {"updated": "", "events": [], "errors": []}
        data.setdefault("events", [])
        data.setdefault("errors", [])
        data.setdefault("updated", "")
        return data

    async def refresh(self, now: datetime | None = None) -> dict:
        now = now or datetime.now(self.local)
        start, end = now - timedelta(days=1), now + timedelta(days=60)
        events: dict[str, Event] = {}
        errors = []
        if self.configured:
            results = await asyncio.gather(*(self._one(u, start, end) for u in self.urls), return_exceptions=True)
            for url, res in zip(self.urls, results):
                if isinstance(res, Exception):
                    errors.append({"url": url, "error": type(res).__name__})
                    continue
                for e in res:
                    # у повторов один UID на все даты: ключ — UID+начало, иначе останется только последняя
                    events[f"{e.uid}@{e.start}"] = e
        data = {"updated": now.strftime("%Y-%m-%dT%H:%M"), "events": [e.as_dict() for e in events.values()],
                "errors": errors}
        data["events"].sort(key=lambda e: (e["start"], e["title"]))
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            log.exception("не удалось сохранить кэш календаря")
        return data

    async def _one(self, url: str, start: datetime, end: datetime) -> list[Event]:
        text = await self.fetch(url)
        return parse_ics(text, local=self.local, start=start, end=end, name=_host(url))

    def upcoming(self, now: datetime | None = None, days: int = 7) -> list[dict]:
        now = now or datetime.now(self.local)
        edge = (now + timedelta(days=max(1, min(90, days)))).strftime("%Y-%m-%dT%H:%M")
        today = now.date().isoformat()
        out = []
        for e in self.load()["events"]:
            if e.get("all_day"):
                if today <= str(e.get("start"))[:10] <= edge[:10]:
                    out.append(e)
            elif str(e.get("end", "")) >= now.strftime("%Y-%m-%dT%H:%M") and str(e.get("start", "")) <= edge:
                out.append(e)
        return out[:MAX_EVENTS]


def _host(url: str) -> str:
    try:
        from urllib.parse import urlparse
        return urlparse(url).hostname or "календарь"
    except ValueError:
        return "календарь"


def next_event(events: list[dict], now: datetime) -> dict | None:
    """Ближайшее событие — для брифинга и ответа «что дальше»."""
    edge = now.strftime("%Y-%m-%dT%H:%M")
    later = [e for e in events if (e.get("start") or "") >= edge and not e.get("all_day")]
    return min(later, key=lambda e: e["start"]) if later else None


def when_text(event: dict, now: datetime | None = None) -> str:
    """«сегодня 15:00», «завтра 09:30», «30.11 15:00» — по-русски; now — для тестов и брифинга."""
    start = str(event.get("start") or "")
    if event.get("all_day"):
        return "весь день"
    try:
        dt = datetime.strptime(start, "%Y-%m-%dT%H:%M")
    except ValueError:
        return start
    today = (now or datetime.now()).date()
    if dt.date() == today:
        return f"сегодня {dt:%H:%M}"
    if dt.date() == today + timedelta(days=1):
        return f"завтра {dt:%H:%M}"
    return dt.strftime("%d.%m %H:%M")
