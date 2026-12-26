"""Companion tests against a real local server on an ephemeral port.

Stdlib only. No API key is ever used: mock mode is the path under test.
"""
from __future__ import annotations

import importlib.util
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "kaiclaw_companion", ROOT / "companion" / "server.py")
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)


class CompanionCase(unittest.TestCase):
    env_extra = {}

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        workspace = Path(cls.tmp.name) / "workspace"
        workspace.mkdir()
        (workspace / "hello.txt").write_text("hello from the workspace\n")
        (Path(cls.tmp.name) / "secret.txt").write_text("outside the sandbox\n")
        env = {"KAICLAW_WORKSPACE": str(workspace)}
        env.update(cls.env_extra)
        cls.config = companion.Config(env)
        cls.server = companion.make_server(cls.config, host="127.0.0.1", port=0)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def request(self, method, path, payload=None, headers=None):
        url = "http://127.0.0.1:%d%s" % (self.port, path)
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(url, data=data, method=method,
                                     headers=headers or {})
        if data:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.headers, resp.read().decode()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers, exc.read().decode()

    def post_json(self, path, payload, headers=None):
        status, _, body = self.request("POST", path, payload, headers)
        return status, json.loads(body)


class MockModeTests(CompanionCase):
    def test_status_reports_mock(self):
        status, headers, body = self.request("GET", "/api/status")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertTrue(data["ok"])
        self.assertEqual(data["mode"], "mock")
        self.assertEqual(data["model"], "mock-1")
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*")

    def test_setup_page_no_key_leak(self):
        status, _, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("KaiClaw", body)
        self.assertIn("mock", body)
        self.assertIn("8765", body)

    def test_cors_preflight_private_network(self):
        status, headers, _ = self.request(
            "OPTIONS", "/api/chat", headers={
                "Origin": "app://kaiclaw.local",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(status, 204)
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*")
        self.assertIn("X-KaiClaw-Token",
                      headers.get("Access-Control-Allow-Headers", ""))
        self.assertEqual(headers.get("Access-Control-Allow-Private-Network"),
                         "true")

    def test_mock_plain_reply_is_labelled(self):
        status, data = self.post_json("/api/chat", {"messages": [
            {"role": "user", "content": "hello there"}]})
        self.assertEqual(status, 200)
        self.assertEqual(data["mode"], "mock")
        self.assertIn("[mock]", data["message"]["content"])
        self.assertNotIn("tool_calls", data["message"])

    def test_mock_todo_tool_call_round_trip(self):
        messages = [{"role": "system", "content": "soul"},
                    {"role": "user", "content": "add todo: buy milk"}]
        status, data = self.post_json("/api/chat", {"messages": messages})
        self.assertEqual(status, 200)
        calls = data["message"]["tool_calls"]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["function"]["name"], "todo_add")
        args = json.loads(calls[0]["function"]["arguments"])
        self.assertEqual(args["text"], "buy milk")
        # Phone executes the local tool, sends the result back, loop closes.
        messages.append({"role": "assistant", "content": "",
                         "tool_calls": calls})
        messages.append({"role": "tool", "tool_call_id": calls[0]["id"],
                         "content": "todo added (#1): buy milk"})
        status, data = self.post_json("/api/chat", {"messages": messages})
        self.assertEqual(status, 200)
        self.assertIn("buy milk", data["message"]["content"])
        self.assertNotIn("tool_calls", data["message"])

    def test_mock_calc_and_clock_tool_calls(self):
        for text, expected in (("calc 12*8+3", "calc"),
                               ("what time is it", "clock_now"),
                               ("battery level?", "battery"),
                               ("pc stats", "pc_stats"),
                               ("list my todos", "todo_list")):
            _, data = self.post_json("/api/chat", {"messages": [
                {"role": "user", "content": text}]})
            calls = data["message"].get("tool_calls") or []
            self.assertEqual([c["function"]["name"] for c in calls], [expected],
                             text)

    def test_chat_rejects_empty_messages(self):
        status, data = self.post_json("/api/chat", {"messages": []})
        self.assertEqual(status, 400)
        self.assertFalse(data["ok"])

    def test_pc_stats_tool(self):
        status, data = self.post_json("/api/tool",
                                      {"name": "pc.stats", "arguments": {}})
        self.assertEqual(status, 200)
        self.assertIn("cpu cores", data["result"])

    def test_unknown_tool_is_error_result_not_crash(self):
        status, data = self.post_json("/api/tool",
                                      {"name": "shell.exec", "arguments": {}})
        self.assertEqual(status, 200)
        self.assertIn("unknown PC tool", data["result"])

    def test_web_fetch_blocks_private_hosts(self):
        for url in ("http://127.0.0.1:8765/", "http://192.168.1.1/",
                    "http://10.0.0.5/admin", "http://[::1]/",
                    "file:///etc/passwd"):
            _, data = self.post_json("/api/tool", {
                "name": "web.fetch", "arguments": {"url": url}})
            self.assertIn("error", data["result"], url)

    def test_file_list_and_read_inside_workspace(self):
        _, data = self.post_json("/api/tool",
                                 {"name": "file.list", "arguments": {}})
        self.assertIn("hello.txt", data["result"])
        _, data = self.post_json("/api/tool", {
            "name": "file.read", "arguments": {"path": "hello.txt"}})
        self.assertIn("hello from the workspace", data["result"])

    def test_file_read_traversal_blocked(self):
        for path in ("../secret.txt", "../../etc/passwd", "/etc/passwd"):
            _, data = self.post_json("/api/tool", {
                "name": "file.read", "arguments": {"path": path}})
            self.assertIn("error", data["result"], path)
            self.assertNotIn("outside the sandbox", data["result"], path)


class TokenTests(CompanionCase):
    env_extra = {"KAICLAW_TOKEN": "test-token-123"}

    def test_api_requires_token_when_set(self):
        status, _, _ = self.request("GET", "/api/status")
        self.assertEqual(status, 401)
        status, data = self.post_json("/api/chat", {"messages": [
            {"role": "user", "content": "hi"}]})
        self.assertEqual(status, 401)
        status, _, body = self.request(
            "GET", "/api/status",
            headers={"X-KaiClaw-Token": "test-token-123"})
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])


class CloudflarePresetTests(unittest.TestCase):
    def test_preset_builds_base_url_and_defaults(self):
        config = companion.Config({
            "KAICLAW_PROVIDER": "cloudflare",
            "CLOUDFLARE_ACCOUNT_ID": "acct123",
            "CLOUDFLARE_API_TOKEN": "token-xyz",
        })
        self.assertEqual(config.mode, "live")
        self.assertEqual(
            config.base_url,
            "https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1")
        self.assertEqual(config.model, "@cf/openai/gpt-oss-20b")
        self.assertEqual(config.reasoning_effort, "low")

    def test_preset_respects_overrides_and_effort_off(self):
        config = companion.Config({
            "KAICLAW_PROVIDER": "cloudflare",
            "CLOUDFLARE_ACCOUNT_ID": "acct123",
            "KAICLAW_API_KEY": "token-xyz",
            "KAICLAW_MODEL": "@cf/openai/gpt-oss-120b",
            "KAICLAW_REASONING_EFFORT": "off",
        })
        self.assertEqual(config.model, "@cf/openai/gpt-oss-120b")
        self.assertEqual(config.reasoning_effort, "")

    def test_live_chat_sends_tools_and_effort_to_upstream(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        seen = {}

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                seen["path"] = self.path
                seen["auth"] = self.headers.get("Authorization")
                seen["body"] = json.loads(
                    self.rfile.read(int(self.headers["Content-Length"])))
                reply = json.dumps({"choices": [{"message": {
                    "role": "assistant", "content": "",
                    "tool_calls": [{"id": "call_1", "type": "function",
                                    "function": {"name": "todo_add",
                                                 "arguments": '{"text": "milk"}'}}],
                }}], "usage": {"prompt_tokens": 10, "completion_tokens": 5},
                    "neurons": 1.23}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

        stub = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        try:
            config = companion.Config({
                "KAICLAW_PROVIDER": "cloudflare",
                "CLOUDFLARE_ACCOUNT_ID": "acct123",
                "KAICLAW_API_KEY": "token-xyz",
                "KAICLAW_BASE_URL": "http://127.0.0.1:%d/v1" % stub.server_address[1],
            })
            out = companion.live_chat(
                config,
                [{"role": "user", "content": "add todo: milk"}],
                [{"type": "function", "function": {"name": "todo_add"}}])
        finally:
            stub.shutdown()
            stub.server_close()
        self.assertEqual(seen["path"], "/v1/chat/completions")
        self.assertEqual(seen["auth"], "Bearer token-xyz")
        self.assertEqual(seen["body"]["model"], "@cf/openai/gpt-oss-20b")
        self.assertEqual(seen["body"]["reasoning_effort"], "low")
        self.assertEqual(seen["body"]["tool_choice"], "auto")
        self.assertEqual(out["tool_calls"][0]["function"]["name"], "todo_add")


if __name__ == "__main__":
    unittest.main()
