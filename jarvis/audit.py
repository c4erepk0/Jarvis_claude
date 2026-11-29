"""Журнал действий Atom: что сделано, кем попрошено и что можно отменить.

Зачем отдельный модуль: `Jarvis.log()` пишет прозу в дневную заметку — её удобно читать, но нельзя
проверить и по ней не откатишь правку. Здесь — append-only JSONL в `data/audit/` (вне хранилища:
журнал не синхронизируется в Obsidian и не раздувает git), цепочка хешей от подмены и снимки «до»
для отката правок заметок.

Формат строки (поля стабильны, их читает окно «Журнал»):
    id, ts, actor, action, kind, target, summary, risk, before, after, undo, meta, prev, hash
`before`/`after` — короткие хеши содержимого, не сам текст: заметки остаются в хранилище.
Снимок «до» лежит в `data/audit/snapshots/<id>.md`, только у действий с `undo.kind == "note"`.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

# классы риска: 0 — чтение, 1 — обратимая запись, 2 — внешняя запись, 3 — необратимое/деньги/деплой
RISK = {0: "чтение", 1: "запись", 2: "внешнее", 3: "необратимое"}
SECRET = re.compile(r"(pass(word)?|token|secret|api[_-]?key|auth|код|пароль|токен|ключ)", re.I)
SNAPSHOT_KEEP = 200


def _now(when: datetime | None = None) -> str:
    return (when or datetime.now().astimezone()).isoformat(timespec="seconds")


def digest(text: str | None) -> str:
    """Короткий хеш содержимого — в журнале вместо самого текста."""
    if text is None:
        return ""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _clean(value: Any, depth: int = 0) -> Any:
    """Секреты в журнал не попадают даже случайно: ключи с «token/password/ключ» заменяются маской."""
    if depth > 3:
        return "…"
    if isinstance(value, dict):
        return {k: ("***" if SECRET.search(str(k)) else _clean(v, depth + 1)) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clean(v, depth + 1) for v in value][:50]
    if isinstance(value, str):
        return value[:500]
    return value


class ActionLog:
    """Журнал в `data/audit/ГГГГ-ММ.jsonl` + head.json с последним хешем."""

    def __init__(self, root: Path, *, keep_days: int = 365):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.snapshots = self.root / "snapshots"
        self.head = self.root / "head.json"
        self.keep_days = keep_days

    # ---------- запись ----------
    def record(self, *, action: str, target: str = "", summary: str = "", actor: str = "atom",
               risk: int = 1, before: str | None = None, after: str | None = None,
               undo: dict | None = None, meta: dict | None = None,
               when: datetime | None = None) -> dict:
        """Дописать действие. `before` — текст «до» (для отката), в журнал идёт только его хеш."""
        entry_id = uuid.uuid4().hex[:12]
        kind = action.split(".", 1)[0] or "system"
        snap = None
        if undo and undo.get("kind") == "note" and before is not None:
            snap = self._snapshot(entry_id, before)
            undo = {**undo, "snapshot": snap}
        prev = self._last_hash()
        entry = {
            "id": entry_id,
            "ts": _now(when),
            "actor": str(actor)[:80] or "atom",
            "action": action,
            "kind": kind,
            "target": str(target)[:300],
            "summary": str(summary)[:300],
            "risk": int(risk),
            "before": digest(before),
            "after": digest(after),
            "undo": _clean(undo) if undo else None,
            "meta": _clean(meta) if meta else None,
            "prev": prev,
        }
        entry["hash"] = self._hash(entry)
        with self._file(when).open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False, sort_keys=True) + "\n")
        self.head.write_text(json.dumps({"hash": entry["hash"], "id": entry_id, "ts": entry["ts"]},
                                        ensure_ascii=False), encoding="utf-8")
        if snap:
            self._prune_snapshots()
        self._prune_months()
        return entry

    def _snapshot(self, entry_id: str, text: str) -> str:
        self.snapshots.mkdir(parents=True, exist_ok=True)
        path = self.snapshots / f"{entry_id}.md"
        path.write_text(text, encoding="utf-8")
        return path.relative_to(self.root).as_posix()

    def snapshot_text(self, undo: dict | None) -> str | None:
        """Текст «до» для отката; None — снимка нет (старое действие, текст не сохраняли)."""
        rel = (undo or {}).get("snapshot")
        if not rel:
            return None
        path = (self.root / rel).resolve()
        if self.root.resolve() not in path.parents or not path.exists():
            return None
        return path.read_text(encoding="utf-8")

    # ---------- чтение ----------
    def tail(self, limit: int = 50, *, kind: str = "") -> list[dict]:
        """Последние действия, новые сверху. `kind` — заметки/задачи/деньги/система/…"""
        out: list[dict] = []
        for path in sorted(self.root.glob("*.jsonl"), reverse=True):
            try:
                lines = path.read_text(encoding="utf-8").splitlines()
            except OSError:
                continue
            for line in reversed(lines):
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if kind and e.get("kind") != kind:
                    continue
                out.append(e)
                if len(out) >= limit:
                    return out
        return out

    def get(self, entry_id: str) -> dict | None:
        for path in sorted(self.root.glob("*.jsonl"), reverse=True):
            try:
                for line in path.read_text(encoding="utf-8").splitlines():
                    if f'"id": "{entry_id}"' in line:
                        return json.loads(line)
            except (OSError, ValueError):
                continue
        return None

    def can_undo(self, entry: dict) -> bool:
        undo = entry.get("undo") or {}
        return undo.get("kind") == "note" and bool(self.snapshot_text(undo))

    def count(self) -> int:
        try:
            return sum(len(p.read_text(encoding="utf-8").splitlines()) for p in self.root.glob("*.jsonl"))
        except OSError:
            return 0

    # ---------- целостность ----------
    def verify(self) -> tuple[bool, str]:
        """Проверить цепочку хешей: пропуск, правка или перестановка строки — ошибка."""
        prev = ""
        seen = 0
        for path in sorted(self.root.glob("*.jsonl")):
            try:
                lines = path.read_text(encoding="utf-8").splitlines()
            except OSError as e:
                return False, f"{path.name}: {e}"
            for n, line in enumerate(lines, 1):
                try:
                    e = json.loads(line)
                except ValueError:
                    return False, f"{path.name}:{n}: строка не JSON"
                if e.get("prev") != prev:
                    return False, f"{path.name}:{n}: разорвана цепочка"
                if self._hash(e) != e.get("hash"):
                    return False, f"{path.name}:{n}: строка изменена"
                prev = e["hash"]
                seen += 1
        return True, f"проверено {seen} записей"

    # ---------- служебное ----------
    def _file(self, when: datetime | None = None) -> Path:
        return self.root / f"{(when or datetime.now()).strftime('%Y-%m')}.jsonl"

    def _last_hash(self) -> str:
        try:
            return str(json.loads(self.head.read_text(encoding="utf-8")).get("hash") or "")
        except (OSError, ValueError):
            return self._scan_last() or ""

    def _scan_last(self) -> str:
        for path in sorted(self.root.glob("*.jsonl"), reverse=True):
            try:
                lines = [x for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]
            except OSError:
                continue
            if lines:
                try:
                    return str(json.loads(lines[-1]).get("hash") or "")
                except ValueError:
                    continue
        return ""

    @staticmethod
    def _hash(entry: dict) -> str:
        body = {k: v for k, v in entry.items() if k != "hash"}
        return hashlib.sha256(json.dumps(body, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()

    def _prune_snapshots(self) -> None:
        try:
            files = sorted(self.snapshots.glob("*.md"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            return
        for old in files[SNAPSHOT_KEEP:]:
            try:
                old.unlink()
            except OSError:
                pass

    def _prune_months(self) -> None:
        if self.keep_days <= 0:
            return
        edge = time.time() - self.keep_days * 86400
        for path in self.root.glob("*.jsonl"):
            try:
                if path.stat().st_mtime < edge:
                    path.unlink()
            except OSError:
                pass


def entries(log: ActionLog, limit: int = 50, kind: str = "") -> list[dict]:
    """Для API: убираем служебные поля цепочки, оставляем то, что показывает окно."""
    out = []
    for e in log.tail(limit, kind=kind):
        out.append({k: e.get(k) for k in ("id", "ts", "actor", "action", "kind", "target", "summary",
                                          "risk", "before", "after", "meta")}
                   | {"undo": bool(log.can_undo(e))})
    return out


def kinds() -> Iterable[tuple[str, str]]:
    return (("", "Все"), ("note", "Заметки"), ("task", "Задачи"), ("money", "Деньги"),
            ("confirm", "Подтверждения"), ("system", "Система"), ("operator", "Команда"))
