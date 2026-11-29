"""Календарь по подписке: разбор .ics, часовые пояса, весь день, повтор, кэш и API."""
import asyncio
from datetime import datetime
from zoneinfo import ZoneInfo

from jarvis.calendar import Calendar, next_event, parse_ics, when_text

from .conftest import make_jarvis

LOCAL = ZoneInfo("Europe/Moscow")
NOW = datetime(2026, 11, 29, 12, 0, tzinfo=LOCAL)
ICS = """BEGIN:VCALENDAR
BEGIN:VEVENT
UID:one
SUMMARY:Созвон с Анной
DTSTART;TZID=Europe/Moscow:20261130T150000
DTEND;TZID=Europe/Moscow:20261130T160000
LOCATION:Zoom
END:VEVENT
BEGIN:VEVENT
UID:two
SUMMARY:Отпуск\\, день первый
DTSTART;VALUE=DATE:20261201
END:VEVENT
BEGIN:VEVENT
UID:three
SUMMARY:Планёрка
DTSTART;TZID=Europe/Moscow:20261124T090000
DTEND;TZID=Europe/Moscow:20261124T091500
RRULE:FREQ=WEEKLY;COUNT=4
END:VEVENT
BEGIN:VEVENT
UID:four
SUMMARY:UTC-событие
DTSTART:20261202T120000Z
DTEND:20261202T130000Z
END:VEVENT
END:VCALENDAR
"""


def test_parse_tz_allday_escape_and_repeat():
    events = parse_ics(ICS, local=LOCAL, start=datetime(2026, 11, 28, tzinfo=LOCAL),
                       end=datetime(2026, 12, 20, tzinfo=LOCAL))
    by_title = {e.title: e for e in events}
    assert by_title["Созвон с Анной"].start == "2026-11-30T15:00" and by_title["Созвон с Анной"].location == "Zoom"
    assert by_title["Отпуск, день первый"].all_day and by_title["Отпуск, день первый"].start == "2026-12-01"
    assert by_title["UTC-событие"].start == "2026-12-02T15:00"          # UTC+3
    assert [e.start for e in events if e.uid == "three"] == [
        "2026-12-01T09:00", "2026-12-08T09:00", "2026-12-15T09:00"]     # недельный повтор в окне


def test_when_and_next_event():
    assert when_text({"start": "2026-11-30T15:00"}, NOW) == "завтра 15:00"
    assert when_text({"start": "2026-12-01", "all_day": True}, NOW) == "весь день"
    nxt = next_event([{"start": "2026-11-30T15:00"}, {"start": "2026-12-02T10:00"}], NOW)
    assert nxt["start"] == "2026-11-30T15:00"


def test_calendar_refresh_cache_and_window(tmp_path):
    async def run():
        async def fetch(url):
            assert url.startswith("https://")
            return ICS

        cal = Calendar(tmp_path, "https://example.test/a.ics", LOCAL, fetch=fetch)
        assert cal.configured
        data = await cal.refresh(NOW)
        assert data["updated"] == "2026-11-29T12:00" and not data["errors"]
        assert (tmp_path / "calendar.json").is_file()
        up = cal.upcoming(NOW, 14)
        titles = {e["title"] for e in up}
        assert "Созвон с Анной" in titles and "Планёрка" in titles      # повтор 1 и 8 декабря
        assert all(e["start"][:10] <= "2026-12-13" for e in up)
        assert {e["start"] for e in up if e["title"] == "Планёрка"} == {"2026-12-01T09:00", "2026-12-08T09:00"}
        empty = Calendar(tmp_path / "empty", "", LOCAL)
        assert not empty.configured and empty.upcoming(NOW, 7) == []
        await empty.refresh(NOW)                       # без подписок — пустой кэш, без сети

    asyncio.run(run())


def test_action_and_api(tmp_path):
    async def run():
        j = make_jarvis(tmp_path, calendar_ics="https://example.test/a.ics")

        async def fetch(url):
            return ICS

        j.calendar.fetch = fetch
        j.now = lambda: NOW
        res = await j.act_calendar_refresh()
        assert res["configured"] and len(res["events"]) >= 3
        view = j.act_calendar(7)
        assert view["next"]["start"] == "2026-11-30T15:00"
        await j.close()

        empty = make_jarvis(tmp_path / "empty")
        try:
            await empty.act_calendar_refresh()
        except ValueError as e:
            assert "CALENDAR_ICS" in str(e)
        else:
            raise AssertionError("без настройки обновление должно падать понятной ошибкой")
        await empty.close()

    asyncio.run(run())
