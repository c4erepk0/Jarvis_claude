"""Журнал действий: цепочка хешей, маскировка секретов, откат правки заметки."""
import asyncio
import json

import pytest
from aiohttp.test_utils import TestClient, TestServer

from jarvis.audit import ActionLog, entries
from jarvis.web import build_app
from jarvis.vault import content_version

from .conftest import make_jarvis


def test_chain_redaction_and_tamper(tmp_path):
    log = ActionLog(tmp_path / "audit")
    first = log.record(action="note.save", target="Home.md", summary="Заметка изменена", actor="владелец",
                       before="старое", after="новое", undo={"kind": "note", "path": "Home.md"},
                       meta={"token": "секрет", "path": "Home.md"})
    second = log.record(action="task.add", target="t1", summary="Задача: позвонить")
    assert first["prev"] == "" and second["prev"] == first["hash"]
    assert log.count() == 2
    ok, msg = log.verify()
    assert ok, msg

    # секрет в журнал не попал, но метаданные остались
    raw = (tmp_path / "audit" / f"{first['ts'][:7]}.jsonl").read_text(encoding="utf-8")
    assert "секрет" not in raw and json.loads(raw.splitlines()[0])["meta"]["token"] == "***"
    # «до» хранится снимком, а не текстом строки
    assert log.snapshot_text(first["undo"]) == "старое"

    # подмена строки ломает и хеш, и цепочку следующей
    rows = raw.splitlines()
    rows[0] = rows[0].replace("Заметка изменена", "Заметка подменена")
    (tmp_path / "audit" / f"{first['ts'][:7]}.jsonl").write_text("\n".join(rows) + "\n", encoding="utf-8")
    ok, msg = log.verify()
    assert not ok and "изменена" in msg


def test_tail_filters_and_api_shape(tmp_path):
    log = ActionLog(tmp_path / "audit")
    log.record(action="note.save", target="A.md", summary="A")
    log.record(action="money.add", target="Кафе", summary="Расход")
    log.record(action="note.trash", target="B.md", summary="B")
    assert [e["action"] for e in log.tail(2)] == ["note.trash", "money.add"]
    assert [e["action"] for e in log.tail(5, kind="note")] == ["note.trash", "note.save"]
    view = entries(log, 10)
    assert set(view[0]) == {"id", "ts", "actor", "action", "kind", "target", "summary", "risk",
                            "before", "after", "meta", "undo"}
    assert view[0]["undo"] is False


def test_note_undo_restores_previous_version(tmp_path):
    async def run():
        j = make_jarvis(tmp_path)
        path = await j.act_create_note("Projects/Журнал.md", content="версия 1\n")
        rel = path["path"]
        base = content_version(j.vault.read(rel))
        await j.act_save_note(rel, "версия 2\n", base)
        assert j.vault.read(rel) == "версия 2\n"

        entry = j.audit_view(1)[0]
        assert entry["action"] == "note.save" and entry["undo"] is True
        res = await j.undo_action(entry["id"])
        assert res["path"] == rel
        assert j.vault.read(rel) == "версия 1\n"          # текст «до» вернулся
        assert j.audit_view(1)[0]["action"] == "note.undo"
        await j.close()

    asyncio.run(run())


def test_undo_rejects_unknown_and_unsnapshotted(tmp_path):
    async def run():
        j = make_jarvis(tmp_path)
        with pytest.raises(ValueError, match="нет"):
            await j.undo_action("нетакого")
        await j.act_create_note("Projects/Новая.md", content="x\n")
        entry = j.audit_view(1)[0]
        assert entry["action"] == "note.create" and entry["undo"] is False
        with pytest.raises(ValueError, match="нельзя отменить"):
            await j.undo_action(entry["id"])
        await j.close()

    asyncio.run(run())


def test_api_owner_only_and_shape(tmp_path):
    async def run():
        j = make_jarvis(tmp_path)
        await j.act_create_note("Projects/API.md", content="a\n")
        async with TestClient(TestServer(build_app(j))) as c:
            await c.post("/api/setup", json={"mode": "password", "password": "корень-123"})
            data = await (await c.get("/api/audit?limit=5")).json()
            assert data["items"][0]["action"] == "note.create" and data["kinds"]
            assert (await (await c.get("/api/audit/verify")).json())["ok"] is True
            r = await c.post(f"/api/audit/{data['items'][0]['id']}/undo", json={})
            assert r.status == 400                                     # создание не отменяется
        await j.close()

    asyncio.run(run())
