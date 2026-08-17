"""Application state: workspaces, chat transcript, and the diff review queue."""

import dataclasses
from typing import Any

import reflex as rx

from . import api


@dataclasses.dataclass
class Message:
    role: str
    content: str


@dataclasses.dataclass
class Workspace:
    id: str
    name: str
    local_path: str


@dataclasses.dataclass
class Change:
    id: int
    summary: str
    status: str
    files: list[str] = dataclasses.field(default_factory=list)
    commit_sha: str = ""


class State(rx.State):
    # connection
    backend_ok: bool = False
    error: str = ""

    # workspaces
    workspaces: list[Workspace] = []
    active_id: str = ""
    active_name: str = ""
    active_path: str = ""
    tree_clean: bool = True

    # new-workspace form
    new_name: str = ""
    new_path: str = ""

    # chat
    messages: list[Message] = []
    prompt: str = ""
    running: bool = False
    activity: str = ""

    # changes
    changes: list[Change] = []
    open_diff: str = ""
    open_diff_id: int = 0

    # --- form setters (Reflex 0.9 no longer generates these implicitly) ---

    @rx.event
    def set_new_name(self, value: str):
        self.new_name = value

    @rx.event
    def set_new_path(self, value: str):
        self.new_path = value

    @rx.event
    def set_prompt(self, value: str):
        self.prompt = value

    @rx.var
    def has_workspace(self) -> bool:
        return self.active_id != ""

    @rx.var
    def pending_change_id(self) -> int:
        for change in self.changes:
            if change.status == "proposed":
                return change.id
        return 0

    # --- lifecycle -------------------------------------------------------

    @rx.event(background=True)
    async def on_load(self):
        try:
            await api.health()
            async with self:
                self.backend_ok = True
                self.error = ""
        except Exception as exc:
            async with self:
                self.backend_ok = False
                self.error = f"Backend unreachable at {api.BASE_URL} — {exc}"
            return
        await self._reload_workspaces()

    async def _reload_workspaces(self):
        rows = await api.list_workspaces()
        async with self:
            self.workspaces = [
                Workspace(id=r["id"], name=r["name"], local_path=r["local_path"])
                for r in rows
            ]

    # --- workspace management -------------------------------------------

    @rx.event(background=True)
    async def add_workspace(self):
        async with self:
            name, path = self.new_name.strip(), self.new_path.strip()
        if not name or not path:
            async with self:
                self.error = "Both a name and a folder path are required."
            return
        try:
            created = await api.create_workspace(name, path)
        except Exception as exc:
            async with self:
                self.error = str(exc)
            return
        async with self:
            self.new_name = ""
            self.new_path = ""
            self.error = ""
        await self._reload_workspaces()
        await self._select(created["id"])

    @rx.event(background=True)
    async def select_workspace(self, workspace_id: str):
        await self._select(workspace_id)

    async def _select(self, workspace_id: str):
        try:
            workspace = await api.get_workspace(workspace_id)
            history = await api.get_history(workspace_id)
        except Exception as exc:
            async with self:
                self.error = str(exc)
            return

        async with self:
            self.active_id = workspace_id
            self.active_name = workspace["name"]
            self.active_path = workspace["local_path"]
            self.tree_clean = workspace.get("git", {}).get("clean", True)
            self.messages = [
                Message(role=m["role"], content=m["content"])
                for m in history.get("messages", [])
            ]
            self.changes = _to_changes(history.get("changes", []))
            self.open_diff = ""
            self.open_diff_id = 0
            self.error = ""

    # --- chat ------------------------------------------------------------

    @rx.event(background=True)
    async def send_prompt(self):
        async with self:
            prompt = self.prompt.strip()
            workspace_id = self.active_id
            if not prompt or not workspace_id or self.running:
                return
            self.messages.append(Message(role="user", content=prompt))
            self.messages.append(Message(role="assistant", content=""))
            self.prompt = ""
            self.running = True
            self.activity = "starting…"
            self.error = ""

        try:
            async for event, data in api.stream_chat(workspace_id, prompt):
                async with self:
                    if event == "text":
                        self.messages[-1].content += data.get("text", "")
                        self.activity = "writing…"
                    elif event == "tool_use":
                        self.activity = f"{data.get('name', 'tool')}…"
                    elif event == "change":
                        if data:
                            self.activity = "change proposed"
                    elif event == "error":
                        self.error = data.get("message", "agent run failed")
                    elif event == "done":
                        self.activity = ""
        except Exception as exc:
            async with self:
                self.error = str(exc)
        finally:
            async with self:
                self.running = False
                self.activity = ""
            await self._refresh_changes()

    async def _refresh_changes(self):
        if not self.active_id:
            return
        history = await api.get_history(self.active_id)
        workspace = await api.get_workspace(self.active_id)
        async with self:
            self.changes = _to_changes(history.get("changes", []))
            self.tree_clean = workspace.get("git", {}).get("clean", True)

    # --- diff review -----------------------------------------------------

    @rx.event(background=True)
    async def show_diff(self, change_id: int):
        change = await api.get_change(change_id)
        async with self:
            self.open_diff = change.get("diff", "")
            self.open_diff_id = change_id

    @rx.event
    def close_diff(self):
        self.open_diff = ""
        self.open_diff_id = 0

    @rx.event(background=True)
    async def approve(self, change_id: int):
        await self._act(change_id, "approve")

    @rx.event(background=True)
    async def reject(self, change_id: int):
        await self._act(change_id, "reject")

    @rx.event(background=True)
    async def revert(self, change_id: int):
        await self._act(change_id, "revert")

    async def _act(self, change_id: int, action: str):
        try:
            await api.change_action(change_id, action)
        except Exception as exc:
            async with self:
                self.error = str(exc)
            return
        async with self:
            self.open_diff = ""
            self.open_diff_id = 0
            self.error = ""
        await self._refresh_changes()


def _to_changes(rows: list[dict[str, Any]]) -> list[Change]:
    return [
        Change(
            id=r["id"],
            summary=r.get("summary") or "(no summary)",
            status=r["status"],
            files=list(r.get("files") or []),
            commit_sha=r.get("commit_sha") or "",
        )
        for r in rows
    ]
