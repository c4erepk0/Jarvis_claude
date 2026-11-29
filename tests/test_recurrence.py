"""Повторяющиеся задачи: правило 🔁 разбирается, выполнение создаёт следующую с новой датой."""
import asyncio
from datetime import date

from jarvis.tasks import next_date, parse_line

from .conftest import make_jarvis


def test_next_date_rules():
    assert next_date(date(2026, 11, 30), "every day") == date(2026, 12, 1)
    assert next_date(date(2026, 11, 30), "every week") == date(2026, 12, 7)
    assert next_date(date(2026, 1, 31), "every month") == date(2026, 2, 28)      # конец месяца не съезжает
    assert next_date(date(2026, 11, 30), "every 2 weeks") == date(2026, 12, 14)
    assert next_date(date(2026, 11, 29), "every monday") == date(2026, 11, 30)   # 29.11.2026 — воскресенье
    assert next_date(date(2026, 11, 27), "every weekday") == date(2026, 11, 30)  # пятница → понедельник
    assert next_date(date(2026, 11, 30), "каждый вторник") is None                # незнакомое — не повторяем


def test_parse_keeps_recurrence_and_cleans_text():
    t = parse_line("Tasks/Inbox.md", 0, "- [ ] Полить цветы 🔁 every week 📅 2026-11-30 #дом")
    assert t is not None
    assert t.recurrence == "every week"
    assert t.due == "2026-11-30" and t.text == "Полить цветы" and t.tags == ["дом"]


def test_complete_creates_next_occurrence(tmp_path):
    async def run():
        j = make_jarvis(tmp_path)
        task = await j.act_add_task("Полить цветы 🔁 every week", due="2026-11-30")
        await j.act_complete_task(task["id"])
        text = j.vault.read(j.cfg.tasks_file)

        assert "- [x] Полить цветы 🔁 every week" in text   # выполненная осталась
        rows = [ln for ln in text.splitlines() if "Полить цветы" in ln]
        assert any(ln.startswith("- [x]") and "📅 2026-11-30" in ln for ln in rows)
        assert any(ln.startswith("- [ ]") and "📅 2026-12-07" in ln for ln in rows)   # следующая появилась
        await j.close()

    asyncio.run(run())
