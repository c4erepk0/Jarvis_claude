// Повторяющиеся задачи в ядре для iPhone — паритет с jarvis/tasks.py (тест Python — tests/test_recurrence.py).
import assert from "node:assert/strict";
import { test } from "node:test";

import { nextDate, parseLine } from "../../jarvis/webapp/static/core/tasks.js";

test("правило 🔁 разбирается, текст задачи очищается", () => {
  const t = parseLine("Tasks/Inbox.md", 0, "- [ ] Полить цветы 🔁 every week 📅 2026-11-30 #дом");
  assert.ok(t);
  assert.equal(t.recurrence, "every week");
  assert.equal(t.due, "2026-11-30");
  assert.equal(t.text, "Полить цветы");
  assert.deepEqual(t.tags, ["дом"]);
});

test("следующая дата по правилу — как в Python", () => {
  assert.equal(nextDate("2026-11-30", "every day"), "2026-12-01");
  assert.equal(nextDate("2026-11-30", "every week"), "2026-12-07");
  assert.equal(nextDate("2026-01-31", "every month"), "2026-02-28");     // конец месяца не съезжает
  assert.equal(nextDate("2026-11-30", "every 2 weeks"), "2026-12-14");
  assert.equal(nextDate("2026-11-29", "every monday"), "2026-11-30");    // 29.11.2026 — воскресенье
  assert.equal(nextDate("2026-11-27", "every weekday"), "2026-11-30");   // пятница → понедельник
  assert.equal(nextDate("2026-11-30", "каждый вторник"), null);
});
