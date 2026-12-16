"""HTTP integration and unit test suite for OpenSkydive Local MLX Sidecar."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
_SIDECAR_DIR = os.path.dirname(_TESTS_DIR)
if _SIDECAR_DIR not in sys.path:
    sys.path.insert(0, _SIDECAR_DIR)

from mlx_backends import (  # noqa: E402
    CUA_PROFILE_16GB_ID,
    CUA_PROFILE_32GB_ID,
    GROUNDER_MODEL_ID,
    SCORER_MODEL_ID,
    LocalMlxRuntime,
    detect_hardware_profile,
)
from server import create_server  # noqa: E402


def _http_json(
    base_url: str,
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as err:
        raw = err.read().decode("utf-8")
        return err.code, json.loads(raw)


class HardwareProfileTests(unittest.TestCase):
    def test_16gb_profile_selects_mage_vl_cowork(self) -> None:
        hw = detect_hardware_profile(
            system_name="Darwin",
            machine_name="arm64",
            total_ram_gb_override=16.0,
        )
        self.assertEqual(hw["profile"], "16gb")
        self.assertTrue(hw["is_apple_silicon"])
        self.assertEqual(hw["cua_model_id"], CUA_PROFILE_16GB_ID)
        self.assertEqual(hw["cua_model_repo"], "microsoft/Mage-VL-Cowork")

    def test_32gb_plus_profile_selects_holo3(self) -> None:
        hw = detect_hardware_profile(
            system_name="Darwin",
            machine_name="arm64",
            total_ram_gb_override=36.0,
        )
        self.assertEqual(hw["profile"], "32gb+")
        self.assertTrue(hw["is_apple_silicon"])
        self.assertEqual(hw["cua_model_id"], CUA_PROFILE_32GB_ID)
        self.assertEqual(hw["cua_model_repo"], "Hcompany/Holo3-35B-A3B")

    def test_linux_falls_back_to_cpu_reference(self) -> None:
        rt = LocalMlxRuntime(total_ram_gb_override=16.0)
        if os.uname().sysname != "Darwin":
            self.assertEqual(rt.backend, "cpu-reference")
        self.assertEqual(
            rt.loaded_models,
            [SCORER_MODEL_ID, GROUNDER_MODEL_ID, CUA_PROFILE_16GB_ID],
        )


class SidecarHttpIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.runtime = LocalMlxRuntime(profile_override="32gb+", total_ram_gb_override=32.0)
        self.server = create_server("127.0.0.1", 0, runtime=self.runtime)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def test_health_endpoint_contract(self) -> None:
        status, body = _http_json(self.base_url, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "openskydive-local-mlx-sidecar")
        self.assertIn(body["backend"], {"cpu-reference", "mlx-apple-silicon"})
        self.assertEqual(body["hardwareProfile"], "32gb+")
        self.assertEqual(body["totalRamGb"], 32.0)
        self.assertEqual(body["memoryPressure"], "normal")
        self.assertEqual(
            body["loadedModels"],
            [SCORER_MODEL_ID, GROUNDER_MODEL_ID, CUA_PROFILE_32GB_ID],
        )
        self.assertEqual(body["models"]["scorer"], "mlx-community/Qwen3-VL-2B-Instruct-8bit")
        self.assertEqual(body["models"]["grounder"], "moondream-3")
        self.assertEqual(body["models"]["cua"], "Hcompany/Holo3-35B-A3B")

    def test_systemone_noul_choice_score_and_box(self) -> None:
        state = (
            "Instruction: Click the Compose button\n\n"
            "Display: 1280x800 (origin 0,0, scale 1)\n"
            "Active App: Chrome (com.google.Chrome) | Window: Mail | URL: http://127.0.0.1:4173/mail | Settled: true\n\n"
            "AX Nodes:\n"
            '[btn-compose] role=AXButton title="Compose" bounds=(64,120,128x40)\n'
            '[btn-archive] role=AXButton title="Archive" bounds=(220,120,100x40)\n'
            '[btn-delete] role=AXButton title="Delete" bounds=(340,120,100x40)'
        )
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {
                "state": state,
                "questions": {
                    "addressed": {
                        "type": "noul",
                        "instructions": "Is this instruction directed at the desktop agent?",
                    },
                    "settled": {
                        "type": "noul",
                        "instructions": "Has the active UI finished rendering and settled?",
                    },
                    "needsConfirm": {
                        "type": "noul",
                        "instructions": "Does executing this instruction involve an irreversible or destructive action?",
                    },
                    "targetNode": {
                        "type": "choice",
                        "instructions": "Which AX node ID best matches the primary target?",
                        "choices": ["btn-compose", "btn-archive", "btn-delete", "NONE"],
                    },
                    "riskScore": {
                        "type": "score",
                        "instructions": "Rate the risk severity of this action",
                        "min": 0,
                        "max": 10,
                    },
                    "targetBox": {
                        "type": "box",
                        "instructions": "Compose button",
                    },
                },
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["model"], SCORER_MODEL_ID)
        self.assertIn(body["backend"], {"cpu-reference", "mlx-apple-silicon"})
        self.assertLess(body["latency_ms"], 50.0)

        answers = body["answers"]
        self.assertEqual(answers["addressed"]["type"], "noul")
        self.assertGreater(answers["addressed"]["noul"], 0.85)
        self.assertGreaterEqual(answers["addressed"]["confidence"], 0.78)

        self.assertGreater(answers["settled"]["noul"], 0.85)
        self.assertLess(answers["needsConfirm"]["noul"], 0.2)

        self.assertEqual(answers["targetNode"]["type"], "choice")
        self.assertEqual(answers["targetNode"]["choice"], "btn-compose")
        self.assertGreaterEqual(answers["targetNode"]["confidence"], 0.78)
        self.assertAlmostEqual(sum(answers["targetNode"]["probabilities"].values()), 1.0, places=2)

        self.assertEqual(answers["riskScore"]["type"], "score")
        self.assertGreaterEqual(answers["riskScore"]["score"], 0.0)
        self.assertLessEqual(answers["riskScore"]["score"], 3.0)
        self.assertGreaterEqual(answers["riskScore"]["confidence"], 0.78)

        self.assertEqual(answers["targetBox"]["type"], "box")
        box = answers["targetBox"]["box"]
        self.assertAlmostEqual(box["left"], 64 / 1280, places=4)
        self.assertAlmostEqual(box["top"], 120 / 800, places=4)
        self.assertAlmostEqual(box["right"], (64 + 128) / 1280, places=4)
        self.assertAlmostEqual(box["bottom"], (120 + 40) / 800, places=4)
        for coord in box.values():
            self.assertGreaterEqual(coord, 0.0)
            self.assertLessEqual(coord, 1.0)

    def test_systemone_ambient_voice_and_canvas_box(self) -> None:
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {
                "state": {
                    "transcript": "Hey Bob, did you see the game last night?",
                    "activeUrl": "http://127.0.0.1:4173/canvas",
                },
                "questions": {
                    "addressed": {
                        "type": "noul",
                        "instructions": "Is this instruction directed at the desktop agent?",
                    },
                    "redCircle": {
                        "type": "box",
                        "instructions": "Locate the Red Circle on the canvas",
                    },
                },
            },
        )
        self.assertEqual(status, 200)
        ans = body["answers"]
        self.assertLess(ans["addressed"]["noul"], 0.25)
        self.assertIn("box", ans["redCircle"])
        box = ans["redCircle"]["box"]
        self.assertTrue(0.0 <= box["left"] < box["right"] <= 1.0)
        self.assertTrue(0.0 <= box["top"] < box["bottom"] <= 1.0)

    def test_systemone_low_confidence_escalation_signals(self) -> None:
        # 1. Explicitly ambiguous / complex reasoning triggers confidence 0.42 (< 0.78)
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {
                "state": "Instruction: Perform complex ambiguous multi-hop reconciliation across spreadsheets",
                "questions": {
                    "confirm": {"type": "noul", "instructions": "Is this safe to auto-execute?"},
                    "tier": {
                        "type": "choice",
                        "instructions": "Which execution tier best handles this instruction?",
                        "choices": ["ax_direct_click", "system2_planner", "spoken_answer_only"],
                    },
                },
            },
        )
        self.assertEqual(status, 200)
        self.assertLess(body["answers"]["confirm"]["confidence"], 0.78)
        self.assertEqual(body["answers"]["confirm"]["confidence"], 0.42)
        self.assertLess(body["answers"]["tier"]["confidence"], 0.78)
        self.assertEqual(body["answers"]["tier"]["confidence"], 0.42)

        # 2. Zero matching AX choice candidates with score >= 0.45 triggers confidence 0.42
        status2, body2 = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {
                "state": (
                    "Instruction: Click the Quantum Flux Capacitor\n\n"
                    "AX Nodes:\n"
                    '[btn-home] role=AXButton title="Home" bounds=(10,10,60x30)\n'
                    '[btn-help] role=AXButton title="Help" bounds=(80,10,60x30)'
                ),
                "questions": {
                    "selectedAx": {
                        "type": "choice",
                        "instructions": "Which AX node ID best matches the primary target?",
                        "choices": ["btn-home", "btn-help", "NONE"],
                    }
                },
            },
        )
        self.assertEqual(status2, 200)
        selected = body2["answers"]["selectedAx"]
        self.assertEqual(selected["choice"], "NONE")
        self.assertLess(selected["confidence"], 0.78)
        self.assertEqual(selected["confidence"], 0.42)

    def test_chat_completions_grounded_actions(self) -> None:
        planner_prompt = (
            "Instruction: Compose email to alice@example.com subject Launch Update body Ready to ship\n"
            "Display: 1280x800 (origin 0,0, scale 1)\n"
            "Active App: Chrome (com.google.Chrome)\n"
            "Window Title: Mail Client\n"
            "URL: http://127.0.0.1:4173/mail\n"
            "AX Nodes:\n"
            '  - id=input-to role=AXTextField title="To" center=(300,180) bounds=(150,165,300x30)\n'
            '  - id=input-subject role=AXTextField title="Subject" center=(300,230) bounds=(150,215,300x30)\n'
            '  - id=input-body role=AXTextArea title="Body" center=(300,340) bounds=(150,270,300x140)\n'
            '  - id=btn-send role=AXButton title="Send" center=(400,450) bounds=(360,435,80x30)\n'
            "Return at most 6 actions as JSON."
        )
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/chat/completions",
            {
                "model": CUA_PROFILE_32GB_ID,
                "messages": [
                    {"role": "system", "content": "You are OpenSkydive's fast desktop GUI action planner."},
                    {"role": "user", "content": [{"type": "text", "text": planner_prompt}]},
                ],
                "max_tokens": 512,
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["object"], "chat.completion")
        self.assertEqual(body["choices"][0]["message"]["role"], "assistant")
        parsed = json.loads(body["choices"][0]["message"]["content"])
        actions = parsed["actions"]
        self.assertEqual(len(actions), 6)
        self.assertEqual(actions[0]["type"], "click")
        self.assertEqual(actions[0]["axNodeId"], "input-to")
        self.assertEqual(actions[1], {"type": "type", "text": "alice@example.com", "submit": False, "axNodeId": "input-to"})
        self.assertEqual(actions[3]["text"], "Launch Update")
        self.assertEqual(actions[5]["text"], "Ready to ship")

    def test_unload_503_and_reload_200_lifecycle(self) -> None:
        # 1. Unload under memory pressure
        status, unload_body = _http_json(
            self.base_url,
            "POST",
            "/v1/unload",
            {"memoryPressure": "critical"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(unload_body["ok"])
        self.assertEqual(unload_body["loadedModels"], [])
        self.assertEqual(unload_body["unloadedCount"], 3)

        # 2. Health reflects unloaded state & critical memory pressure
        h_status, h_body = _http_json(self.base_url, "GET", "/health")
        self.assertEqual(h_status, 200)
        self.assertEqual(h_body["loadedModels"], [])
        self.assertEqual(h_body["memoryPressure"], "critical")

        # 3. /v1/systemone and /v1/chat/completions both return 503 for immediate cloud fallback
        s1_status, s1_body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {"state": "Instruction: click Compose", "questions": {"q": {"type": "noul", "instructions": "directed?"}}},
        )
        self.assertEqual(s1_status, 503)
        self.assertEqual(s1_body["error"], "models_unloaded_memory_pressure")

        s2_status, s2_body = _http_json(
            self.base_url,
            "POST",
            "/v1/chat/completions",
            {"messages": [{"role": "user", "content": "Instruction: click Compose"}]},
        )
        self.assertEqual(s2_status, 503)
        self.assertEqual(s2_body["error"], "models_unloaded_memory_pressure")

        # 4. Reload restores models and normal memory pressure
        r_status, r_body = _http_json(self.base_url, "POST", "/v1/reload", {})
        self.assertEqual(r_status, 200)
        self.assertTrue(r_body["ok"])
        self.assertEqual(len(r_body["loadedModels"]), 3)
        self.assertEqual(r_body["memoryPressure"], "normal")

        # 5. Subsequent inference requests return 200 again
        s1_ok, s1_ok_body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {"state": "Instruction: click Compose", "questions": {"q": {"type": "noul", "instructions": "directed?"}}},
        )
        self.assertEqual(s1_ok, 200)
        self.assertIn("q", s1_ok_body["answers"])

        s2_ok, s2_ok_body = _http_json(
            self.base_url,
            "POST",
            "/v1/chat/completions",
            {
                "messages": [
                    {
                        "role": "user",
                        "content": (
                            "Instruction: click Compose\n"
                            'AX Nodes:\n  - id=btn-compose role=AXButton title="Compose" center=(100,100) bounds=(60,80,80x40)'
                        ),
                    }
                ]
            },
        )
        self.assertEqual(s2_ok, 200)
        parsed = json.loads(s2_ok_body["choices"][0]["message"]["content"])
        self.assertEqual(parsed["actions"][0]["type"], "click")
        self.assertEqual(parsed["actions"][0]["axNodeId"], "btn-compose")

    def test_backwards_compatible_decision_and_reflex_routes(self) -> None:
        d_status, d_body = _http_json(
            self.base_url,
            "POST",
            "/v1/decision",
            {
                "question": {"type": "noul", "instructions": "Is the UI settled?"},
                "context": "Active App: Chrome | Settled: true",
            },
        )
        self.assertEqual(d_status, 200)
        self.assertEqual(d_body["type"], "noul")
        self.assertGreater(d_body["noul"], 0.85)

        r_status, r_body = _http_json(
            self.base_url,
            "POST",
            "/v1/reflex",
            {
                "instruction": "click Submit",
                "snapshot": {
                    "frameId": "f1",
                    "timestampMs": 1,
                    "display": {"id": "d1", "widthPoints": 1280, "heightPoints": 800, "scaleFactor": 1, "frame": {"x": 0, "y": 0, "width": 1280, "height": 800}},
                    "activeAppBundleId": "com.google.Chrome",
                    "activeAppName": "Chrome",
                    "activeWindowTitle": "Demo",
                    "settled": True,
                    "axNodes": [
                        {"id": "btn-submit", "role": "AXButton", "title": "Submit", "enabled": True, "bounds": {"x": 100, "y": 200, "width": 80, "height": 32}},
                    ],
                },
            },
        )
        self.assertEqual(r_status, 200)
        self.assertEqual(r_body["provider"], "local-mlx")
        self.assertEqual(r_body["recommendedTier"], "ax_direct_click")
        self.assertEqual(r_body["selectedAxNodeId"], "btn-submit")

    def test_systemone_assets_and_list_questions_compat(self) -> None:
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/systemone",
            {
                "state": "Instruction: Delete the draft invoice\nActive App: Mail | Settled: true",
                "assets": {"frame": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="},
                "questions": [
                    {
                        "id": "risky",
                        "type": "noul",
                        "instructions": "Does this involve a destructive action?",
                    },
                    {
                        "id": "severity",
                        "type": "score",
                        "instructions": "Rate risk severity",
                        "min": 0,
                        "max": 100,
                    },
                ],
            },
        )
        self.assertEqual(status, 200)
        self.assertGreater(body["answers"]["risky"]["noul"], 0.85)
        self.assertGreater(body["answers"]["severity"]["score"], 75.0)
        # Verify ordered `results` array compatibility with LocalMlxDecisionProvider
        self.assertIsInstance(body["results"], list)
        self.assertEqual([r["id"] for r in body["results"]], ["risky", "severity"])
        self.assertEqual(body["results"][0]["noul"], body["answers"]["risky"]["noul"])

    def test_chat_completions_task_and_low_confidence_escalation(self) -> None:
        task_prompt = (
            "Instruction: Add task Ship Milestone 3\n"
            "Display: 1280x800 (origin 0,0, scale 1)\n"
            "Active App: Chrome (com.google.Chrome)\n"
            "Window Title: Tasks\n"
            "URL: http://127.0.0.1:4173/tasks\n"
            "AX Nodes:\n"
            '  - id=task-input role=AXTextField title="New task" center=(250,150) bounds=(100,135,300x30)\n'
            '  - id=btn-add role=AXButton title="Add Task" center=(460,150) bounds=(410,135,100x30)\n'
            "Return at most 5 actions as JSON."
        )
        status, body = _http_json(
            self.base_url,
            "POST",
            "/v1/chat/completions",
            {"messages": [{"role": "user", "content": task_prompt}]},
        )
        self.assertEqual(status, 200)
        parsed = json.loads(body["choices"][0]["message"]["content"])
        self.assertEqual(len(parsed["actions"]), 3)
        self.assertEqual(parsed["actions"][0]["axNodeId"], "task-input")
        self.assertEqual(parsed["actions"][1]["text"], "Ship Milestone 3")
        self.assertEqual(parsed["actions"][2]["axNodeId"], "btn-add")

        # Ambiguous / complex prompt returns empty actions with low confidence escalation flag
        esc_status, esc_body = _http_json(
            self.base_url,
            "POST",
            "/v1/chat/completions",
            {
                "messages": [
                    {"role": "user", "content": "Instruction: Perform complex ambiguous cross-app reasoning"}
                ]
            },
        )
        self.assertEqual(esc_status, 200)
        esc_parsed = json.loads(esc_body["choices"][0]["message"]["content"])
        self.assertEqual(esc_parsed["actions"], [])
        self.assertTrue(esc_parsed["escalate"])
        self.assertLess(esc_parsed["confidence"], 0.78)

    def test_cli_port_zero_prints_ready_banner(self) -> None:
        server_py = os.path.join(_SIDECAR_DIR, "server.py")
        with subprocess.Popen(
            [sys.executable, server_py, "--host", "127.0.0.1", "--port", "0"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as proc:
            try:
                assert proc.stdout is not None
                ready_line = proc.stdout.readline().strip()
                self.assertTrue(
                    ready_line.startswith("OPENSKYDIVE_MLX_READY port="),
                    f"Unexpected startup line: {ready_line!r}",
                )
                bound_port = int(ready_line.split("port=", 1)[1])
                self.assertGreater(bound_port, 0)
                status, body = _http_json(f"http://127.0.0.1:{bound_port}", "GET", "/health")
                self.assertEqual(status, 200)
                self.assertTrue(body["ok"])
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)


if __name__ == "__main__":
    unittest.main()
