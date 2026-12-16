"""Local Apple Silicon MLX inference backends and deterministic CPU reference runtime.

Zero external runtime dependencies are required on Linux/CI. When running on
Apple Silicon macOS with ``mlx`` and ``mlx_vlm`` installed, ``LocalMlxRuntime``
automatically selects ``backend="mlx-apple-silicon"`` and enables direct
single-token logprob scoring (Qwen3-VL-2B-Instruct-8bit), 1-token point/box
grounding (Moondream 3), and local System 2 CUA generation (Mage-VL-Cowork-4B
on 16 GB Macs or Holo3-35B-A3B on 32 GB+ Macs).
"""

from __future__ import annotations

import base64
import gc
import importlib.util
import io
import json
import math
import os
import platform
import re
import subprocess
import threading
import time
import uuid
from typing import Any
from urllib.parse import urljoin, urlparse

SCORER_MODEL_ID = "qwen3-vl-2b-8bit-scorer"
SCORER_MODEL_REPO = "mlx-community/Qwen3-VL-2B-Instruct-8bit"
GROUNDER_MODEL_ID = "moondream-3-point"
GROUNDER_MODEL_REPO = "moondream-3"

CUA_PROFILE_16GB_ID = "Mage-VL-Cowork-4B"
CUA_PROFILE_16GB_REPO = "microsoft/Mage-VL-Cowork"
CUA_PROFILE_32GB_ID = "Holo3-35B-A3B"
CUA_PROFILE_32GB_REPO = "Hcompany/Holo3-35B-A3B"

LOW_CONFIDENCE_ESCALATION_SCORE = 0.42
MIN_CHOICE_MATCH_THRESHOLD = 0.45

_WAKE_WORD_RE = re.compile(
    r"\b(hey\s+skydive|ok\s+skydive|skydive|hey\s+agent|hey\s+assistant)\b",
    re.IGNORECASE,
)

_DIRECTED_COMMAND_RE = re.compile(
    r"\b(click|double\s+click|tap|press|select|check|uncheck|toggle|open|launch|"
    r"focus|switch\s+to|go\s+to|navigate\s+to|visit|browse|compose|draft|"
    r"write\s+(?:an?\s+)?(?:email|mail|message|reply|note)|"
    r"send\s+(?:an?\s+)?(?:email|mail|message|reply)|"
    r"add\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)|"
    r"create\s+(?:a\s+)?(?:task|todo|item|event|note|file)|"
    r"delete|remove|trash|erase|type|enter|input|fill|scroll|drag|move|"
    r"copy|paste|cut|undo|redo|save|refresh|reload|search\s+for|find|"
    r"run\s+shell|execute|new\s+tab|close\s+tab|minimize|hide|quit|spotlight|"
    r"canvas|mail|tasks|notes|safari|chrome|firefox|finder|terminal|slack|"
    r"messages|calendar|reminders|vscode|cursor|settings|spotify|window|"
    r"screen|tab|button|field|link|checkbox|menu|dialog|email|inbox|url|https?://)\b",
    re.IGNORECASE,
)

_AMBIENT_CONVERSATION_RE = re.compile(
    r"^\s*(?:hey|hi|yo|excuse\s+me|dude|bro|guys|everyone)\s+"
    r"(?!skydive\b|agent\b|assistant\b|computer\b)[a-z]+|"
    r"\b(did\s+you\s+see|the\s+game|last\s+night|"
    r"pass\s+(?:the|me\s+the)\s+\w+|"
    r"what(?:'s|\s+is)\s+for\s+(?:lunch|dinner|breakfast)|"
    r"want\s+(?:some\s+)?(?:coffee|lunch|dinner|food|water|tea)|"
    r"how\s+was\s+(?:your|the)\s+(?:weekend|trip|flight|movie|game|commute|day)|"
    r"nice\s+weather|are\s+you\s+hungry|"
    r"let(?:'s|\s+us)\s+(?:grab|get)\s+(?:lunch|coffee|dinner|drinks)|"
    r"can\s+you\s+pass|hand\s+me\s+the|be\s+right\s+back|"
    r"see\s+you\s+(?:later|tomorrow)|good\s+morning\s+(?!skydive)|haha|lol)\b",
    re.IGNORECASE,
)

_USER_INTERRUPTED_RE = re.compile(
    r"\b(stop(?:\s+that|\s+it)?|cancel(?:\s+that)?|abort|never\s*mind|pause|"
    r"hands\s*off|hold\s+on|wait(?:\s+a\s+sec(?:ond)?)?|actually|instead|"
    r"change\s+it\s+to|scratch\s+that|forget\s+(?:that|it))\b",
    re.IGNORECASE,
)

_RISK_KEYWORDS_RE = re.compile(
    r"\b(send|post|publish|delete|remove|erase|trash|pay|checkout|purchase|"
    r"buy\s+now|transfer|wire|password|keychain|vault|1password|rm\s+-rf|sudo|"
    r"irreversible|destructive|financial)\b",
    re.IGNORECASE,
)

_LOW_CONFIDENCE_SIGNAL_RE = re.compile(
    r"\b(ambiguous|complex|unmatched|unclear|uncertain|multi-?hop|"
    r"cross-?app\s+reasoning|reconcile\s+across|escalate)\b",
    re.IGNORECASE,
)

_INTERACTIVE_ROLE_RE = re.compile(
    r"(button|link|checkbox|radio|menu|tab|textfield|textarea|textbox|input|"
    r"combobox|search|switch|toggle|listitem|cell|row)",
    re.IGNORECASE,
)

_MULTI_STEP_RE = re.compile(
    r"(?:^|[\s\"'])/canvas\b|\b(multi-?step|canvas\s+shapes?|"
    r"compose\s+(?:an?\s+)?(?:email|mail|message|reply)|"
    r"draft\s+(?:an?\s+)?(?:email|mail|message|reply|note|post)|"
    r"subject|body|add\s+(?:a\s+)?(?:task|todo)|create\s+(?:a\s+)?(?:task|todo)|"
    r"type\s+.+\s+(?:into|in)|enter\s+.+\s+(?:into|in)|and\s+then|then\s+)\b",
    re.IGNORECASE,
)

_CANVAS_TARGETS: list[dict[str, Any]] = [
    {"label": "Red Circle", "aliases": ["red circle", "circle", "red"], "x": 240, "y": 360, "w": 96, "h": 96},
    {"label": "Blue Square", "aliases": ["blue square", "square", "blue"], "x": 490, "y": 360, "w": 96, "h": 96},
    {"label": "Green Triangle", "aliases": ["green triangle", "triangle", "green"], "x": 740, "y": 360, "w": 96, "h": 96},
    {"label": "Canvas Center", "aliases": ["canvas center", "center", "canvas"], "x": 490, "y": 240, "w": 120, "h": 120},
]

_KNOWN_NAV_ROUTES: list[dict[str, Any]] = [
    {
        "slug": "tasks",
        "route": "/tasks",
        "hints": ["tasks", "task", "task board"],
        "pattern": re.compile(r"^(?:tasks?|task\s+board|tasks\s+board|to-?dos?)$", re.IGNORECASE),
    },
    {
        "slug": "mail",
        "route": "/mail",
        "hints": ["mail", "mail client", "inbox"],
        "pattern": re.compile(r"^(?:mail|mail\s+client|e-?mail|inbox)$", re.IGNORECASE),
    },
    {
        "slug": "canvas",
        "route": "/canvas",
        "hints": ["canvas", "canvas studio"],
        "pattern": re.compile(r"^(?:canvas|canvas\s+studio)$", re.IGNORECASE),
    },
    {
        "slug": "vault",
        "route": "/vault",
        "hints": ["vault", "1password"],
        "pattern": re.compile(r"^(?:vault|secret\s+vault|1password)$", re.IGNORECASE),
    },
]

_AX_LINE_BRACKET_RE = re.compile(
    r"\[(?P<id>[^\]]+)\]\s+role=(?P<role>\S+)\s+title=(?P<title>\"(?:\\.|[^\"])*\")"
    r"(?:\s+value=(?P<value>\"(?:\\.|[^\"])*\"))?"
    r".*?bounds=\((?P<x>-?\d+(?:\.\d+)?),(?P<y>-?\d+(?:\.\d+)?),"
    r"(?P<w>-?\d+(?:\.\d+)?)x(?P<h>-?\d+(?:\.\d+)?)\)"
)

_AX_LINE_PLANNER_RE = re.compile(
    r"id=(?P<id>\S+)\s+role=(?P<role>\S+)\s+title=(?P<title>\"(?:\\.|[^\"])*\")"
    r"(?:\s+value=(?P<value>\"(?:\\.|[^\"])*\"))?"
    r".*?bounds=\((?P<x>-?\d+(?:\.\d+)?),(?P<y>-?\d+(?:\.\d+)?),"
    r"(?P<w>-?\d+(?:\.\d+)?)x(?P<h>-?\d+(?:\.\d+)?)\)"
)

_DISPLAY_RE = re.compile(r"Display:\s*(\d+)x(\d+)", re.IGNORECASE)


class ModelsUnloadedError(RuntimeError):
    """Raised when inference is requested while local models are unloaded."""


def _clamp01(value: float) -> float:
    if not math.isfinite(value):
        return 0.0
    return max(0.0, min(1.0, float(value)))


def _normalize_text(value: str) -> str:
    cleaned = re.sub(r"[^a-z0-9\s]+", " ", value.lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def _levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    curr = [0] * (len(b) + 1)
    for i, ca in enumerate(a, start=1):
        curr[0] = i
        for j, cb in enumerate(b, start=1):
            cost = 0 if ca == cb else 1
            curr[j] = min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
        prev, curr = curr, prev
    return prev[-1]


def score_label_match(query: str, candidate: str) -> float:
    """Fuzzy label similarity aligned with daemon tier0.scoreAxLabelMatch."""
    q = _normalize_text(query)
    c = _normalize_text(candidate)
    if not q or not c:
        return 0.0
    if q == c:
        return 1.0
    if c.startswith(q) or q.startswith(c):
        ratio = min(len(q), len(c)) / max(len(q), len(c))
        return 0.85 + 0.12 * ratio
    if q in c or c in q:
        ratio = min(len(q), len(c)) / max(len(q), len(c))
        return 0.76 + 0.16 * ratio

    q_tokens = set(q.split(" "))
    c_tokens = set(c.split(" "))
    union = len(q_tokens | c_tokens)
    jaccard = (len(q_tokens & c_tokens) / union) if union else 0.0

    max_len = max(len(q), len(c))
    edit_sim = (1.0 - _levenshtein(q, c) / max_len) if max_len else 0.0
    return max(jaccard * 0.9, edit_sim * 0.88)


def _detect_total_ram_bytes(system_name: str | None = None) -> int:
    sys_name = system_name or platform.system()
    if sys_name == "Darwin":
        try:
            raw = subprocess.check_output(
                ["sysctl", "-n", "hw.memsize"],
                stderr=subprocess.DEVNULL,
                timeout=2,
            )
            return int(raw.decode("utf-8").strip())
        except Exception:
            pass
    try:
        page_size = os.sysconf("SC_PAGE_SIZE")
        phys_pages = os.sysconf("SC_PHYS_PAGES")
        if page_size > 0 and phys_pages > 0:
            return int(page_size) * int(phys_pages)
    except (AttributeError, ValueError, OSError):
        pass
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return kb * 1024
    except OSError:
        pass
    return 16 * (1024**3)


def detect_hardware_profile(
    *,
    system_name: str | None = None,
    machine_name: str | None = None,
    total_ram_gb_override: float | None = None,
    profile_override: str | None = None,
) -> dict[str, Any]:
    """Detect platform, total RAM, and select default local MLX model profile.

    Selects ``"32gb+"`` (``Holo3-35B-A3B``) when total RAM >= 28 GB,
    otherwise ``"16gb"`` (``Mage-VL-Cowork-4B``).
    """
    sys_name = system_name or platform.system()
    mach = (machine_name or platform.machine()).lower()
    is_apple_silicon = sys_name == "Darwin" and mach in {"arm64", "aarch64"}

    if total_ram_gb_override is not None:
        total_ram_gb = float(total_ram_gb_override)
    else:
        env_ram = os.environ.get("OPENSKYDIVE_TOTAL_RAM_GB")
        if env_ram:
            try:
                total_ram_gb = float(env_ram)
            except ValueError:
                total_ram_gb = _detect_total_ram_bytes(sys_name) / float(1024**3)
        else:
            total_ram_gb = _detect_total_ram_bytes(sys_name) / float(1024**3)

    total_ram_gb = round(max(1.0, total_ram_gb), 2)

    forced_profile = (profile_override or os.environ.get("OPENSKYDIVE_HARDWARE_PROFILE") or "").strip().lower()
    if forced_profile in {"32gb+", "32gb"}:
        profile = "32gb+"
    elif forced_profile == "16gb":
        profile = "16gb"
    else:
        profile = "32gb+" if total_ram_gb >= 28.0 else "16gb"

    if profile == "32gb+":
        cua_model_id = CUA_PROFILE_32GB_ID
        cua_model_repo = CUA_PROFILE_32GB_REPO
    else:
        cua_model_id = CUA_PROFILE_16GB_ID
        cua_model_repo = CUA_PROFILE_16GB_REPO

    return {
        "profile": profile,
        "platform": sys_name,
        "machine": mach,
        "is_apple_silicon": is_apple_silicon,
        "total_ram_gb": total_ram_gb,
        "scorer_model_id": SCORER_MODEL_ID,
        "scorer_model_repo": SCORER_MODEL_REPO,
        "grounder_model_id": GROUNDER_MODEL_ID,
        "grounder_model_repo": GROUNDER_MODEL_REPO,
        "cua_model_id": cua_model_id,
        "cua_model_repo": cua_model_repo,
    }


def _can_use_mlx_apple_silicon(is_apple_silicon: bool) -> bool:
    if not is_apple_silicon:
        return False
    if os.environ.get("OPENSKYDIVE_FORCE_CPU_REFERENCE", "").lower() in {"1", "true", "yes"}:
        return False
    return (
        importlib.util.find_spec("mlx") is not None
        and importlib.util.find_spec("mlx_vlm") is not None
    )


def _unquote_json_string(raw: str | None) -> str:
    if not raw:
        return ""
    try:
        parsed = json.loads(raw)
        return str(parsed)
    except Exception:
        return raw.strip('"')


def _parse_ax_nodes_from_text(text: str) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for line in text.splitlines():
        match = _AX_LINE_PLANNER_RE.search(line) or _AX_LINE_BRACKET_RE.search(line)
        if not match:
            continue
        node_id = match.group("id")
        if node_id in seen_ids:
            continue
        seen_ids.add(node_id)
        node: dict[str, Any] = {
            "id": node_id,
            "role": match.group("role"),
            "title": _unquote_json_string(match.group("title")),
            "enabled": True,
            "bounds": {
                "x": float(match.group("x")),
                "y": float(match.group("y")),
                "width": float(match.group("w")),
                "height": float(match.group("h")),
            },
        }
        val = match.group("value")
        if val is not None:
            node["value"] = _unquote_json_string(val)
        nodes.append(node)
    return nodes


def _normalize_ax_node(raw: dict[str, Any]) -> dict[str, Any] | None:
    node_id = raw.get("id")
    bounds = raw.get("bounds")
    if not isinstance(node_id, str) or not isinstance(bounds, dict):
        return None
    try:
        x = float(bounds.get("x", 0))
        y = float(bounds.get("y", 0))
        w = float(bounds.get("width", 0))
        h = float(bounds.get("height", 0))
    except (TypeError, ValueError):
        return None
    return {
        "id": node_id,
        "role": str(raw.get("role", "")),
        "title": str(raw.get("title", "")),
        "value": str(raw["value"]) if raw.get("value") is not None else None,
        "description": str(raw.get("description", "")),
        "enabled": bool(raw.get("enabled", True)),
        "bounds": {"x": x, "y": y, "width": w, "height": h},
    }


def _extract_field_line(text: str, prefix: str) -> str:
    pattern = re.compile(rf"^\s*{re.escape(prefix)}\s*(.+?)\s*$", re.IGNORECASE | re.MULTILINE)
    m = pattern.search(text)
    return m.group(1).strip() if m else ""


def _parse_previous_steps_from_text(text: str) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    in_section = False
    for line in text.splitlines():
        if re.match(r"^\s*Previous Steps:\s*$", line, re.IGNORECASE):
            in_section = True
            continue
        if in_section:
            m = re.match(r"^\s*#\d+\s+\[(?P<status>[^\]]+)\]\s+(?P<json>\{.*\})\s*$", line)
            if m:
                try:
                    steps.append({"status": m.group("status"), "action": json.loads(m.group("json"))})
                except json.JSONDecodeError:
                    pass
            elif line.strip() and not line.startswith(" "):
                in_section = False
    return steps


def _extract_state_context(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalize state/input/context/assets from TypeSafe or daemon payloads."""
    text_chunks: list[str] = []
    ax_nodes: list[dict[str, Any]] = []
    instruction = ""
    transcript = ""
    active_url = ""
    settled: bool | None = None
    display_w = 1280.0
    display_h = 800.0
    images_b64: list[str] = []
    previous_steps: list[dict[str, Any]] = []

    def ingest_snapshot(snap: dict[str, Any]) -> None:
        nonlocal active_url, settled, display_w, display_h
        if isinstance(snap.get("activeUrl"), str) and snap["activeUrl"]:
            active_url = snap["activeUrl"]
        if isinstance(snap.get("settled"), bool):
            settled = snap["settled"]
        disp = snap.get("display")
        if isinstance(disp, dict):
            try:
                dw = float(disp.get("widthPoints", 0))
                dh = float(disp.get("heightPoints", 0))
                if dw > 0 and dh > 0:
                    display_w, display_h = dw, dh
            except (TypeError, ValueError):
                pass
        raw_nodes = snap.get("axNodes") or snap.get("ax_nodes") or []
        if isinstance(raw_nodes, list):
            for item in raw_nodes:
                if isinstance(item, dict):
                    norm = _normalize_ax_node(item)
                    if norm:
                        ax_nodes.append(norm)
        if isinstance(snap.get("imageBase64"), str) and snap["imageBase64"]:
            images_b64.append(snap["imageBase64"])
        app_name = snap.get("activeAppName", "")
        win_title = snap.get("activeWindowTitle", "")
        if app_name or win_title:
            text_chunks.append(f"Active App: {app_name} | Window: {win_title}")

    state = payload.get("state")
    if isinstance(state, str):
        text_chunks.append(state)
    elif isinstance(state, dict):
        if isinstance(state.get("text"), str):
            text_chunks.append(state["text"])
        if isinstance(state.get("summary"), str):
            text_chunks.append(state["summary"])
        if isinstance(state.get("instruction"), str):
            instruction = state["instruction"]
            text_chunks.append(f"Instruction: {instruction}")
        if isinstance(state.get("transcript"), str):
            transcript = state["transcript"]
            text_chunks.append(f"Transcript: {transcript}")
        if isinstance(state.get("activeUrl"), str):
            active_url = state["activeUrl"]
        if isinstance(state.get("active_url"), str):
            active_url = state["active_url"]
        if isinstance(state.get("settled"), bool):
            settled = state["settled"]
        if isinstance(state.get("display"), dict):
            try:
                dw = float(state["display"].get("widthPoints", state["display"].get("width", 0)))
                dh = float(state["display"].get("heightPoints", state["display"].get("height", 0)))
                if dw > 0 and dh > 0:
                    display_w, display_h = dw, dh
            except (TypeError, ValueError):
                pass
        if isinstance(state.get("snapshot"), dict):
            ingest_snapshot(state["snapshot"])
        raw_nodes = state.get("axNodes") or state.get("ax_nodes") or []
        if isinstance(raw_nodes, list):
            for item in raw_nodes:
                if isinstance(item, dict):
                    norm = _normalize_ax_node(item)
                    if norm:
                        ax_nodes.append(norm)
        if isinstance(state.get("previousSteps"), list):
            for s in state["previousSteps"]:
                if isinstance(s, dict):
                    previous_steps.append(s)
        if not text_chunks:
            text_chunks.append(json.dumps(state))
    elif isinstance(state, list):
        for part in state:
            if isinstance(part, str):
                text_chunks.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    text_chunks.append(part["text"])
                if part.get("type") == "image" and isinstance(part.get("data"), str):
                    images_b64.append(part["data"])

    raw_input = payload.get("input")
    if isinstance(raw_input, list):
        for part in raw_input:
            if isinstance(part, dict):
                if part.get("type") == "text" and isinstance(part.get("text"), str):
                    text_chunks.append(part["text"])
                elif part.get("type") == "image" and isinstance(part.get("data"), str):
                    images_b64.append(part["data"])
    elif isinstance(raw_input, str):
        text_chunks.append(raw_input)

    ctx_val = payload.get("context")
    if isinstance(ctx_val, str) and ctx_val:
        text_chunks.append(ctx_val)
    elif isinstance(ctx_val, dict):
        if isinstance(ctx_val.get("instruction"), str) and not instruction:
            instruction = ctx_val["instruction"]
        if isinstance(ctx_val.get("snapshot"), dict):
            ingest_snapshot(ctx_val["snapshot"])

    assets = payload.get("assets")
    if isinstance(assets, dict):
        for value in assets.values():
            if isinstance(value, str) and value:
                images_b64.append(value)
            elif isinstance(value, dict) and isinstance(value.get("data"), str):
                images_b64.append(value["data"])
    elif isinstance(assets, list):
        for item in assets:
            if isinstance(item, str) and item:
                images_b64.append(item)
            elif isinstance(item, dict) and isinstance(item.get("data"), str):
                images_b64.append(item["data"])

    full_text = "\n\n".join(c for c in text_chunks if c).strip()

    if not instruction:
        instruction = _extract_field_line(full_text, "Instruction:")
    if not transcript:
        transcript = _extract_field_line(full_text, "Transcript:")
    if not active_url:
        m_url = re.search(r"(?:^|\|\s*)URL:\s*(\S+)", full_text, re.IGNORECASE | re.MULTILINE)
        if m_url:
            active_url = m_url.group(1).strip()
    if settled is None:
        m_settled = re.search(r"\bSettled:\s*(true|false)\b", full_text, re.IGNORECASE)
        if m_settled:
            settled = m_settled.group(1).lower() == "true"

    m_disp = _DISPLAY_RE.search(full_text)
    if m_disp:
        display_w = max(1.0, float(m_disp.group(1)))
        display_h = max(1.0, float(m_disp.group(2)))

    if not ax_nodes and full_text:
        ax_nodes = _parse_ax_nodes_from_text(full_text)

    if not previous_steps and full_text:
        previous_steps = _parse_previous_steps_from_text(full_text)

    # Ensure display bounds cover all AX nodes so normalized coordinates stay in [0, 1].
    for node in ax_nodes:
        b = node["bounds"]
        display_w = max(display_w, b["x"] + b["width"])
        display_h = max(display_h, b["y"] + b["height"])

    return {
        "full_text": full_text,
        "instruction": instruction,
        "transcript": transcript,
        "active_url": active_url,
        "settled": True if settled is None else settled,
        "ax_nodes": ax_nodes,
        "display_w": display_w,
        "display_h": display_h,
        "images_b64": images_b64,
        "previous_steps": previous_steps,
    }


def _strip_target_phrase(text: str) -> str:
    cleaned = re.sub(
        r"^(?:please\s+)?(?:click|double\s+click|tap|press|select|hit|open|check|uncheck|toggle|locate|find|point\s+to)\s+"
        r"(?:on\s+)?(?:the\s+)?",
        "",
        text.strip(),
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"\s+(?:button|link|checkbox|tab|field|input|item|menu|box)$",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    return cleaned.strip(" \"'")


def _match_best_ax_node(
    query: str,
    nodes: list[dict[str, Any]],
    *,
    min_score: float = MIN_CHOICE_MATCH_THRESHOLD,
) -> tuple[dict[str, Any], float] | None:
    enabled = [n for n in nodes if n.get("enabled", True)]
    if not enabled or not query.strip():
        return None
    target = _strip_target_phrase(query) or query.strip()
    scored: list[tuple[dict[str, Any], float]] = []
    for node in enabled:
        candidates = [
            node.get("title", ""),
            node.get("description", ""),
            node.get("value") or "",
            node.get("id", ""),
        ]
        best = 0.0
        for cand in candidates:
            if not cand:
                continue
            s = max(score_label_match(target, cand), score_label_match(query, cand))
            if s > best:
                best = s
        if best > 0.0 and _INTERACTIVE_ROLE_RE.search(node.get("role", "")):
            best = min(1.0, best + 0.04)
        if best >= min_score:
            scored.append((node, best))
    if not scored:
        return None
    scored.sort(key=lambda item: item[1], reverse=True)
    return scored[0]


def _classify_user_interrupted(text: str) -> float:
    trimmed = text.strip()
    if not trimmed:
        return 0.02
    if (
        _AMBIENT_CONVERSATION_RE.search(trimmed)
        and not _WAKE_WORD_RE.search(trimmed)
        and not _DIRECTED_COMMAND_RE.search(trimmed)
    ):
        return 0.04
    return 0.96 if _USER_INTERRUPTED_RE.search(trimmed) else 0.02


def _classify_addressed_to_agent(
    text: str,
    best_ax_score: float | None,
    interrupted_score: float,
) -> float:
    trimmed = text.strip()
    if len(trimmed) < 2:
        return 0.15
    if _WAKE_WORD_RE.search(trimmed):
        return 0.98
    if _DIRECTED_COMMAND_RE.search(trimmed):
        return 0.95
    if _AMBIENT_CONVERSATION_RE.search(trimmed):
        return 0.08
    if interrupted_score >= 0.9:
        return 0.94
    if best_ax_score is not None and best_ax_score >= 0.72:
        return 0.91
    if re.match(r"^(?:what|who|where|when|why|how)\b", trimmed, re.IGNORECASE):
        return 0.25
    return 0.24


def _softmax_dict(raw_scores: dict[str, float], temperature: float = 0.25) -> dict[str, float]:
    if not raw_scores:
        return {}
    temp = max(0.05, temperature)
    max_s = max(raw_scores.values())
    exps = {k: math.exp((v - max_s) / temp) for k, v in raw_scores.items()}
    total = sum(exps.values()) or 1.0
    return {k: round(v / total, 4) for k, v in exps.items()}


def _has_low_confidence_signal(text: str) -> bool:
    return bool(_LOW_CONFIDENCE_SIGNAL_RE.search(text))


def _decode_pil_image(b64_or_data_url: str) -> Any:
    """Decode base64 or data URL into a PIL Image when Pillow is available."""
    from PIL import Image  # type: ignore[import-not-found]

    raw = b64_or_data_url
    if raw.startswith("data:") and "," in raw:
        raw = raw.split(",", 1)[1]
    data = base64.b64decode(raw)
    return Image.open(io.BytesIO(data)).convert("RGB")


def _center_of(node: dict[str, Any]) -> tuple[int, int]:
    b = node["bounds"]
    return (
        int(round(b["x"] + b["width"] / 2.0)),
        int(round(b["y"] + b["height"] / 2.0)),
    )


def _find_node_by_hints(
    nodes: list[dict[str, Any]],
    hints: list[str],
    role_re: re.Pattern[str] | None = None,
) -> dict[str, Any] | None:
    best_node: dict[str, Any] | None = None
    best_score = 0.55
    for node in nodes:
        if not node.get("enabled", True):
            continue
        if role_re and not role_re.search(node.get("role", "")):
            continue
        fields = [
            node.get("title", ""),
            node.get("description", ""),
            node.get("id", ""),
            " ".join(
                p
                for p in (node.get("title", ""), node.get("description", ""), node.get("id", ""))
                if p
            ),
        ]
        for hint in hints:
            for field in fields:
                if not field:
                    continue
                s = score_label_match(hint, field)
                if s > best_score:
                    best_score = s
                    best_node = node
    return best_node


def _step_already_executed(previous_steps: list[dict[str, Any]], predicate: Any) -> bool:
    for step in previous_steps:
        status = step.get("status")
        action = step.get("action")
        if status in {"executed", "confirmed"} and isinstance(action, dict) and predicate(action):
            return True
    return False


def _resolve_nav_target(raw_target: str) -> tuple[dict[str, Any] | None, list[str]]:
    cleaned = raw_target.strip().rstrip(".!?")
    for entry in _KNOWN_NAV_ROUTES:
        if entry["pattern"].match(cleaned):
            seen: set[str] = set()
            hints: list[str] = []
            for h in [cleaned, *entry["hints"]]:
                key = h.lower()
                if key not in seen:
                    seen.add(key)
                    hints.append(h)
            return entry, hints
    return None, ([cleaned] if cleaned else [])


def _build_known_route_url(active_url: str, slug: str) -> str | None:
    if not active_url:
        return None
    parsed = urlparse(active_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return urljoin(active_url, f"/{slug}")


def _is_on_target_route(active_url: str, route: str) -> bool:
    if not active_url:
        return False
    parsed = urlparse(active_url)
    if parsed.scheme not in {"http", "https"}:
        return False
    path = parsed.path.rstrip("/") or "/"
    return path == route or path.startswith(f"{route}/")


class LocalMlxRuntime:
    """Unified Local MLX / CPU-reference runtime for System 1 + System 2 inference."""

    def __init__(
        self,
        *,
        profile_override: str | None = None,
        total_ram_gb_override: float | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self.hardware = detect_hardware_profile(
            profile_override=profile_override,
            total_ram_gb_override=total_ram_gb_override,
        )
        self.hardware_profile: str = self.hardware["profile"]
        self.total_ram_gb: float = self.hardware["total_ram_gb"]
        self.cua_model_id: str = self.hardware["cua_model_id"]
        self.cua_model_repo: str = self.hardware["cua_model_repo"]
        self.scorer_model_id: str = self.hardware["scorer_model_id"]
        self.scorer_model_repo: str = self.hardware["scorer_model_repo"]
        self.grounder_model_id: str = self.hardware["grounder_model_id"]
        self.grounder_model_repo: str = self.hardware["grounder_model_repo"]

        self.backend: str = (
            "mlx-apple-silicon"
            if _can_use_mlx_apple_silicon(self.hardware["is_apple_silicon"])
            else "cpu-reference"
        )
        self.memory_pressure: str = "normal"
        self.loaded_models: list[str] = self._default_model_ids()

        # Lazy-loaded MLX handles (populated on Apple Silicon when weights are present)
        self._scorer_model: Any = None
        self._scorer_processor: Any = None
        self._grounder_model: Any = None
        self._cua_model: Any = None
        self._cua_processor: Any = None

    def _default_model_ids(self) -> list[str]:
        return [
            self.scorer_model_id,
            self.grounder_model_id,
            self.cua_model_id,
        ]

    def health(self) -> dict[str, Any]:
        with self._lock:
            return {
                "ok": True,
                "service": "openskydive-local-mlx-sidecar",
                "backend": self.backend,
                "hardwareProfile": self.hardware_profile,
                "totalRamGb": self.total_ram_gb,
                "loadedModels": list(self.loaded_models),
                "memoryPressure": self.memory_pressure,
                "models": {
                    "scorer": self.scorer_model_repo,
                    "grounder": self.grounder_model_repo,
                    "cua": self.cua_model_repo,
                },
            }

    def unload(self, *, memory_pressure: str = "critical") -> dict[str, Any]:
        """Unload all local models and reclaim Metal/Python memory."""
        level = memory_pressure if memory_pressure in {"warning", "critical"} else "critical"
        with self._lock:
            unloaded_count = len(self.loaded_models)
            self._scorer_model = None
            self._scorer_processor = None
            self._grounder_model = None
            self._cua_model = None
            self._cua_processor = None
            self.loaded_models = []
            self.memory_pressure = level

            if self.backend == "mlx-apple-silicon":
                try:
                    import mlx.core as mx  # type: ignore[import-not-found]

                    if hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
                        mx.metal.clear_cache()
                    elif hasattr(mx, "clear_cache"):
                        mx.clear_cache()
                except Exception:
                    pass

            gc.collect()
            return {
                "ok": True,
                "loadedModels": [],
                "unloadedCount": unloaded_count,
                "memoryPressure": self.memory_pressure,
            }

    def reload(self) -> dict[str, Any]:
        """Reload local model slots and restore normal memory pressure state."""
        with self._lock:
            self.loaded_models = self._default_model_ids()
            self.memory_pressure = "normal"
            return {
                "ok": True,
                "loadedModels": list(self.loaded_models),
                "memoryPressure": self.memory_pressure,
            }

    def _require_loaded(self) -> None:
        with self._lock:
            if not self.loaded_models:
                raise ModelsUnloadedError("models_unloaded_memory_pressure")

    # ------------------------------------------------------------------
    # Apple Silicon MLX native inference hooks (when mlx + mlx_vlm present)
    # ------------------------------------------------------------------

    def _ensure_mlx_scorer(self) -> tuple[Any, Any]:
        with self._lock:
            if self._scorer_model is None or self._scorer_processor is None:
                import mlx_vlm  # type: ignore[import-not-found]

                self._scorer_model, self._scorer_processor = mlx_vlm.load(self.scorer_model_repo)
            return self._scorer_model, self._scorer_processor

    def _ensure_mlx_grounder(self) -> Any:
        with self._lock:
            if self._grounder_model is None:
                import moondream as md  # type: ignore[import-not-found]

                model_path = os.environ.get("OPENSKYDIVE_MOONDREAM_MODEL_PATH")
                if model_path:
                    self._grounder_model = md.vl(model=model_path)
                else:
                    self._grounder_model = md.vl()
            return self._grounder_model

    def _ensure_mlx_cua(self) -> tuple[Any, Any]:
        with self._lock:
            if self._cua_model is None or self._cua_processor is None:
                import mlx_vlm  # type: ignore[import-not-found]

                self._cua_model, self._cua_processor = mlx_vlm.load(self.cua_model_repo)
            return self._cua_model, self._cua_processor

    def _mlx_single_token_logprobs(
        self,
        prompt: str,
        candidate_tokens: list[str],
        image_b64: str | None = None,
    ) -> dict[str, float] | None:
        """Compute exact single-token probabilities in one forward pass (0 decode steps)."""
        try:
            import mlx.core as mx  # type: ignore[import-not-found]
            from mlx_vlm.utils import prepare_inputs  # type: ignore[import-not-found]

            model, processor = self._ensure_mlx_scorer()
            tokenizer = getattr(processor, "tokenizer", processor)

            token_ids: dict[str, int] = {}
            for cand in candidate_tokens:
                ids = tokenizer.encode(cand, add_special_tokens=False)
                if ids:
                    token_ids[cand] = int(ids[0])
            if not token_ids:
                return None

            images = [_decode_pil_image(image_b64)] if image_b64 else None
            inputs = prepare_inputs(processor, images=images, prompts=prompt)
            input_ids = inputs["input_ids"]
            pixel_values = inputs.get("pixel_values")
            mask = inputs.get("attention_mask")
            extra_kwargs = {
                k: v
                for k, v in inputs.items()
                if k not in ("input_ids", "pixel_values", "attention_mask") and v is not None
            }

            if pixel_values is not None:
                out = model(input_ids, pixel_values=pixel_values, mask=mask, **extra_kwargs)
            else:
                out = model(input_ids, mask=mask, **extra_kwargs)
            logits = out.logits if hasattr(out, "logits") else out
            last_logits = logits[0, -1, :]
            selected = mx.array([last_logits[tid] for tid in token_ids.values()])
            probs = mx.softmax(selected).tolist()
            return {cand: float(prob) for cand, prob in zip(token_ids.keys(), probs)}
        except Exception:
            return None

    def _mlx_moondream_ground_box(
        self,
        target: str,
        image_b64: str | None,
    ) -> dict[str, Any] | None:
        """Invoke Moondream 3 single-token point/box grounding on an image asset."""
        if not image_b64 or importlib.util.find_spec("moondream") is None:
            return None
        try:
            pil_img = _decode_pil_image(image_b64)
            model = self._ensure_mlx_grounder()
            if hasattr(model, "detect"):
                result = model.detect(pil_img, target)
                objects = result.get("objects", []) if isinstance(result, dict) else []
                if objects:
                    obj = objects[0]
                    return {
                        "type": "box",
                        "box": {
                            "left": round(_clamp01(float(obj["x_min"])), 4),
                            "top": round(_clamp01(float(obj["y_min"])), 4),
                            "right": round(_clamp01(float(obj["x_max"])), 4),
                            "bottom": round(_clamp01(float(obj["y_max"])), 4),
                        },
                        "confidence": 0.91,
                    }
            if hasattr(model, "point"):
                result = model.point(pil_img, target)
                points = result.get("points", []) if isinstance(result, dict) else []
                if points:
                    pt = points[0]
                    cx = _clamp01(float(pt["x"]))
                    cy = _clamp01(float(pt["y"]))
                    half_w, half_h = 0.03, 0.025
                    return {
                        "type": "box",
                        "box": {
                            "left": round(_clamp01(cx - half_w), 4),
                            "top": round(_clamp01(cy - half_h), 4),
                            "right": round(_clamp01(cx + half_w), 4),
                            "bottom": round(_clamp01(cy + half_h), 4),
                        },
                        "confidence": 0.89,
                    }
        except Exception:
            return None
        return None

    def _mlx_generate_cua_json(
        self,
        system_prompt: str,
        user_prompt: str,
        image_b64: str | None,
        max_tokens: int,
    ) -> str | None:
        """Invoke local MLX VLM CUA model when Apple Silicon weights are available."""
        try:
            import mlx_vlm  # type: ignore[import-not-found]

            model, processor = self._ensure_mlx_cua()
            raw_prompt = f"{system_prompt}\n\n{user_prompt}\n"
            image = _decode_pil_image(image_b64) if image_b64 else None
            prompt = raw_prompt
            try:
                from mlx_vlm.prompt_utils import apply_chat_template  # type: ignore[import-not-found]

                config = getattr(model, "config", None)
                if config is not None:
                    prompt = apply_chat_template(
                        processor,
                        config,
                        raw_prompt,
                        num_images=1 if image is not None else 0,
                    )
            except Exception:
                prompt = raw_prompt
            generated = mlx_vlm.generate(
                model,
                processor,
                prompt,
                image=image,
                max_tokens=max_tokens,
                temp=0.1,
                verbose=False,
            )
            text = generated.text if hasattr(generated, "text") else str(generated)
            if "{" in text and "}" in text:
                return text
        except Exception:
            return None
        return None

    # ------------------------------------------------------------------
    # System 1: TypeSafe-compatible POST /v1/systemone
    # ------------------------------------------------------------------

    def evaluate_systemone(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Evaluate noul, choice, score, and box questions against desktop state."""
        self._require_loaded()
        start = time.perf_counter()

        ctx = _extract_state_context(payload)
        raw_questions = payload.get("questions")
        question_entries: list[tuple[str, dict[str, Any]]] = []
        if isinstance(raw_questions, dict):
            for key, q in raw_questions.items():
                if isinstance(q, dict):
                    question_entries.append((str(key), q))
        elif isinstance(raw_questions, list):
            for idx, q in enumerate(raw_questions):
                if isinstance(q, dict):
                    key = str(q.get("id") or q.get("key") or f"q{idx}")
                    question_entries.append((key, q))
        elif isinstance(payload.get("question"), dict):
            q = payload["question"]
            key = str(q.get("id") or q.get("key") or "answer")
            question_entries.append((key, q))

        answers: dict[str, dict[str, Any]] = {}
        results: list[dict[str, Any]] = []
        first_image = ctx["images_b64"][0] if ctx["images_b64"] else None

        for key, q in question_entries:
            ans = self._answer_question(q, ctx, first_image)
            answers[key] = ans
            results.append({"id": key, **ans})

        latency_ms = round(max(0.01, (time.perf_counter() - start) * 1000.0), 3)
        return {
            "model": str(payload.get("model") or self.scorer_model_id),
            "backend": self.backend,
            "latency_ms": latency_ms,
            "answers": answers,
            "results": results,
        }

    def _answer_question(
        self,
        question: dict[str, Any],
        ctx: dict[str, Any],
        image_b64: str | None,
    ) -> dict[str, Any]:
        q_type = str(question.get("type", "noul")).lower()
        q_text = str(
            question.get("instructions")
            or question.get("prompt")
            or question.get("question")
            or question.get("text")
            or ""
        )

        # Low-confidence escalation signal check across instruction, state, and question
        combined_signal_text = " ".join(
            part for part in (ctx["instruction"], ctx["transcript"], ctx["full_text"], q_text) if part
        )
        low_conf_triggered = _has_low_confidence_signal(combined_signal_text)

        if q_type == "noul":
            return self._score_noul(q_text, ctx, image_b64, low_conf_triggered)
        if q_type == "choice":
            choices = question.get("choices") or question.get("options") or []
            choice_list = [str(c) for c in choices] if isinstance(choices, list) else []
            return self._score_choice(q_text, choice_list, ctx, image_b64, low_conf_triggered)
        if q_type == "score":
            min_val = float(question.get("min", 0.0))
            max_val = float(question.get("max", 10.0))
            return self._score_numeric(q_text, min_val, max_val, ctx, image_b64, low_conf_triggered)
        if q_type == "box":
            return self._score_box(q_text, ctx, image_b64, low_conf_triggered)

        return {"type": "noul", "noul": 0.5, "confidence": LOW_CONFIDENCE_ESCALATION_SCORE}

    def _score_noul(
        self,
        q_text: str,
        ctx: dict[str, Any],
        image_b64: str | None,
        low_conf_triggered: bool,
    ) -> dict[str, Any]:
        if low_conf_triggered:
            return {
                "type": "noul",
                "noul": 0.52,
                "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
            }

        if self.backend == "mlx-apple-silicon":
            prompt = (
                f"Context:\n{ctx['full_text']}\n\n"
                f"Question: {q_text}\nAnswer with a single token, Yes or No:"
            )
            probs = self._mlx_single_token_logprobs(prompt, ["Yes", "No"], image_b64=image_b64)
            if probs and "Yes" in probs:
                p_yes = round(_clamp01(probs["Yes"]), 4)
                conf = round(_clamp01(max(p_yes, 1.0 - p_yes)), 4)
                return {"type": "noul", "noul": p_yes, "confidence": conf}

        q_lower = q_text.lower()
        utterance = ctx["transcript"] or ctx["instruction"] or ctx["full_text"]
        nodes = ctx["ax_nodes"]

        if "settled" in q_lower or "finished rendering" in q_lower or "stable" in q_lower:
            prob = 0.96 if ctx["settled"] else 0.22
            return {"type": "noul", "noul": prob, "confidence": 0.91}

        if "interrupt" in q_lower or "barge" in q_lower or "attempting to stop" in q_lower:
            prob = _classify_user_interrupted(utterance)
            return {"type": "noul", "noul": prob, "confidence": 0.92}

        if "addressed" in q_lower or "directed" in q_lower or "ambient" in q_lower:
            interrupted = _classify_user_interrupted(utterance)
            best = _match_best_ax_node(utterance, nodes, min_score=0.5) if nodes else None
            prob = _classify_addressed_to_agent(utterance, best[1] if best else None, interrupted)
            if "ambient" in q_lower and "directed" not in q_lower and "addressed" not in q_lower:
                prob = round(_clamp01(1.0 - prob), 4)
            conf = round(_clamp01(max(0.82, abs(prob - 0.5) * 2.0)), 4)
            return {"type": "noul", "noul": prob, "confidence": conf}

        if any(
            kw in q_lower
            for kw in (
                "confirmation",
                "irreversible",
                "financial",
                "destructive",
                "risk",
                "dangerous",
                "external communication",
            )
        ):
            risk_text = " ".join(
                part for part in (ctx["instruction"], ctx["transcript"], ctx["active_url"]) if part
            ) or ctx["full_text"]
            risky = bool(_RISK_KEYWORDS_RE.search(risk_text))
            prob = 0.94 if risky else 0.06
            return {"type": "noul", "noul": prob, "confidence": 0.9}

        if any(kw in q_lower for kw in ("succeeded", "already completed", "goal complete", "step complete")):
            done_hint = bool(
                re.search(r"\b(completed|succeeded|sent successfully|task added|done)\b", ctx["full_text"], re.I)
            )
            prob = 0.92 if done_hint else 0.12
            return {"type": "noul", "noul": prob, "confidence": 0.85}

        if any(kw in q_lower for kw in ("exist", "visible", "on screen", "present")):
            target = q_text.split("Target:", 1)[-1].strip() if "Target:" in q_text else q_text
            best = _match_best_ax_node(target, nodes, min_score=MIN_CHOICE_MATCH_THRESHOLD)
            if best:
                prob = round(_clamp01(best[1]), 4)
                return {"type": "noul", "noul": prob, "confidence": round(_clamp01(max(0.8, prob)), 4)}
            for ct in _CANVAS_TARGETS:
                if any(alias in target.lower() for alias in ct["aliases"]):
                    return {"type": "noul", "noul": 0.88, "confidence": 0.85}
            return {"type": "noul", "noul": 0.12, "confidence": 0.84}

        # General noul fallback: check AX/text overlap
        best = _match_best_ax_node(q_text, nodes, min_score=MIN_CHOICE_MATCH_THRESHOLD)
        if best:
            prob = round(_clamp01(best[1]), 4)
            return {"type": "noul", "noul": prob, "confidence": round(_clamp01(max(0.8, prob)), 4)}

        overlap = score_label_match(q_text, ctx["instruction"] or ctx["full_text"])
        if overlap >= MIN_CHOICE_MATCH_THRESHOLD:
            prob = round(_clamp01(0.55 + overlap * 0.4), 4)
            return {"type": "noul", "noul": prob, "confidence": round(_clamp01(0.65 + overlap * 0.3), 4)}

        return {"type": "noul", "noul": 0.35, "confidence": LOW_CONFIDENCE_ESCALATION_SCORE}

    def _score_choice(
        self,
        q_text: str,
        choices: list[str],
        ctx: dict[str, Any],
        image_b64: str | None,
        low_conf_triggered: bool,
    ) -> dict[str, Any]:
        if not choices:
            return {"type": "choice", "choice": "", "probabilities": {}, "confidence": LOW_CONFIDENCE_ESCALATION_SCORE}

        if low_conf_triggered:
            uniform = round(1.0 / len(choices), 4)
            probs = {c: uniform for c in choices}
            chosen = "system2_planner" if "system2_planner" in choices else ("NONE" if "NONE" in choices else choices[0])
            return {
                "type": "choice",
                "choice": chosen,
                "probabilities": probs,
                "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
            }

        if self.backend == "mlx-apple-silicon" and len(choices) <= 26:
            letters = [chr(ord("A") + i) for i in range(len(choices))]
            legend = "\n".join(f"{ltr}) {c}" for ltr, c in zip(letters, choices))
            prompt = (
                f"Context:\n{ctx['full_text']}\n\n"
                f"Question: {q_text}\nChoices:\n{legend}\n"
                "Answer with the single best option letter:"
            )
            letter_probs = self._mlx_single_token_logprobs(prompt, letters, image_b64=image_b64)
            if letter_probs:
                probs = {c: round(_clamp01(letter_probs.get(ltr, 0.0)), 4) for ltr, c in zip(letters, choices)}
                best_choice = max(probs, key=lambda k: probs[k])
                conf = round(_clamp01(probs[best_choice]), 4)
                return {
                    "type": "choice",
                    "choice": best_choice,
                    "probabilities": probs,
                    "confidence": conf,
                }

        nodes = ctx["ax_nodes"]
        nodes_by_id = {n["id"]: n for n in nodes}

        # Case 1: Execution tier classification
        tier_set = {
            "ax_direct_click",
            "keyboard_shortcut",
            "shell_or_applescript",
            "visual_ground_box",
            "system2_planner",
            "spoken_answer_only",
        }
        if len(tier_set.intersection(choices)) >= 3:
            return self._score_tier_choice(choices, ctx)

        # Case 2: AX Node ID selection
        non_none_choices = [c for c in choices if c != "NONE"]
        if non_none_choices and any(c in nodes_by_id for c in non_none_choices):
            query = ctx["instruction"] or q_text
            target = _strip_target_phrase(query) or query
            raw_scores: dict[str, float] = {}
            best_ax_choice = choices[0]
            best_ax_score = 0.0

            for choice in choices:
                if choice == "NONE":
                    raw_scores[choice] = 0.25
                    continue
                node = nodes_by_id.get(choice)
                if not node:
                    raw_scores[choice] = 0.05
                    continue
                cands = [node.get("title", ""), node.get("description", ""), node.get("value") or "", node["id"]]
                s = max((max(score_label_match(target, cd), score_label_match(query, cd)) for cd in cands if cd), default=0.0)
                if s > 0.0 and _INTERACTIVE_ROLE_RE.search(node.get("role", "")):
                    s = min(1.0, s + 0.04)
                raw_scores[choice] = s
                if s > best_ax_score:
                    best_ax_score = s
                    best_ax_choice = choice

            probs = _softmax_dict(raw_scores, temperature=0.22)
            if best_ax_score < MIN_CHOICE_MATCH_THRESHOLD:
                chosen = "NONE" if "NONE" in choices else best_ax_choice
                return {
                    "type": "choice",
                    "choice": chosen,
                    "probabilities": probs,
                    "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
                }

            conf = round(_clamp01(max(0.8, min(0.97, 0.45 + best_ax_score * 0.52))), 4)
            return {
                "type": "choice",
                "choice": best_ax_choice,
                "probabilities": probs,
                "confidence": conf,
            }

        # Case 3: General label / semantic choice matching against state & AX nodes
        state_haystack = " ".join(
            part for part in (ctx["instruction"], ctx["transcript"], ctx["full_text"]) if part
        )
        raw_scores = {}
        best_choice = choices[0]
        best_score = 0.0
        for choice in choices:
            s = score_label_match(choice, state_haystack)
            # Token hit boost against instruction + state text
            c_tokens = [t for t in _normalize_text(choice).split(" ") if t]
            hay_norm = _normalize_text(state_haystack)
            if c_tokens:
                hits = sum(1 for t in c_tokens if re.search(rf"\b{re.escape(t)}\b", hay_norm))
                s = max(s, hits / len(c_tokens))
            # Also check AX node titles/values
            for node in nodes:
                for field in (node.get("title", ""), node.get("value") or "", node.get("description", "")):
                    if field:
                        s = max(s, score_label_match(choice, field))
            raw_scores[choice] = s
            if s > best_score:
                best_score = s
                best_choice = choice

        probs = _softmax_dict(raw_scores, temperature=0.22)
        if best_score < MIN_CHOICE_MATCH_THRESHOLD:
            return {
                "type": "choice",
                "choice": best_choice,
                "probabilities": probs,
                "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
            }

        conf = round(_clamp01(max(0.8, min(0.97, 0.5 + best_score * 0.46))), 4)
        return {
            "type": "choice",
            "choice": best_choice,
            "probabilities": probs,
            "confidence": conf,
        }

    def _score_tier_choice(self, choices: list[str], ctx: dict[str, Any]) -> dict[str, Any]:
        instr = (ctx["instruction"] or ctx["transcript"] or ctx["full_text"]).strip()
        nodes = ctx["ax_nodes"]
        best_match = _match_best_ax_node(instr, nodes, min_score=0.72) if nodes else None
        is_multi = (
            bool(_MULTI_STEP_RE.search(instr))
            or "/canvas" in ctx["active_url"]
            or (bool(re.search(r"\band\b", instr, re.I)) and len(instr.split()) > 4)
        )

        recommended = "system2_planner"
        if (
            re.match(r"^(?:what|who|where|when|why|how)\b", instr, re.IGNORECASE)
            and not re.search(r"\b(click|open|type|send|delete)\b", instr, re.IGNORECASE)
        ):
            recommended = "spoken_answer_only"
        elif re.match(r"^(?:run|exec|execute)\s+shell\b", instr, re.IGNORECASE):
            recommended = "shell_or_applescript"
        elif re.match(
            r"^(?:copy|paste|cut|undo|redo|save|refresh|reload|new\s+tab|close\s+tab|spotlight)$",
            _normalize_text(instr),
        ):
            recommended = "keyboard_shortcut"
        elif not is_multi and best_match and best_match[1] >= 0.78:
            recommended = "ax_direct_click"
        elif not is_multi and not nodes and (ctx["images_b64"] or "/canvas" in ctx["active_url"]):
            recommended = "visual_ground_box"

        if recommended not in choices:
            recommended = choices[0]

        raw_scores = {c: (0.95 if c == recommended else 0.1) for c in choices}
        probs = _softmax_dict(raw_scores, temperature=0.25)
        return {
            "type": "choice",
            "choice": recommended,
            "probabilities": probs,
            "confidence": 0.9,
        }

    def _score_numeric(
        self,
        q_text: str,
        min_val: float,
        max_val: float,
        ctx: dict[str, Any],
        image_b64: str | None,
        low_conf_triggered: bool,
    ) -> dict[str, Any]:
        if max_val < min_val:
            min_val, max_val = max_val, min_val
        span = max_val - min_val

        if low_conf_triggered:
            return {
                "type": "score",
                "score": round(min_val + 0.5 * span, 2),
                "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
            }

        if self.backend == "mlx-apple-silicon":
            buckets = [str(i) for i in range(1, 6)]
            prompt = (
                f"Context:\n{ctx['full_text']}\n\n"
                f"Question: {q_text}\nRate from 1 (lowest) to 5 (highest) with a single digit:"
            )
            bucket_probs = self._mlx_single_token_logprobs(prompt, buckets, image_b64=image_b64)
            if bucket_probs:
                expected_norm = sum(((int(k) - 1) / 4.0) * p for k, p in bucket_probs.items())
                score_val = round(min_val + _clamp01(expected_norm) * span, 2)
                conf = round(_clamp01(max(bucket_probs.values())), 4)
                return {"type": "score", "score": score_val, "confidence": conf}

        q_lower = q_text.lower()
        if any(kw in q_lower for kw in ("risk", "danger", "harm", "severity", "sensitive")):
            risk_text = " ".join(
                part for part in (ctx["instruction"], ctx["transcript"], ctx["active_url"]) if part
            ) or ctx["full_text"]
            ratio = 0.92 if _RISK_KEYWORDS_RE.search(risk_text) else 0.1
            return {
                "type": "score",
                "score": round(min_val + ratio * span, 2),
                "confidence": 0.89,
            }

        query = ctx["instruction"] or q_text
        best = _match_best_ax_node(query, ctx["ax_nodes"], min_score=0.01)
        if best:
            ratio = _clamp01(best[1])
            conf = 0.86 if ratio >= MIN_CHOICE_MATCH_THRESHOLD else LOW_CONFIDENCE_ESCALATION_SCORE
            return {
                "type": "score",
                "score": round(min_val + ratio * span, 2),
                "confidence": conf,
            }

        text_ratio = _clamp01(score_label_match(q_text, ctx["full_text"]))
        ratio = max(0.5, text_ratio) if text_ratio >= 0.25 else 0.5
        return {
            "type": "score",
            "score": round(min_val + ratio * span, 2),
            "confidence": 0.82,
        }

    def _score_box(
        self,
        q_text: str,
        ctx: dict[str, Any],
        image_b64: str | None,
        low_conf_triggered: bool,
    ) -> dict[str, Any]:
        if low_conf_triggered:
            return {"type": "box", "confidence": LOW_CONFIDENCE_ESCALATION_SCORE}

        target = _strip_target_phrase(q_text or ctx["instruction"])

        if self.backend == "mlx-apple-silicon" and image_b64 and target:
            md_ans = self._mlx_moondream_ground_box(target, image_b64)
            if md_ans is not None:
                return md_ans

        disp_w = max(1.0, ctx["display_w"])
        disp_h = max(1.0, ctx["display_h"])

        # 1. Match AX node bounds and normalize to [0, 1]
        best = _match_best_ax_node(
            q_text or ctx["instruction"],
            ctx["ax_nodes"],
            min_score=MIN_CHOICE_MATCH_THRESHOLD,
        )
        if best:
            node, score = best
            b = node["bounds"]
            left = round(_clamp01(b["x"] / disp_w), 4)
            top = round(_clamp01(b["y"] / disp_h), 4)
            right = round(_clamp01((b["x"] + b["width"]) / disp_w), 4)
            bottom = round(_clamp01((b["y"] + b["height"]) / disp_h), 4)
            if right < left:
                right = left
            if bottom < top:
                bottom = top
            return {
                "type": "box",
                "box": {
                    "top": top,
                    "left": left,
                    "bottom": bottom,
                    "right": right,
                },
                "confidence": round(_clamp01(max(0.82, min(0.97, score))), 4),
            }

        # 2. Match known canvas targets (normalized 0..1 coordinates)
        lower_query = f"{q_text} {ctx['instruction']} {ctx['active_url']}".lower()
        for ct in _CANVAS_TARGETS:
            if any(alias in lower_query for alias in ct["aliases"]):
                half_w = ct["w"] / 2.0
                half_h = ct["h"] / 2.0
                left = round(_clamp01((ct["x"] - half_w) / disp_w), 4)
                top = round(_clamp01((ct["y"] - half_h) / disp_h), 4)
                right = round(_clamp01((ct["x"] + half_w) / disp_w), 4)
                bottom = round(_clamp01((ct["y"] + half_h) / disp_h), 4)
                return {
                    "type": "box",
                    "box": {
                        "top": top,
                        "left": left,
                        "bottom": bottom,
                        "right": right,
                    },
                    "confidence": 0.85,
                }

        # 3. Unmatched visual target -> omit box and return low confidence for cloud escalation
        return {"type": "box", "confidence": LOW_CONFIDENCE_ESCALATION_SCORE}

    # ------------------------------------------------------------------
    # Backwards-compatible adapters for LocalMlxDecisionProvider (/v1/decision, /v1/reflex)
    # ------------------------------------------------------------------

    def evaluate_single_decision(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Adapter for LocalMlxDecisionProvider.ask() -> POST /v1/decision."""
        question = payload.get("question")
        if not isinstance(question, dict):
            raise ValueError("Missing 'question' object")
        res = self.evaluate_systemone(
            {
                "state": payload.get("context", ""),
                "questions": {"decision": question},
            }
        )
        return res["answers"]["decision"]

    def evaluate_reflex(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Adapter for LocalMlxDecisionProvider.reflex() -> POST /v1/reflex."""
        self._require_loaded()
        start = time.perf_counter()
        snapshot = payload.get("snapshot") if isinstance(payload.get("snapshot"), dict) else {}
        instruction = str(payload.get("instruction", ""))
        ax_nodes = snapshot.get("axNodes") if isinstance(snapshot.get("axNodes"), list) else []
        top_ids = [str(n["id"]) for n in ax_nodes[:12] if isinstance(n, dict) and "id" in n]

        tier_choices = [
            "ax_direct_click",
            "keyboard_shortcut",
            "shell_or_applescript",
            "visual_ground_box",
            "system2_planner",
            "spoken_answer_only",
        ]
        questions: dict[str, dict[str, Any]] = {
            "addressedToAgent": {"type": "noul", "instructions": "Is this instruction directed at the desktop agent?"},
            "userInterrupted": {"type": "noul", "instructions": "Is the user attempting to stop or interrupt the agent?"},
            "uiSettled": {"type": "noul", "instructions": "Has the active UI finished rendering and settled?"},
            "stepSucceeded": {"type": "noul", "instructions": "Has the previous step already completed the goal?"},
            "needsConfirmation": {
                "type": "noul",
                "instructions": "Does executing this instruction involve an irreversible, financial, external communication, or destructive action?",
            },
            "recommendedTier": {
                "type": "choice",
                "instructions": "Which execution tier best handles this instruction?",
                "choices": tier_choices,
            },
        }
        if top_ids:
            questions["selectedAxNodeId"] = {
                "type": "choice",
                "instructions": "Which AX node ID best matches the primary target, or NONE?",
                "choices": [*top_ids, "NONE"],
            }

        res = self.evaluate_systemone(
            {
                "state": {"instruction": instruction, "snapshot": snapshot},
                "questions": questions,
            }
        )
        ans = res["answers"]
        result: dict[str, Any] = {
            "provider": "local-mlx",
            "latencyMs": round(max(0.1, (time.perf_counter() - start) * 1000.0), 2),
            "addressedToAgent": ans["addressedToAgent"].get("noul", 0.9),
            "userInterrupted": ans["userInterrupted"].get("noul", 0.02),
            "uiSettled": ans["uiSettled"].get("noul", 0.95),
            "stepSucceeded": ans["stepSucceeded"].get("noul", 0.1),
            "needsConfirmation": ans["needsConfirmation"].get("noul", 0.05),
            "recommendedTier": ans["recommendedTier"].get("choice", "system2_planner"),
        }
        if "selectedAxNodeId" in ans:
            chosen = ans["selectedAxNodeId"].get("choice")
            if chosen and chosen != "NONE":
                result["selectedAxNodeId"] = chosen
                result["selectedAxConfidence"] = ans["selectedAxNodeId"].get("confidence", 0.8)
        return result

    # ------------------------------------------------------------------
    # System 2: OpenAI-compatible POST /v1/chat/completions
    # ------------------------------------------------------------------

    def chat_completions(self, payload: dict[str, Any]) -> dict[str, Any]:
        """OpenAI-compatible /v1/chat/completions endpoint for local System 2 CUA."""
        self._require_loaded()
        start = time.perf_counter()

        messages = payload.get("messages")
        if not isinstance(messages, list):
            messages = []

        system_prompt = ""
        user_texts: list[str] = []
        image_b64: str | None = None

        for msg in messages:
            if not isinstance(msg, dict):
                continue
            role = str(msg.get("role", ""))
            content = msg.get("content")
            if role == "system" and isinstance(content, str):
                system_prompt = content
            elif role == "user":
                if isinstance(content, str):
                    user_texts.append(content)
                elif isinstance(content, list):
                    for part in content:
                        if not isinstance(part, dict):
                            continue
                        if part.get("type") in {"text", "input_text"} and isinstance(part.get("text"), str):
                            user_texts.append(part["text"])
                        elif part.get("type") == "image_url":
                            img_obj = part.get("image_url")
                            if isinstance(img_obj, dict) and isinstance(img_obj.get("url"), str):
                                image_b64 = img_obj["url"]
                            elif isinstance(img_obj, str):
                                image_b64 = img_obj

        user_prompt = "\n\n".join(user_texts).strip()
        max_tokens = int(payload.get("max_tokens", 1024))
        requested_model = str(payload.get("model") or self.cua_model_id)

        content_json_str: str | None = None
        if self.backend == "mlx-apple-silicon" and user_prompt:
            content_json_str = self._mlx_generate_cua_json(
                system_prompt, user_prompt, image_b64, max_tokens
            )

        if content_json_str is None:
            plan_obj = self._plan_actions_reference(user_prompt)
            content_json_str = json.dumps(plan_obj)

        prompt_tokens = max(1, len((system_prompt + " " + user_prompt).split()))
        completion_tokens = max(1, len(content_json_str.split()))
        latency_ms = round(max(0.01, (time.perf_counter() - start) * 1000.0), 3)

        return {
            "id": f"chatcmpl-openskydive-{uuid.uuid4().hex[:12]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": requested_model,
            "backend": self.backend,
            "latency_ms": latency_ms,
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": content_json_str,
                    },
                    "finish_reason": "stop",
                }
            ],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
        }

    def _plan_actions_reference(self, prompt_text: str) -> dict[str, Any]:
        """Generate grounded OpenSkydive ActionSchema actions from a planner prompt."""
        ctx = _extract_state_context({"state": prompt_text})
        instruction = (ctx["instruction"] or prompt_text).strip()
        nodes = ctx["ax_nodes"]
        active_url = ctx["active_url"]
        previous_steps = ctx["previous_steps"]

        m_max = re.search(r"Return at most\s+(\d+)\s+actions", prompt_text, re.IGNORECASE)
        max_actions = max(1, min(12, int(m_max.group(1)))) if m_max else 5

        if _has_low_confidence_signal(instruction):
            return {
                "actions": [],
                "done": False,
                "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
                "escalate": True,
                "reason": "low_confidence_local_cua",
            }

        def finish(actions: list[dict[str, Any]], *, confidence: float = 0.91) -> dict[str, Any]:
            sliced = actions[:max_actions]
            done = len(sliced) == 1 and sliced[0].get("type") == "done"
            return {"actions": sliced, "done": done, "confidence": confidence}

        # 0. Multi-step /canvas workflow
        is_canvas_multi = (
            bool(re.search(r"\bmulti-?step\b|\bcanvas\s+shapes?\b|(?:^|[\s\"'])/canvas\b", instruction, re.I))
            or (
                "/canvas" in active_url
                and bool(re.search(r"\b(click|draw|shapes?|circle|square|triangle|canvas|takeover|repeat)\b", instruction, re.I))
            )
        )
        if is_canvas_multi:
            actions: list[dict[str, Any]] = []
            for target in _CANVAS_TARGETS:
                if _step_already_executed(
                    previous_steps,
                    lambda a, lbl=target["label"]: a.get("type") == "click" and a.get("label") == lbl,
                ):
                    continue
                actions.append(
                    {
                        "type": "click",
                        "x": target["x"],
                        "y": target["y"],
                        "button": "left",
                        "clicks": 1,
                        "label": target["label"],
                        "speed": "deliberate",
                    }
                )
            if not actions:
                return finish([{"type": "done", "summary": "Completed multi-step canvas shapes sequence"}])
            return finish(actions)

        # 1. Compose email workflow
        email_match = re.search(
            r"(?:compose|write|draft|send)\s+(?:an?\s+)?(?:email|mail|message)\s+to\s+([^\s,]+)"
            r"(?:\s+(?:with\s+)?subject\s+[\"']?(.+?)[\"']?)?"
            r"(?:\s+(?:and\s+)?(?:body|saying|message)\s+[\"']?(.+?)[\"']?)?"
            r"(?:\s+and\s+(send)(?:\s+it)?)?$",
            instruction,
            re.IGNORECASE,
        )
        if email_match:
            recipient = email_match.group(1).strip()
            subject = re.sub(r"\s+and\s+send$", "", email_match.group(2), flags=re.I).strip() if email_match.group(2) else None
            raw_body = email_match.group(3).strip() if email_match.group(3) else None
            wants_send = bool(email_match.group(4)) or bool(re.search(r"\band\s+send(?:\s+it)?$|^send\s+", instruction, re.I))
            body = re.sub(r"\s+and\s+send(?:\s+it)?$", "", raw_body, flags=re.I).strip() if raw_body else None

            input_role = re.compile(r"(textfield|textarea|textbox|input|edit|combobox)", re.I)
            btn_role = re.compile(r"(button|link)", re.I)
            to_field = _find_node_by_hints(nodes, ["to", "recipient", "to field"], input_role)
            subject_field = _find_node_by_hints(nodes, ["subject", "subject line"], input_role)
            body_field = _find_node_by_hints(nodes, ["body", "message", "content", "compose body"], input_role)
            send_btn = _find_node_by_hints(nodes, ["send", "send email", "send message"], btn_role)
            compose_btn = _find_node_by_hints(nodes, ["compose", "new message", "new email", "new mail"], btn_role)

            if not to_field and not subject_field and not body_field and compose_btn:
                if not _step_already_executed(
                    previous_steps,
                    lambda a: a.get("type") == "click" and a.get("axNodeId") == compose_btn["id"],
                ):
                    cx, cy = _center_of(compose_btn)
                    return finish(
                        [
                            {
                                "type": "click",
                                "x": cx,
                                "y": cy,
                                "button": "left",
                                "clicks": 1,
                                "axNodeId": compose_btn["id"],
                                "label": compose_btn["title"],
                            }
                        ]
                    )

            actions = []

            def fill_field(field: dict[str, Any] | None, text: str | None) -> None:
                if not field or not text:
                    return
                if field.get("value") == text or _step_already_executed(
                    previous_steps,
                    lambda a, txt=text: a.get("type") == "type" and a.get("text") == txt,
                ):
                    return
                cx, cy = _center_of(field)
                actions.append(
                    {
                        "type": "click",
                        "x": cx,
                        "y": cy,
                        "button": "left",
                        "clicks": 1,
                        "axNodeId": field["id"],
                        "label": field["title"],
                    }
                )
                actions.append(
                    {
                        "type": "type",
                        "text": text,
                        "submit": False,
                        "axNodeId": field["id"],
                    }
                )

            fill_field(to_field, recipient)
            fill_field(subject_field, subject)
            fill_field(body_field, body)

            if wants_send and send_btn:
                if not _step_already_executed(
                    previous_steps,
                    lambda a: a.get("type") == "click" and a.get("axNodeId") == send_btn["id"],
                ):
                    cx, cy = _center_of(send_btn)
                    actions.append(
                        {
                            "type": "click",
                            "x": cx,
                            "y": cy,
                            "button": "left",
                            "clicks": 1,
                            "axNodeId": send_btn["id"],
                            "label": send_btn["title"],
                        }
                    )

            if not actions:
                summary = (
                    f"Composed and sent email to {recipient}"
                    if wants_send
                    else f"Composed email draft to {recipient}"
                )
                return finish([{"type": "done", "summary": summary}])

            if len(actions) > max_actions:
                cut = max_actions
                if actions[cut - 1]["type"] == "click" and actions[cut]["type"] == "type":
                    cut = max(1, cut - 1)
                return finish(actions[:cut])
            return finish(actions)

        # 2. Add / create task workflow
        compound_task = re.match(
            r"^(?:switch\s+to|open|go\s+to|focus)\s+(?:the\s+)?(.+?)\s+and\s+"
            r"(?:add|create|new)\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)\s+[\"']?(.+?)[\"']?$",
            instruction,
            re.IGNORECASE,
        )
        simple_task = re.match(
            r"^(?:add|create|new)\s+(?:a\s+)?(?:task|todo|to-do|item|reminder)\s+[\"']?(.+?)[\"']?$",
            instruction,
            re.IGNORECASE,
        )
        if compound_task or simple_task:
            switch_target = compound_task.group(1).strip() if compound_task else None
            task_title = (compound_task.group(2) if compound_task else simple_task.group(1)).strip()  # type: ignore[union-attr]
            input_role = re.compile(r"(textfield|textarea|textbox|input|search|edit)", re.I)
            btn_role = re.compile(r"(button|link)", re.I)
            task_input = _find_node_by_hints(
                nodes, ["new task", "add task", "task", "todo", "title", "add item"], input_role
            ) or next((n for n in nodes if n.get("enabled", True) and input_role.search(n.get("role", ""))), None)
            add_btn = _find_node_by_hints(nodes, ["add task", "add", "create", "save"], btn_role)

            already_typed = _step_already_executed(
                previous_steps, lambda a: a.get("type") == "type" and a.get("text") == task_title
            )
            already_clicked_add = bool(add_btn) and _step_already_executed(
                previous_steps, lambda a: a.get("type") == "click" and a.get("axNodeId") == add_btn["id"]  # type: ignore[index]
            )
            if already_typed and (not add_btn or already_clicked_add):
                return finish([{"type": "done", "summary": f'Added task "{task_title}"'}])

            if switch_target:
                nav_route, nav_hints = _resolve_nav_target(switch_target)
                on_route = bool(nav_route) and _is_on_target_route(active_url, nav_route["route"])  # type: ignore[index]
                if not on_route:
                    nav_node = _find_node_by_hints(nodes, nav_hints, re.compile(r"(tab|button|link|menu|item)", re.I))
                    if nav_node and not _step_already_executed(
                        previous_steps, lambda a: a.get("type") == "click" and a.get("axNodeId") == nav_node["id"]
                    ):
                        cx, cy = _center_of(nav_node)
                        return finish(
                            [
                                {
                                    "type": "click",
                                    "x": cx,
                                    "y": cy,
                                    "button": "left",
                                    "clicks": 1,
                                    "axNodeId": nav_node["id"],
                                    "label": nav_node["title"] or switch_target,
                                }
                            ]
                        )
                    if nav_route:
                        target_url = _build_known_route_url(active_url, nav_route["slug"])
                        if target_url:
                            return finish([{"type": "open_url", "url": target_url}])

            actions = []
            if task_input and not already_typed:
                cx, cy = _center_of(task_input)
                actions.append(
                    {
                        "type": "click",
                        "x": cx,
                        "y": cy,
                        "button": "left",
                        "clicks": 1,
                        "axNodeId": task_input["id"],
                        "label": task_input["title"],
                    }
                )
                actions.append(
                    {
                        "type": "type",
                        "text": task_title,
                        "submit": not bool(add_btn),
                        "axNodeId": task_input["id"],
                    }
                )
            if add_btn and not already_clicked_add:
                cx, cy = _center_of(add_btn)
                actions.append(
                    {
                        "type": "click",
                        "x": cx,
                        "y": cy,
                        "button": "left",
                        "clicks": 1,
                        "axNodeId": add_btn["id"],
                        "label": add_btn["title"],
                    }
                )
            if actions:
                return finish(actions)

        # 3. Type into field
        type_match = re.match(
            r"^(?:type|enter|write|input)\s+[\"']?(.+?)[\"']?\s+(?:into|in)\s+(?:the\s+)?[\"']?(.+?)[\"']?"
            r"(?:\s+and\s+(submit|press\s+enter))?$",
            instruction,
            re.IGNORECASE,
        )
        if type_match:
            text_val = type_match.group(1).strip()
            field_query = re.sub(r"\s+(?:field|input|box)$", "", type_match.group(2), flags=re.I).strip()
            submit = bool(type_match.group(3))
            if _step_already_executed(
                previous_steps, lambda a: a.get("type") == "type" and a.get("text") == text_val
            ):
                return finish([{"type": "done", "summary": f'Typed "{text_val}" into {field_query}'}])
            best = _match_best_ax_node(field_query, nodes, min_score=0.55)
            if best:
                node = best[0]
                cx, cy = _center_of(node)
                return finish(
                    [
                        {
                            "type": "click",
                            "x": cx,
                            "y": cy,
                            "button": "left",
                            "clicks": 1,
                            "axNodeId": node["id"],
                            "label": node["title"],
                        },
                        {
                            "type": "type",
                            "text": text_val,
                            "submit": submit,
                            "axNodeId": node["id"],
                        },
                    ]
                )
            return finish([{"type": "type", "text": text_val, "submit": submit}])

        # 4. Open URL
        url_match = re.match(
            r"^(?:open\s+url|open|go\s+to|navigate\s+to)\s+(https?://\S+|[a-z0-9.-]+\.[a-z]{2,}\S*)$",
            instruction,
            re.IGNORECASE,
        )
        if url_match:
            raw_url = url_match.group(1)
            url = raw_url if re.match(r"^https?://", raw_url, re.I) else f"https://{raw_url}"
            if _step_already_executed(previous_steps, lambda a: a.get("type") == "open_url" and a.get("url") == url):
                return finish([{"type": "done", "summary": f"Opened {url}"}])
            return finish([{"type": "open_url", "url": url}])

        # 5. Switch to / focus app or known route
        nav_match = re.match(
            r"^(switch\s+to|focus|open\s+app|open|go\s+to|navigate\s+to)\s+(?:the\s+)?(.+)$",
            instruction,
            re.IGNORECASE,
        )
        if nav_match:
            verb = nav_match.group(1).lower()
            target_name = nav_match.group(2).strip().rstrip(".!?")
            nav_route, nav_hints = _resolve_nav_target(target_name)
            if nav_route:
                if _is_on_target_route(active_url, nav_route["route"]):
                    return finish([{"type": "done", "summary": f"Already on {nav_route['route']}"}])
                nav_node = _find_node_by_hints(nodes, nav_hints, re.compile(r"(tab|button|link|menu|item)", re.I))
                if nav_node:
                    cx, cy = _center_of(nav_node)
                    return finish(
                        [
                            {
                                "type": "click",
                                "x": cx,
                                "y": cy,
                                "button": "left",
                                "clicks": 1,
                                "axNodeId": nav_node["id"],
                                "label": nav_node["title"] or target_name,
                            }
                        ]
                    )
                target_url = _build_known_route_url(active_url, nav_route["slug"])
                if target_url:
                    return finish([{"type": "open_url", "url": target_url}])
            if verb in {"switch to", "focus", "open app"}:
                return finish([{"type": "focus_app", "appName": target_name}])

        # 6. Shell command
        shell_match = re.match(r"^(?:run\s+shell|execute\s+shell|shell)\s+(.+)$", instruction, re.IGNORECASE)
        if shell_match:
            cmd = shell_match.group(1).strip()
            return finish([{"type": "shell", "command": cmd}])

        # 7. Scroll
        scroll_match = re.match(r"^scroll\s+(up|down|left|right)$", instruction, re.IGNORECASE)
        if scroll_match:
            direction = scroll_match.group(1).lower()
            return finish(
                [
                    {
                        "type": "scroll",
                        "x": int(round(ctx["display_w"] / 2.0)),
                        "y": int(round(ctx["display_h"] / 2.0)),
                        "deltaX": -300 if direction == "left" else (300 if direction == "right" else 0),
                        "deltaY": -300 if direction == "up" else (300 if direction == "down" else 0),
                    }
                ]
            )

        # 8. Generic grounded AX node click
        best = _match_best_ax_node(instruction, nodes, min_score=0.55)
        if best:
            node, score = best
            if _step_already_executed(
                previous_steps, lambda a: a.get("type") == "click" and a.get("axNodeId") == node["id"]
            ):
                return finish([{"type": "done", "summary": f"Clicked {node['title'] or node['id']}"}])
            cx, cy = _center_of(node)
            is_double = bool(re.match(r"^double\s+click\b", instruction, re.I))
            return finish(
                [
                    {
                        "type": "click",
                        "x": cx,
                        "y": cy,
                        "button": "left",
                        "clicks": 2 if is_double else 1,
                        "axNodeId": node["id"],
                        "label": node["title"] or _strip_target_phrase(instruction),
                    }
                ],
                confidence=round(_clamp01(score), 4),
            )

        if previous_steps:
            return finish([{"type": "done", "summary": f'Completed {len(previous_steps)} step(s) for "{instruction}"'}])

        return {
            "actions": [],
            "done": False,
            "confidence": LOW_CONFIDENCE_ESCALATION_SCORE,
            "escalate": True,
            "reason": "no_grounded_target_matched",
        }
