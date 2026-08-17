"""Thin client for the Node backend.

Every call is async so Reflex event handlers can await them without blocking
the websocket that drives the UI.
"""

import json
import os
from typing import Any, AsyncIterator

import httpx

BASE_URL = os.environ.get("SUPERHERO_API", "http://127.0.0.1:8787")

# Agent turns are long-running; only the connect phase should time out fast.
_TIMEOUT = httpx.Timeout(connect=5.0, read=None, write=30.0, pool=5.0)


async def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(base_url=BASE_URL, timeout=_TIMEOUT)


async def health() -> dict[str, Any]:
    async with await _client() as c:
        r = await c.get("/health")
        r.raise_for_status()
        return r.json()


async def list_workspaces() -> list[dict[str, Any]]:
    async with await _client() as c:
        r = await c.get("/workspaces")
        r.raise_for_status()
        return r.json()


async def create_workspace(name: str, local_path: str) -> dict[str, Any]:
    async with await _client() as c:
        r = await c.post("/workspaces", json={"name": name, "localPath": local_path})
        if r.status_code >= 400:
            raise RuntimeError(r.json().get("error", r.text))
        return r.json()


async def get_workspace(workspace_id: str) -> dict[str, Any]:
    async with await _client() as c:
        r = await c.get(f"/workspaces/{workspace_id}")
        r.raise_for_status()
        return r.json()


async def get_history(workspace_id: str) -> dict[str, Any]:
    async with await _client() as c:
        r = await c.get(f"/workspaces/{workspace_id}/history")
        r.raise_for_status()
        return r.json()


async def get_change(change_id: int) -> dict[str, Any]:
    async with await _client() as c:
        r = await c.get(f"/changes/{change_id}")
        r.raise_for_status()
        return r.json()


async def change_action(change_id: int, action: str) -> dict[str, Any]:
    """action is one of: approve, reject, revert."""
    async with await _client() as c:
        r = await c.post(f"/changes/{change_id}/{action}")
        if r.status_code >= 400:
            raise RuntimeError(r.json().get("error", r.text))
        return r.json()


async def stream_chat(workspace_id: str, prompt: str) -> AsyncIterator[tuple[str, Any]]:
    """Yield (event_name, data) pairs from the backend's SSE stream."""
    async with await _client() as c:
        async with c.stream(
            "POST",
            f"/workspaces/{workspace_id}/chat",
            json={"prompt": prompt},
        ) as r:
            if r.status_code >= 400:
                body = await r.aread()
                try:
                    message = json.loads(body).get("error", body.decode())
                except Exception:
                    message = body.decode()
                yield "error", {"message": message}
                return

            event = "message"
            async for line in r.aiter_lines():
                if not line:
                    continue
                if line.startswith("event: "):
                    event = line[7:].strip()
                elif line.startswith("data: "):
                    payload = line[6:]
                    try:
                        yield event, json.loads(payload)
                    except json.JSONDecodeError:
                        yield event, payload
