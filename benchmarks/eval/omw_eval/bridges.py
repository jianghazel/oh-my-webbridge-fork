from __future__ import annotations

import json
import os
import subprocess
import time
from collections.abc import Callable
from typing import Any, TypedDict

import httpx
from pydantic import Field, create_model

BridgeStepModel = create_model(
    "BridgeStep",
    action=(str, ...),
    signature=(str, ...),
    duration_ms=(float, ...),
    ok=(bool, ...),
    output_text=(str, ...),
    wire_bytes=(int, ...),
    error_code=(str | None, None),
)

BridgeTrajectoryModel = create_model(
    "BridgeTrajectory",
    bridge=(str, ...),
    session=(str, ...),
    steps=(list[BridgeStepModel], Field(default_factory=list)),  # type: ignore[valid-type]
    final_answer=(str, ""),
    input_tokens=(int, 0),
    cached_input_tokens=(int, 0),
    output_tokens=(int, 0),
    reasoning_tokens=(int, 0),
    cost_usd=(float, 0.0),
    stealth_blocked=(bool, False),
    infra_error=(bool, False),
)


BridgeHandle = TypedDict(
    "BridgeHandle",
    {
        "name": str,
        "category": str,
        "healthcheck": Callable[[], tuple[bool, str]],
        "call_action": Callable[[str, str, dict[str, Any]], Any],
        "run_end_to_end_task": Callable[..., Any] | None,
    },
)


def make_step(
    *,
    action: str,
    signature: str,
    duration_ms: float,
    ok: bool,
    output_text: str,
    wire_bytes: int,
    error_code: str | None = None,
) -> Any:
    return BridgeStepModel(
        action=action,
        signature=signature,
        duration_ms=duration_ms,
        ok=ok,
        output_text=output_text,
        wire_bytes=wire_bytes,
        error_code=error_code,
    )


def trajectory_signatures(trajectory: Any) -> list[str]:
    return [step.signature for step in trajectory.steps]


def trajectory_error_count(trajectory: Any) -> int:
    return sum(1 for step in trajectory.steps if not step.ok)


def create_omw_bridge(endpoint: str | None = None, token: str | None = None) -> BridgeHandle:
    resolved_endpoint = (endpoint or os.getenv("OMW_URL", "http://127.0.0.1:17373")).rstrip("/")
    resolved_token = token or os.getenv("OMW_TOKEN", "")

    def headers() -> dict[str, str]:
        result = {"Content-Type": "application/json"}
        if resolved_token:
            result["Authorization"] = f"Bearer {resolved_token}"
        return result

    def healthcheck() -> tuple[bool, str]:
        try:
            res = httpx.get(f"{resolved_endpoint}/status", headers=headers(), timeout=3.0)
            res.raise_for_status()
            data = res.json()
            connected = any(b.get("connected") for b in data.get("browsers", []))
            return (
                connected,
                "connected" if connected else "daemon up, no paired extension connected",
            )
        except (httpx.HTTPError, OSError, ValueError) as exc:
            return (False, f"oh-my-webbridge status check failed at {resolved_endpoint}: {exc}")

    def call_action(session: str, action: str, args: dict[str, Any]) -> Any:
        started = time.perf_counter()
        sig = f"{action}:{json.dumps(args, sort_keys=True)}"
        try:
            res = httpx.post(
                f"{resolved_endpoint}/command",
                headers=headers(),
                json={"session": session, "action": action, "args": args, "timeoutMs": 15000},
                timeout=20.0,
            )
            wire = res.content
            packet = res.json()
            elapsed = (time.perf_counter() - started) * 1000.0
            if packet.get("error"):
                err = packet["error"]
                return make_step(
                    action=action,
                    signature=sig,
                    duration_ms=elapsed,
                    ok=False,
                    output_text=str(err.get("message", err)),
                    wire_bytes=len(wire),
                    error_code=str(err.get("code", "omw_error")),
                )
            result = packet.get("result")
            text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
            return make_step(
                action=action,
                signature=sig,
                duration_ms=elapsed,
                ok=True,
                output_text=text,
                wire_bytes=len(wire),
            )
        except (httpx.HTTPError, OSError, ValueError) as exc:
            return make_step(
                action=action,
                signature=sig,
                duration_ms=(time.perf_counter() - started) * 1000.0,
                ok=False,
                output_text=f"oh-my-webbridge {action} failed on session {session}: {exc}",
                wire_bytes=0,
                error_code="transport_error",
            )

    return {
        "name": "oh-my-webbridge",
        "category": "extension-bridge",
        "healthcheck": healthcheck,
        "call_action": call_action,
        "run_end_to_end_task": None,
    }


def create_kimi_bridge(daemon_url: str | None = None) -> BridgeHandle:
    resolved_url = (daemon_url or os.getenv("KIMI_WEBBRIDGE_URL", "http://127.0.0.1:10086")).rstrip(
        "/"
    )

    def healthcheck() -> tuple[bool, str]:
        try:
            res = httpx.get(f"{resolved_url}/status", timeout=3.0)
            res.raise_for_status()
            data = res.json()
            if data.get("running") and data.get("extension_connected"):
                return (
                    True,
                    f"connected (daemon {data.get('version')}, ext {data.get('extension_version')})",
                )
            return (False, "kimi-webbridge daemon reachable, extension not connected")
        except (httpx.HTTPError, OSError, ValueError) as exc:
            return (False, f"kimi-webbridge status check failed at {resolved_url}: {exc}")

    def call_action(session: str, action: str, args: dict[str, Any]) -> Any:
        started = time.perf_counter()
        sig = f"{action}:{json.dumps(args, sort_keys=True)}"
        try:
            res = httpx.post(
                f"{resolved_url}/command",
                headers={"Content-Type": "application/json"},
                json={"session": session, "action": action, "args": args},
                timeout=20.0,
            )
            wire = res.content
            envelope = res.json()
            elapsed = (time.perf_counter() - started) * 1000.0
            if not envelope.get("ok"):
                err = envelope.get("error") or {}
                return make_step(
                    action=action,
                    signature=sig,
                    duration_ms=elapsed,
                    ok=False,
                    output_text=str(err.get("message", envelope)),
                    wire_bytes=len(wire),
                    error_code=str(err.get("code", "kimi_error")),
                )
            data = envelope.get("data")
            text = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
            return make_step(
                action=action,
                signature=sig,
                duration_ms=elapsed,
                ok=True,
                output_text=text,
                wire_bytes=len(wire),
            )
        except (httpx.HTTPError, OSError, ValueError) as exc:
            return make_step(
                action=action,
                signature=sig,
                duration_ms=(time.perf_counter() - started) * 1000.0,
                ok=False,
                output_text=f"kimi-webbridge {action} failed on session {session}: {exc}",
                wire_bytes=0,
                error_code="transport_error",
            )

    return {
        "name": "kimi-webbridge",
        "category": "extension-bridge",
        "healthcheck": healthcheck,
        "call_action": call_action,
        "run_end_to_end_task": None,
    }


def create_opencode_browse_bridge(binary: str | None = None) -> BridgeHandle:
    resolved_bin = binary or os.getenv("OPENCODE_BROWSE_BIN", "browse")
    tabs: dict[str, str | int] = {}

    def healthcheck() -> tuple[bool, str]:
        try:
            proc = subprocess.run(
                [resolved_bin, "status", "--json"],
                capture_output=True,
                text=True,
                timeout=5.0,
                check=False,
            )
            if proc.returncode != 0:
                return (False, proc.stderr.strip() or "browse status exited non-zero")
            data = json.loads(proc.stdout)
            connected = bool((data.get("extension") or {}).get("connected"))
            return (connected, "connected" if connected else "relay up, browse extension unpaired")
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return (False, f"opencode-browse status check failed via {resolved_bin}: {exc}")

    def call_action(session: str, action: str, args: dict[str, Any]) -> Any:
        started = time.perf_counter()
        mapped_tool = {"evaluate": "eval", "read_page": "snapshot"}.get(action, action)
        call_args = dict(args)
        if mapped_tool == "eval" and "code" in call_args and "expression" not in call_args:
            call_args["expression"] = call_args.pop("code")
            call_args.setdefault("world", "main")
        if session in tabs and "tab" not in call_args:
            call_args["tab"] = tabs[session]
        cmd = [resolved_bin, mapped_tool, "--json", json.dumps(call_args)]
        sig = f"{mapped_tool}:{json.dumps(call_args, sort_keys=True)}"
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25.0, check=False)
            elapsed = (time.perf_counter() - started) * 1000.0
            out = proc.stdout.strip()
            wire_bytes = len((proc.stdout + proc.stderr).encode("utf-8"))
            if proc.returncode != 0:
                return make_step(
                    action=action,
                    signature=sig,
                    duration_ms=elapsed,
                    ok=False,
                    output_text=proc.stderr.strip() or out,
                    wire_bytes=wire_bytes,
                    error_code="browse_cli_error",
                )
            if action == "navigate" and out:
                try:
                    parsed = json.loads(out)
                    if isinstance(parsed, dict) and "tab" in parsed:
                        tabs[session] = parsed["tab"]
                except ValueError:
                    first_token = out.splitlines()[0].strip()
                    if first_token and " " not in first_token:
                        tabs[session] = first_token
            return make_step(
                action=action,
                signature=sig,
                duration_ms=elapsed,
                ok=True,
                output_text=out,
                wire_bytes=wire_bytes,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return make_step(
                action=action,
                signature=sig,
                duration_ms=(time.perf_counter() - started) * 1000.0,
                ok=False,
                output_text=f"opencode-browse {mapped_tool} failed on session {session}: {exc}",
                wire_bytes=0,
                error_code="transport_error",
            )

    return {
        "name": "opencode-browse",
        "category": "extension-bridge",
        "healthcheck": healthcheck,
        "call_action": call_action,
        "run_end_to_end_task": None,
    }


def parse_claude_stream_json(session: str, raw_jsonl: str, fallback_ms: float = 0.0) -> Any:
    steps: list[Any] = []
    final_answer = ""
    input_tokens = 0
    cached_tokens = 0
    output_tokens = 0
    cost_usd = 0.0
    stealth_blocked = False
    pending_calls: dict[str, tuple[str, str]] = {}

    for line in raw_jsonl.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        event = json.loads(stripped)
        etype = event.get("type")
        if etype == "assistant":
            msg = event.get("message") or {}
            usage = msg.get("usage") or {}
            input_tokens += int(usage.get("input_tokens", 0)) + int(
                usage.get("cache_read_input_tokens", 0)
            )
            cached_tokens += int(usage.get("cache_read_input_tokens", 0))
            output_tokens += int(usage.get("output_tokens", 0))
            for block in msg.get("content") or []:
                if block.get("type") == "tool_use":
                    name = str(block.get("name", "tool"))
                    inp = block.get("input") or {}
                    pending_calls[str(block.get("id", ""))] = (
                        name,
                        f"{name}:{json.dumps(inp, sort_keys=True)}",
                    )
                elif block.get("type") == "text":
                    final_answer = str(block.get("text", final_answer))
        elif etype == "user":
            msg = event.get("message") or {}
            for block in msg.get("content") or []:
                if block.get("type") == "tool_result":
                    call_id = str(block.get("tool_use_id", ""))
                    name, sig = pending_calls.pop(call_id, ("mcp_tool", "mcp_tool:{}"))
                    content_str = json.dumps(block.get("content", ""), ensure_ascii=False)
                    is_err = bool(block.get("is_error"))
                    if "captcha" in content_str.lower() or "cloudflare" in content_str.lower():
                        stealth_blocked = True
                    steps.append(
                        make_step(
                            action=name,
                            signature=sig,
                            duration_ms=0.0,
                            ok=not is_err,
                            output_text=content_str,
                            wire_bytes=len(content_str.encode("utf-8")),
                            error_code="claude_tool_error" if is_err else None,
                        )
                    )
        elif etype == "result":
            cost_usd = float(event.get("total_cost_usd", cost_usd) or 0.0)
            if event.get("result"):
                final_answer = str(event["result"])
            total_ms = float(event.get("duration_ms", fallback_ms) or fallback_ms)
            if steps and total_ms > 0:
                per_step = total_ms / len(steps)
                steps = [s.model_copy(update={"duration_ms": per_step}) for s in steps]

    return BridgeTrajectoryModel(
        bridge="claude-in-chrome",
        session=session,
        steps=steps,
        final_answer=final_answer,
        input_tokens=input_tokens,
        cached_input_tokens=cached_tokens,
        output_tokens=output_tokens,
        cost_usd=cost_usd,
        stealth_blocked=stealth_blocked,
    )


def create_claude_in_chrome_bridge(
    claude_bin: str | None = None,
    model: str = "claude-sonnet-4-6",
) -> BridgeHandle:
    resolved_bin = claude_bin or os.getenv("CLAUDE_BIN", "claude")

    def healthcheck() -> tuple[bool, str]:
        try:
            proc = subprocess.run(
                [resolved_bin, "--version"],
                capture_output=True,
                text=True,
                timeout=5.0,
                check=False,
            )
            if proc.returncode == 0:
                return (
                    True,
                    f"Claude Code CLI {proc.stdout.strip()} (requires signed-in Chrome extension)",
                )
            return (False, proc.stderr.strip() or "claude CLI exited non-zero")
        except (OSError, subprocess.SubprocessError) as exc:
            return (False, f"claude CLI check failed via {resolved_bin}: {exc}")

    def call_action(session: str, action: str, args: dict[str, Any]) -> Any:
        raise NotImplementedError(
            f"claude-in-chrome ({session}:{action}) is coupled to the Claude Code agent loop; call run_end_to_end_task"
        )

    def run_end_to_end_task(
        session: str,
        prompt: str,
        max_turns: int = 40,
        max_budget_usd: float = 5.0,
    ) -> Any:
        cmd = [
            resolved_bin,
            "-p",
            prompt,
            "--chrome",
            "--model",
            model,
            "--output-format",
            "stream-json",
            "--verbose",
            "--max-turns",
            str(max_turns),
            "--max-budget-usd",
            str(max_budget_usd),
            "--no-session-persistence",
        ]
        started = time.perf_counter()
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=900.0, check=False)
        return parse_claude_stream_json(
            session, proc.stdout, (time.perf_counter() - started) * 1000.0
        )

    return {
        "name": "claude-in-chrome",
        "category": "agent-coupled-extension",
        "healthcheck": healthcheck,
        "call_action": call_action,
        "run_end_to_end_task": run_end_to_end_task,
    }


def create_axiom_bridge(api_key: str | None = None, target: str | None = None) -> BridgeHandle:
    resolved_key = api_key or os.getenv("AXIOM_API_KEY", "")
    resolved_target = target or os.getenv("AXIOM_TARGET", "cloud")
    base_url = (
        "http://localhost:3333/axiom"
        if resolved_target == "desktop"
        else "https://lar.axiom.ai/api/v5"
    )
    cdp_links: dict[str, str] = {}

    def headers() -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "X-API-KEY": resolved_key,
            "Authorization": f"Bearer {resolved_key}",
        }

    def healthcheck() -> tuple[bool, str]:
        if not resolved_key:
            return (False, "AXIOM_API_KEY environment variable is not set")
        return (True, f"AXIOM_API_KEY configured for target={resolved_target}")

    def call_action(session: str, action: str, args: dict[str, Any]) -> Any:
        if not resolved_key:
            return make_step(
                action=action,
                signature=f"{action}:{{}}",
                duration_ms=0.0,
                ok=False,
                output_text="AXIOM_API_KEY is required",
                wire_bytes=0,
                error_code="AUTH",
            )
        started = time.perf_counter()
        sig = f"{action}:{json.dumps(args, sort_keys=True)}"
        try:
            if session not in cdp_links and action != "close_session":
                open_body: dict[str, Any] = {"idleTimeoutMs": 60000}
                if resolved_target == "desktop":
                    open_body["user"] = {"token": resolved_key}
                open_res = httpx.post(
                    f"{base_url}/browser/open",
                    headers=headers(),
                    json=open_body,
                    timeout=30.0,
                )
                open_res.raise_for_status()
                cdp_links[session] = str(open_res.json().get("endpoint", ""))

            cdp_link = cdp_links.get(session, "")
            if action == "close_session":
                res = httpx.post(
                    f"{base_url}/browser/close",
                    headers=headers(),
                    json={"cdpLink": cdp_link},
                    timeout=20.0,
                )
                cdp_links.pop(session, None)
                return make_step(
                    action=action,
                    signature=sig,
                    duration_ms=(time.perf_counter() - started) * 1000.0,
                    ok=res.is_success,
                    output_text=res.text,
                    wire_bytes=len(res.content),
                )

            step_map: dict[str, tuple[str, str, list[Any]]] = {
                "navigate": ("driver", "gotoV4070", [args.get("url", ""), None, False, False]),
                "click": ("driver", "clickV3130", [args.get("selector", ""), "left", False]),
                "fill": (
                    "driver",
                    "enterTextV4500",
                    [args.get("selector", ""), args.get("value", ""), 0, False, None, False],
                ),
                "read_page": (
                    "browser",
                    "AxiomApiSmartScrapeV4400",
                    [args.get("url", ""), args.get("selector", "body"), None, 10, {}],
                ),
            }
            if action not in step_map:
                return make_step(
                    action=action,
                    signature=sig,
                    duration_ms=(time.perf_counter() - started) * 1000.0,
                    ok=False,
                    output_text=f"Unsupported Axiom Step API action: {action}",
                    wire_bytes=0,
                    error_code="UNSUPPORTED_STEP",
                )
            mode, method, params = step_map[action]
            payload: dict[str, Any] = {
                "mode": mode,
                "method": method,
                "params": params,
                "cdpLink": cdp_link,
            }
            if resolved_target == "desktop":
                payload["user"] = {"token": resolved_key}
            res = httpx.post(
                f"{base_url}/step",
                headers=headers(),
                json=payload,
                timeout=120.0,
            )
            elapsed = (time.perf_counter() - started) * 1000.0
            return make_step(
                action=action,
                signature=sig,
                duration_ms=elapsed,
                ok=res.is_success,
                output_text=res.text,
                wire_bytes=len(res.content),
                error_code=None if res.is_success else f"HTTP_{res.status_code}",
            )
        except (httpx.HTTPError, OSError, ValueError) as exc:
            return make_step(
                action=action,
                signature=sig,
                duration_ms=(time.perf_counter() - started) * 1000.0,
                ok=False,
                output_text=f"axiom-ai {action} failed on session {session} ({base_url}): {exc}",
                wire_bytes=0,
                error_code="transport_error",
            )

    return {
        "name": "axiom-ai",
        "category": "cloud-or-desktop-pod",
        "healthcheck": healthcheck,
        "call_action": call_action,
        "run_end_to_end_task": None,
    }


BRIDGES: dict[str, tuple[str, Callable[[], BridgeHandle]]] = {
    "oh-my-webbridge": ("extension-bridge", create_omw_bridge),
    "kimi-webbridge": ("extension-bridge", create_kimi_bridge),
    "opencode-browse": ("extension-bridge", create_opencode_browse_bridge),
    "claude-in-chrome": ("agent-coupled-extension", create_claude_in_chrome_bridge),
    "axiom-ai": ("cloud-or-desktop-pod", create_axiom_bridge),
}


def get_bridge(name: str) -> BridgeHandle:
    if name not in BRIDGES:
        raise ValueError(f"Unknown bridge {name!r}, available: {sorted(BRIDGES)}")
    _, factory = BRIDGES[name]
    return factory()
