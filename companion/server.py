#!/usr/bin/env python3
"""KaiClaw companion: tiny LAN model gateway + PC-side tools (stdlib only).

The KaiClaw phone app runs the agent loop on the phone. This companion only:
  * holds the model API key (env var, never sent to the phone, never logged),
  * proxies chat requests to any OpenAI-compatible /chat/completions endpoint,
  * runs the PC-side tools (pc.stats, web.fetch, file.list, file.read),
  * or, with no API key configured, answers as a deterministic mock model so
    the whole loop is demoable/testable with zero keys and zero spend.

Run:  python3 companion/server.py
Env:  KAICLAW_API_KEY    model API key (unset = mock mode)
      KAICLAW_PROVIDER   "cloudflare" for the Workers AI preset (below)
      CLOUDFLARE_ACCOUNT_ID  with KAICLAW_PROVIDER=cloudflare, builds the
                         base URL; KAICLAW_API_KEY is then the Workers AI
                         API token and the model defaults to
                         @cf/openai/gpt-oss-20b (function calling, free
                         plan). CLOUDFLARE_API_TOKEN works as the key too.
      KAICLAW_BASE_URL   default https://api.openai.com/v1
      KAICLAW_MODEL      default gpt-4o-mini (mock mode reports "mock-1")
      KAICLAW_REASONING_EFFORT  low|medium|high|off; defaults to "low"
                         for gpt-oss on Cloudflare (reasoning tokens burn
                         the free neuron allowance), unset otherwise
      KAICLAW_TOKEN      optional pairing token; phone must send it as
                         X-KaiClaw-Token when set (off by default)
      KAICLAW_WORKSPACE  folder file.list/file.read are sandboxed to
                         (default ~/kaiclaw-workspace)
      KAICLAW_PORT       default 8765 (F90M Deck uses 8080; they can coexist)
      KAICLAW_HOST       default 0.0.0.0

There is deliberately NO shell/exec tool. Trusted LAN only: anyone on your
Wi-Fi can use the companion (and spend your API key in live mode) unless you
set KAICLAW_TOKEN.
"""

from __future__ import annotations

import html
import ipaddress
import json
import os
import platform
import re
import socket
import sys
import time
import urllib.error
import urllib.request
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

MAX_BODY = 256 * 1024
FETCH_CAP = 64 * 1024
FILE_CAP = 32 * 1024
UPSTREAM_TIMEOUT = 60
FETCH_TIMEOUT = 10
MOCK_MODEL = "mock-1"


class Config:
    def __init__(self, env=None):
        env = os.environ if env is None else env
        self.provider = (env.get("KAICLAW_PROVIDER") or "").strip().lower()
        self.api_key = (env.get("KAICLAW_API_KEY") or "").strip()
        base_url = (env.get("KAICLAW_BASE_URL") or "").strip()
        model = (env.get("KAICLAW_MODEL") or "").strip()
        if self.provider == "cloudflare":
            if not self.api_key:
                self.api_key = (env.get("CLOUDFLARE_API_TOKEN") or "").strip()
            account_id = (env.get("CLOUDFLARE_ACCOUNT_ID") or "").strip()
            if not base_url and account_id:
                base_url = ("https://api.cloudflare.com/client/v4/accounts/"
                            + account_id + "/ai/v1")
            if not model:
                model = "@cf/openai/gpt-oss-20b"
        self.base_url = (base_url or "https://api.openai.com/v1").rstrip("/")
        self.model = model or "gpt-4o-mini"
        effort = (env.get("KAICLAW_REASONING_EFFORT") or "").strip().lower()
        if not effort and self.provider == "cloudflare" and "gpt-oss" in self.model:
            effort = "low"
        self.reasoning_effort = "" if effort == "off" else effort
        self.token = (env.get("KAICLAW_TOKEN") or "").strip()
        ws = (env.get("KAICLAW_WORKSPACE") or "").strip()
        self.workspace = Path(ws).expanduser() if ws else Path.home() / "kaiclaw-workspace"
        self.port = int(env.get("KAICLAW_PORT") or 8765)
        self.host = (env.get("KAICLAW_HOST") or "0.0.0.0").strip()

    @property
    def mode(self):
        return "live" if self.api_key else "mock"

    @property
    def display_model(self):
        return self.model if self.api_key else MOCK_MODEL


# --------------------------------------------------------------------------
# Mock model: deterministic, still exercises the full tool loop.
# Tool names use underscores (todo_add) because OpenAI-compatible function
# names may not contain dots; the phone maps them back to todo.add etc.
# --------------------------------------------------------------------------

def _tool_call(name, arguments):
    return {
        "id": "call_mock_%d" % int(time.time() * 1000 % 100000000),
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


def _extract_after(text, patterns):
    for pat in patterns:
        m = re.search(pat, text, re.I | re.S)
        if m:
            return m.group(1).strip(" .")
    return ""


def mock_chat(messages):
    """Return an assistant message dict {role, content, tool_calls?}."""
    if messages and messages[-1].get("role") == "tool":
        result = str(messages[-1].get("content") or "").strip()
        if len(result) > 300:
            result = result[:300] + "..."
        return {"role": "assistant",
                "content": "[mock] Done. Tool said: " + (result or "(empty)")}

    user_text = ""
    for msg in reversed(messages):
        if msg.get("role") == "user":
            user_text = str(msg.get("content") or "")
            break
    low = user_text.lower()

    def call(name, args):
        return {"role": "assistant", "content": "", "tool_calls": [_tool_call(name, args)]}

    if re.search(r"\b(list|show|what).*\b(todo|task)s?\b", low) or low.strip() in ("todos", "tasks"):
        return call("todo_list", {})
    if "todo" in low or "remind me" in low:
        text = _extract_after(user_text, [
            r"todo\s*[:\-]\s*(.+)", r"add (?:a )?todo (?:to )?(.+)",
            r"remind me to (.+)", r"todo (.+)"])
        if text:
            return call("todo_add", {"text": text})
    if re.search(r"\b(list|show).*\bnotes?\b", low):
        return call("note_list", {})
    if "note" in low:
        text = _extract_after(user_text, [
            r"note\s*[:\-]\s*(.+)", r"add (?:a )?note (?:that )?(.+)", r"note (.+)"])
        if text:
            return call("note_add", {"text": text})
    if re.search(r"\bremember\b", low):
        text = _extract_after(user_text, [r"remember (?:that )?(.+)"])
        if text:
            return call("memory_set", {"key": "note", "value": text})
    if re.search(r"\b(battery|charge)\b", low):
        return call("battery", {})
    if re.search(r"\b(pc|computer|laptop) (stats|status)\b", low) or "pc stats" in low:
        return call("pc_stats", {})
    expr = _extract_after(user_text, [
        r"(?:calc|calculate|compute|what is|what's)\s+([0-9][0-9\s\.\+\-\*/%\(\)\^]*[0-9\)])"])
    if expr or re.fullmatch(r"[0-9][0-9\s\.\+\-\*/%\(\)\^]*[0-9\)]\??", user_text.strip()):
        return call("calc", {"expression": expr or user_text.strip().rstrip("?")})
    if re.search(r"\b(time|clock|date|day is it)\b", low):
        return call("clock_now", {})
    return {"role": "assistant", "content":
            "[mock] KaiClaw mock model here - no API key is configured on the "
            "companion, so I cannot really think yet. The agent loop still "
            "works: try \"add todo: buy milk\", \"note: wifi password is on "
            "the fridge\", \"what time is it\", \"calc 12*8+3\", \"battery\" "
            "or \"pc stats\". Set KAICLAW_API_KEY on the companion for a "
            "real model."}


# --------------------------------------------------------------------------
# Live model proxy (OpenAI-compatible)
# --------------------------------------------------------------------------

class UpstreamError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def live_chat(config, messages, tools):
    payload = {"model": config.model, "messages": messages}
    if getattr(config, "reasoning_effort", ""):
        payload["reasoning_effort"] = config.reasoning_effort
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    req = urllib.request.Request(
        config.base_url + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json",
                 "Authorization": "Bearer " + config.api_key},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read(500).decode("utf-8", "replace")
        except Exception:
            pass
        raise UpstreamError(502, "model endpoint HTTP %d: %s" % (exc.code, detail[:300]))
    except (urllib.error.URLError, socket.timeout, TimeoutError) as exc:
        raise UpstreamError(504, "model endpoint unreachable: %s" % exc)
    except (ValueError, UnicodeDecodeError):
        raise UpstreamError(502, "model endpoint returned invalid JSON")
    try:
        message = data["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        raise UpstreamError(502, "model endpoint response had no choices[0].message")
    out = {"role": "assistant", "content": message.get("content") or ""}
    if message.get("tool_calls"):
        out["tool_calls"] = message["tool_calls"]
    return out


# --------------------------------------------------------------------------
# PC-side tools
# --------------------------------------------------------------------------

def tool_pc_stats(_args, _config):
    lines = []
    lines.append("host: %s (%s)" % (socket.gethostname(), platform.system()))
    lines.append("cpu cores: %s" % (os.cpu_count() or "?"))
    try:
        load = os.getloadavg()
        lines.append("load avg: %.2f %.2f %.2f" % load)
    except (OSError, AttributeError):
        pass
    try:
        mem = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            parts = line.split(":")
            if len(parts) == 2:
                mem[parts[0].strip()] = parts[1].strip()
        if "MemTotal" in mem:
            lines.append("ram total: %s" % mem["MemTotal"])
        if "MemAvailable" in mem:
            lines.append("ram available: %s" % mem["MemAvailable"])
    except OSError:
        pass
    try:
        up = float(Path("/proc/uptime").read_text().split()[0])
        lines.append("uptime: %dh %dm" % (int(up) // 3600, (int(up) % 3600) // 60))
    except (OSError, ValueError, IndexError):
        pass
    return "\n".join(lines)


def _host_is_public(hostname):
    """True only if every resolved address is a public IP (SSRF guard)."""
    try:
        infos = socket.getaddrinfo(hostname, None)
    except (socket.gaierror, UnicodeError):
        return False
    if not infos:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_reserved or ip.is_multicast or ip.is_unspecified):
            return False
    return True


class _TextExtractor(HTMLParser):
    def __init__(self):
        HTMLParser.__init__(self, convert_charrefs=True)
        self.parts = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript"):
            self._skip += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript") and self._skip:
            self._skip -= 1

    def handle_data(self, data):
        if not self._skip and data.strip():
            self.parts.append(data.strip())


class _GuardedRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parts = urlsplit(newurl)
        if parts.scheme not in ("http", "https") or not _host_is_public(parts.hostname or ""):
            raise urllib.error.URLError("redirect to non-public host blocked")
        return urllib.request.HTTPRedirectHandler.redirect_request(
            self, req, fp, code, msg, headers, newurl)


def tool_web_fetch(args, _config):
    url = str(args.get("url") or "").strip()
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return "error: web.fetch needs an http(s) URL"
    if not _host_is_public(parts.hostname):
        return "error: web.fetch blocked - host is private/loopback/link-local or unresolvable"
    req = urllib.request.Request(url, headers={"User-Agent": "KaiClaw/0.1"})
    opener = urllib.request.build_opener(_GuardedRedirect())
    try:
        with opener.open(req, timeout=FETCH_TIMEOUT) as resp:
            raw = resp.read(FETCH_CAP + 1)
            ctype = resp.headers.get_content_type()
    except Exception as exc:  # network errors become tool results, not crashes
        return "error: fetch failed: %s" % exc
    truncated = len(raw) > FETCH_CAP
    text = raw[:FETCH_CAP].decode("utf-8", "replace")
    if "html" in ctype or "<html" in text[:500].lower():
        parser = _TextExtractor()
        try:
            parser.feed(text)
            text = "\n".join(parser.parts)
        except Exception:
            pass
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if truncated:
        text += "\n[...truncated at 64KB]"
    return text or "(empty page)"


def _sandbox_path(config, rel):
    base = config.workspace.resolve()
    target = (base / str(rel or ".")).resolve()
    if target != base and base not in target.parents:
        return None
    return target


def tool_file_list(args, config):
    target = _sandbox_path(config, args.get("path") or ".")
    if target is None:
        return "error: path escapes the companion workspace"
    if not target.exists():
        return "error: no such path in workspace: %s" % (args.get("path") or ".")
    if target.is_file():
        return "%s (%d bytes)" % (target.name, target.stat().st_size)
    entries = []
    for child in sorted(target.iterdir(), key=lambda p: p.name.lower())[:100]:
        entries.append(child.name + ("/" if child.is_dir() else " (%d B)" % child.stat().st_size))
    return "\n".join(entries) if entries else "(empty folder)"


def tool_file_read(args, config):
    target = _sandbox_path(config, args.get("path") or "")
    if target is None:
        return "error: path escapes the companion workspace"
    if not target.is_file():
        return "error: no such file in workspace: %s" % (args.get("path") or "")
    data = target.read_bytes()[:FILE_CAP]
    text = data.decode("utf-8", "replace")
    if target.stat().st_size > FILE_CAP:
        text += "\n[...truncated at 32KB]"
    return text


PC_TOOLS = {
    "pc.stats": tool_pc_stats,
    "web.fetch": tool_web_fetch,
    "file.list": tool_file_list,
    "file.read": tool_file_read,
}


def run_pc_tool(name, args, config):
    fn = PC_TOOLS.get(name)
    if fn is None:
        return "error: unknown PC tool %s (available: %s)" % (name, ", ".join(sorted(PC_TOOLS)))
    return fn(args if isinstance(args, dict) else {}, config)


# --------------------------------------------------------------------------
# HTTP server
# --------------------------------------------------------------------------

def lan_ips():
    ips = []
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        ips.append(sock.getsockname()[0])
        sock.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except socket.gaierror:
        pass
    return ips


def setup_page(config):
    urls = "".join(
        "<li><code>http://%s:%d</code></li>" % (html.escape(ip), config.port)
        for ip in lan_ips()) or "<li>(no LAN IP found - check Wi-Fi)</li>"
    return """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>KaiClaw companion</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:sans-serif;max-width:640px;margin:2em auto;padding:0 1em;
background:#0d0f12;color:#f2f2f2}code{background:#1c2026;padding:2px 6px;border-radius:4px}
.accent{color:#ff7a1a}</style></head><body>
<h1><span class="accent">KaiClaw</span> companion</h1>
<p>Status: <b>running</b> &middot; mode: <b>%s</b> &middot; model: <b>%s</b>
&middot; pairing token: <b>%s</b></p>
<p>Type one of these into KaiClaw &rarr; Settings &rarr; Companion URL on the phone
(phone and PC on the same Wi-Fi):</p>
<ul>%s</ul>
<h2>Real model (optional)</h2>
<p>With no API key the companion runs a deterministic <b>mock model</b> that
still exercises the full agent/tool loop. For a real model, restart with:</p>
<pre>KAICLAW_API_KEY=sk-... KAICLAW_MODEL=gpt-4o-mini python3 companion/server.py</pre>
<p>Any OpenAI-compatible endpoint works: set <code>KAICLAW_BASE_URL</code>
(e.g. a local Ollama/LM Studio server). The key stays on this PC; it is never
sent to the phone or shown here.</p>
<h2>Safety</h2>
<p>Trusted LAN only. Anyone on your Wi-Fi can use this companion (and spend
your API key in live mode) unless you set <code>KAICLAW_TOKEN</code> and enter
the same token in the phone's Settings. There is no shell/exec tool.
<code>file.list</code>/<code>file.read</code> are sandboxed to
<code>%s</code>.</p>
</body></html>""" % (
        config.mode, html.escape(config.display_model),
        "on" if config.token else "off", urls,
        html.escape(str(config.workspace)))


class Handler(BaseHTTPRequestHandler):
    server_version = "KaiClawCompanion/0.1"
    protocol_version = "HTTP/1.1"

    @property
    def config(self):
        return self.server.config

    def log_message(self, fmt, *args):  # keep console quiet, no key leakage risk
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def _send(self, status, body, content_type="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-KaiClaw-Token")
        self.send_header("Access-Control-Max-Age", "86400")
        if self.headers.get("Access-Control-Request-Private-Network", "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _token_ok(self):
        if not self.config.token:
            return True
        return self.headers.get("X-KaiClaw-Token", "") == self.config.token

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            raise ValueError("body too large")
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self):
        self._send(204, b"")

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/":
            self._send(200, setup_page(self.config), "text/html; charset=utf-8")
        elif path == "/api/status":
            if not self._token_ok():
                self._send(401, {"ok": False, "error": "bad or missing X-KaiClaw-Token"})
                return
            self._send(200, {"ok": True, "mode": self.config.mode,
                             "model": self.config.display_model,
                             "provider": self.config.provider or "custom",
                             "version": "0.1.0"})
        else:
            self._send(404, {"ok": False, "error": "not found: %s" % path})

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ("/api/chat", "/api/tool"):
            self._send(404, {"ok": False, "error": "not found: %s" % path})
            return
        if not self._token_ok():
            self._send(401, {"ok": False, "error": "bad or missing X-KaiClaw-Token"})
            return
        try:
            payload = self._read_json()
        except (ValueError, UnicodeDecodeError):
            self._send(400, {"ok": False, "error": "invalid JSON body"})
            return
        if path == "/api/chat":
            messages = payload.get("messages")
            if not isinstance(messages, list) or not messages:
                self._send(400, {"ok": False, "error": "messages must be a non-empty list"})
                return
            try:
                if self.config.mode == "mock":
                    message = mock_chat(messages)
                else:
                    message = live_chat(self.config, messages, payload.get("tools"))
            except UpstreamError as exc:
                self._send(exc.status, {"ok": False, "error": exc.message})
                return
            self._send(200, {"ok": True, "mode": self.config.mode,
                             "model": self.config.display_model, "message": message})
        else:  # /api/tool
            name = str(payload.get("name") or "").replace("_", ".", 1)
            result = run_pc_tool(name, payload.get("arguments") or {}, self.config)
            self._send(200, {"ok": True, "result": result})


def make_server(config, host=None, port=None):
    server = ThreadingHTTPServer(
        (host if host is not None else config.host,
         port if port is not None else config.port), Handler)
    server.config = config
    server.daemon_threads = True
    return server


def main():
    config = Config()
    try:
        config.workspace.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    server = make_server(config)
    print("KaiClaw companion 0.1.0 - mode: %s, model: %s, token: %s"
          % (config.mode, config.display_model, "on" if config.token else "off"))
    print("Setup page:  http://127.0.0.1:%d/" % config.port)
    for ip in lan_ips():
        print("Phone URL:   http://%s:%d   <- type this in KaiClaw Settings" % (ip, config.port))
    if config.mode == "mock":
        print("No KAICLAW_API_KEY set: running the deterministic mock model "
              "(full tool loop, zero spend).")
    print("Trusted LAN only. Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
