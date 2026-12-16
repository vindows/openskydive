#!/usr/bin/env python3
"""OpenSkydive Local Apple Silicon MLX Inference Sidecar HTTP Server.

Runs on Python 3.12 stdlib ``http.server.ThreadingHTTPServer`` with zero
external runtime dependencies on Linux/CI, and auto-enables native MLX
inference hooks on Apple Silicon macOS when ``mlx`` and ``mlx_vlm`` are
installed.

Usage:
    python3 server.py --host 127.0.0.1 --port 4791
    python3 server.py --host 127.0.0.1 --port 0
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

_SIDECAR_DIR = os.path.dirname(os.path.abspath(__file__))
if _SIDECAR_DIR not in sys.path:
    sys.path.insert(0, _SIDECAR_DIR)

from mlx_backends import LocalMlxRuntime, ModelsUnloadedError  # noqa: E402

MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024  # 16 MiB (accommodates base64 screenshots)


class SidecarHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        runtime: LocalMlxRuntime,
        *,
        verbose: bool = False,
    ) -> None:
        self.runtime = runtime
        self.verbose = verbose
        super().__init__(server_address, SidecarRequestHandler)


class SidecarRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: SidecarHTTPServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:
        if getattr(self.server, "verbose", False):
            sys.stderr.write(f"[openskydive-mlx] {self.address_string()} - {format % args}\n")
            sys.stderr.flush()

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        encoded = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(encoded)

    def _read_json_body(self, *, allow_empty: bool = False) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            if allow_empty:
                return {}
            return {}
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > MAX_REQUEST_BODY_BYTES:
            raise ValueError("Request body size out of bounds")
        if length == 0:
            if allow_empty:
                return {}
            raise ValueError("Empty JSON request body")
        raw_bytes = self.rfile.read(length)
        try:
            parsed = json.loads(raw_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Malformed JSON body: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object")
        return parsed

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        if path == "/health":
            self._send_json(HTTPStatus.OK, self.server.runtime.health())
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found", "path": path})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        runtime = self.server.runtime

        try:
            if path == "/v1/unload":
                payload = self._read_json_body(allow_empty=True)
                level = str(payload.get("memoryPressure") or payload.get("level") or "critical")
                self._send_json(HTTPStatus.OK, runtime.unload(memory_pressure=level))
                return

            if path == "/v1/reload":
                self._read_json_body(allow_empty=True)
                self._send_json(HTTPStatus.OK, runtime.reload())
                return

            if path == "/v1/systemone":
                payload = self._read_json_body(allow_empty=False)
                self._send_json(HTTPStatus.OK, runtime.evaluate_systemone(payload))
                return

            if path == "/v1/chat/completions":
                payload = self._read_json_body(allow_empty=False)
                self._send_json(HTTPStatus.OK, runtime.chat_completions(payload))
                return

            if path == "/v1/decision":
                payload = self._read_json_body(allow_empty=False)
                self._send_json(HTTPStatus.OK, runtime.evaluate_single_decision(payload))
                return

            if path == "/v1/reflex":
                payload = self._read_json_body(allow_empty=False)
                self._send_json(HTTPStatus.OK, runtime.evaluate_reflex(payload))
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found", "path": path})
        except ModelsUnloadedError:
            self._send_json(
                HTTPStatus.SERVICE_UNAVAILABLE,
                {
                    "error": "models_unloaded_memory_pressure",
                    "memoryPressure": runtime.memory_pressure,
                    "loadedModels": [],
                },
            )
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_request", "message": str(exc)})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "internal_error", "message": str(exc)})


def create_server(
    host: str = "127.0.0.1",
    port: int = 4791,
    *,
    runtime: LocalMlxRuntime | None = None,
    verbose: bool = False,
) -> SidecarHTTPServer:
    rt = runtime or LocalMlxRuntime()
    return SidecarHTTPServer((host, port), rt, verbose=verbose)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="OpenSkydive Local Apple Silicon MLX Inference Sidecar")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=4791, help="Bind port; 0 picks an ephemeral port (default: 4791)")
    parser.add_argument(
        "--profile",
        choices=["auto", "16gb", "32gb+"],
        default="auto",
        help="Override hardware profile selection (default: auto)",
    )
    parser.add_argument("--verbose", action="store_true", help="Enable HTTP request logging to stderr")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    profile_override = None if args.profile == "auto" else args.profile
    runtime = LocalMlxRuntime(profile_override=profile_override)
    server = create_server(args.host, args.port, runtime=runtime, verbose=args.verbose)
    actual_port = server.server_address[1]

    def _shutdown_handler(signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown_handler)
    signal.signal(signal.SIGTERM, _shutdown_handler)

    print(f"OPENSKYDIVE_MLX_READY port={actual_port}", flush=True)

    try:
        server.serve_forever(poll_interval=0.05)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
