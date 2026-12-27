"""Static checks for the packaged KaiClaw app and dist zips (stdlib only)."""
from __future__ import annotations

import io
import json
import re
import shutil
import struct
import subprocess
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "kaiclaw"
ZIP_PATH = ROOT / "dist" / "kaiclaw.zip"
WRAP_PATH = ROOT / "dist" / "kaiclaw-gerdapkg.zip"
APP_ORIGIN = "app://kaiclaw.local/manifest.webapp"
EXPECTED = {
    "manifest.webapp", "index.html", "css/app.css", "js/app.js",
    "icons/icon-56.png", "icons/icon-84.png", "icons/icon-112.png",
}


def png_size(path: Path):
    data = path.read_bytes()[:24]
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path} is not a PNG"
    return struct.unpack(">II", data[16:24])


class SourceTreeTests(unittest.TestCase):
    def test_required_files_exist(self):
        for rel in EXPECTED:
            self.assertTrue((APP / rel).is_file(), rel)
        for rel in ("companion/server.py", "scripts/package.sh", "README.md",
                    "LICENSE", "llms.txt", "tests/test_companion.py",
                    "kaiclaw.example.json"):
            self.assertTrue((ROOT / rel).is_file(), rel)

    def test_no_junk_files_in_app(self):
        names = [p.name for p in APP.rglob("*")]
        for junk in (".DS_Store", "Thumbs.db", "desktop.ini"):
            self.assertNotIn(junk, names)
        self.assertFalse([n for n in names if n.endswith("~")])

    def test_manifest(self):
        manifest = json.loads((APP / "manifest.webapp").read_text("utf-8"))
        self.assertEqual(manifest["name"], "KaiClaw")
        self.assertLessEqual(len(manifest["name"]), 8)
        self.assertEqual(manifest["version"], "0.4.0")
        # Privileged so systemXHR/mozSystem can call Cloudflare directly.
        self.assertEqual(manifest["type"], "privileged")
        self.assertEqual(manifest["launch_path"], "/index.html")
        self.assertEqual(manifest["developer"]["name"], "Darshan")
        self.assertIs(manifest.get("cursor"), False)
        for size in ("56", "84", "112"):
            icon_path = APP / manifest["icons"][size].lstrip("/")
            self.assertTrue(icon_path.is_file(), size)
            self.assertEqual(png_size(icon_path), (int(size), int(size)))
        perms = manifest.get("permissions") or {}
        self.assertEqual(set(perms), {"systemXHR", "device-storage:sdcard",
                                      "audio-capture", "speech-recognition",
                                      "alarms", "camera", "video-capture"})
        self.assertEqual(manifest.get("messages"),
                         [{"alarm": "/index.html"}])
        self.assertIn("scheduled", perms["alarms"]["description"])
        self.assertIn("photo", perms["camera"]["description"])
        self.assertIn("viewfinder", perms["video-capture"]["description"])
        self.assertIn("Cloudflare", perms["systemXHR"]["description"])
        sd = perms["device-storage:sdcard"]
        self.assertEqual(sd["access"], "readonly")
        self.assertIn("kaiclaw.json", sd["description"])
        self.assertIn("voice notes", perms["audio-capture"]["description"])
        self.assertIn("Dictate",
                      perms["speech-recognition"]["description"])

    def test_example_config_has_placeholders_only(self):
        data = json.loads((ROOT / "kaiclaw.example.json").read_text("utf-8"))
        self.assertIn("YOUR_", data["account_id"])
        self.assertIn("YOUR_", data["api_token"])
        self.assertEqual(data["model"], "@cf/openai/gpt-oss-20b")

    def test_index_html(self):
        html = (APP / "index.html").read_text("utf-8")
        self.assertIn('href="css/app.css"', html)
        self.assertIn('src="js/app.js"', html)
        self.assertIn('<meta name="viewport"', html)
        for el in ("history", "chat-input", "send-btn", "voice-btn",
                   "voice-status", "memory-list", "schedule-list",
                   "notes-status",
                   "todo-list", "note-list", "set-cf-account", "set-cf-token",
                   "set-model", "set-speak", "import-btn", "set-url",
                   "set-token", "set-soul", "save-btn", "status",
                   "soft-left"):
            self.assertIn('id="%s"' % el, html)
        self.assertNotRegex(html, r'(?:src|href)="https?://')
        self.assertNotIn("//cdn", html)
        # Token fields are masked; companion is labelled optional.
        self.assertRegex(html, r'id="set-cf-token" type="password"')
        self.assertIn("Companion URL (optional, PC tools)", html)
        self.assertIn("Import kaiclaw.json (internal / SD)", html)
        self.assertIn('id="import-status"', html)
        self.assertIn("Made by Darshan", html)
        self.assertIn("KaiClaw v0.4.0", html)
        self.assertIn("Schedules (Enter cancels)", html)
        self.assertIn("Camera: # key", html)
        self.assertIn("Credits", html)
        self.assertIn("deepseek-v4.1-flash-1017", html)
        self.assertIn(">Voice</button>", html)
        self.assertIn("Speak replies automatically", html)
        self.assertRegex(html, r'id="set-speak" type="checkbox"')
        # Privileged-app CSP: no inline script/style.
        self.assertNotIn("<style", html)
        self.assertNotRegex(html, r"\sstyle=")
        self.assertNotRegex(html, r"<script(?![^>]*\bsrc=)")

    def test_every_cached_element_id_exists_in_html(self):
        js = (APP / "js" / "app.js").read_text("utf-8")
        html = (APP / "index.html").read_text("utf-8")
        html_ids = set(re.findall(r'\bid="([^"]+)"', html))
        used_ids = set(re.findall(r"\bid\('([^']+)'\)", js))
        self.assertTrue(used_ids)
        self.assertEqual(sorted(used_ids - html_ids), [])

    def test_js_is_es5_safe(self):
        js = (APP / "js" / "app.js").read_text("utf-8")
        no_block = re.sub(r"/\*.*?\*/", "", js, flags=re.S)
        no_line = re.sub(r"(^|[^:])//[^\n]*", r"\1", no_block)
        code = re.sub(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"", "''", no_line)
        forbidden = {
            "let": r"\blet\s+[A-Za-z_$]",
            "const": r"\bconst\s+[A-Za-z_$]",
            "arrow function": r"=>",
            "template literal": r"`",
            "class keyword": r"\bclass\s+[A-Za-z_$]",
            "async": r"\basync\b",
            "await": r"\bawait\b",
            "fetch": r"\bfetch\s*\(",
            "Promise": r"\bPromise\b",
            "default parameter": r"function\s*[A-Za-z0-9_]*\s*\([^)]*=",
            "spread/rest": r"\.\.\.",
            "optional chaining": r"\?\.",
            "nullish coalescing": r"\?\?",
            "Object.assign": r"\bObject\.assign\b",
            "Array.from": r"\bArray\.from\b",
            "for..of": r"\bfor\s*\([^)]*\bof\b",
            "includes": r"\.includes\s*\(",
            "startsWith": r"\.startsWith\s*\(",
            "padStart": r"\.padStart\s*\(",
        }
        for label, pattern in forbidden.items():
            self.assertIsNone(re.search(pattern, code),
                              f"ES5-unsafe construct in app.js: {label}")
        self.assertIn("XMLHttpRequest", js)
        self.assertIn("'SoftLeft'", js)
        self.assertIn("'SoftRight'", js)
        for needle in ("/api/chat", "/api/tool", "/api/status", "MAX_STEPS",
                       "localStorage", "X-KaiClaw-Token", "mozSystem",
                       "api.cloudflare.com", "reasoning_effort",
                       "@cf/openai/gpt-oss-20b", "activeMode", "directChat",
                       "getDeviceStorage", "kaiclaw.json", "parseConfig",
                       "mozGetUserMedia", "MediaRecorder",
                       "webkitSpeechRecognition",
                       "@cf/openai/whisper-large-v3-turbo",
                       "@cf/deepgram/aura-2-en", "ai/run/",
                       "Voice note", "Transcribing",
                       "audio from earlier session unavailable",
                       "mozAlarms", "mozSetMessageHandler",
                       "kaiclawScheduleId", "schedule.add",
                       "schedule.list", "schedule.cancel",
                       "camera.look", "MozActivity",
                       "@cf/meta/llama-3.2-11b-vision-instruct",
                       "image_url", "photo from earlier session"):
            self.assertIn(needle, js, needle)

    def test_js_no_innerhtml_or_eval(self):
        js = (APP / "js" / "app.js").read_text("utf-8")
        self.assertNotIn("innerHTML", js)
        self.assertNotIn("document.write", js)
        self.assertNotIn("eval(", js)

    def test_css_is_gecko48_safe(self):
        css = (APP / "css" / "app.css").read_text("utf-8")
        stripped = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        self.assertNotRegex(stripped, r"display\s*:\s*grid")
        self.assertNotRegex(stripped, r"(^|[;{\s])gap\s*:")
        self.assertNotRegex(stripped, r"(^|[;{\s])inset\s*:")
        self.assertNotRegex(stripped, r"\bclamp\s*\(")
        self.assertNotIn("var(--", stripped)
        self.assertNotIn("@import", stripped)
        self.assertIn("max-width: 240px", stripped)
        self.assertIn("max-height: 320px", stripped)
        self.assertIn("-webkit-flex", stripped)

    def test_node_syntax_and_calc(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        result = subprocess.run([node, "--check", str(APP / "js" / "app.js")],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        probe = (
            "var c=require(%s).calcEval;"
            "var ok=c('12*8+3')===99&&c('(2+3)^2')===25&&c('-4/2')===-2"
            "&&c('10%%3')===1&&c('2+3*4')===14;"
            "try{c('1/0');ok=false}catch(e){}"
            "try{c('2;process.exit()');ok=false}catch(e){}"
            "try{c('');ok=false}catch(e){}"
            "process.exit(ok?0:1)" % json.dumps(str(APP / "js" / "app.js")))
        result = subprocess.run([node, "-e", probe],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_node_direct_mode_helpers(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        probe = (
            "var m=require(%s);var ok=true;"
            "function eq(a,b){if(a!==b){ok=false;console.error(a,'!==',b)}}"
            "eq(m.activeMode({cfAccount:'a',cfToken:'t',url:'http://x'}),'direct');"
            "eq(m.activeMode({cfAccount:'a',cfToken:'',url:'http://x'}),'companion');"
            "eq(m.activeMode({cfAccount:'',cfToken:'t',url:''}),'none');"
            "eq(m.activeMode({}),'none');"
            "eq(m.directUrl('acct123'),"
            "'https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/chat/completions');"
            "var p=m.directPayload({model:'@cf/openai/gpt-oss-20b'},"
            "[{role:'user',content:'ping'}],null);"
            "eq(p.model,'@cf/openai/gpt-oss-20b');eq(p.reasoning_effort,'low');"
            "if('tools' in p||'tool_choice' in p){ok=false}"
            "var tools=m.toolDefs(false);"
            "var p2=m.directPayload({model:'@cf/google/gemma-4-26b-a4b-it'},[],tools);"
            "if('reasoning_effort' in p2){ok=false}"
            "eq(p2.tool_choice,'auto');eq(p2.tools.length,14);"
            "var names=tools.map(function(t){return t.function.name});"
            "['pc_stats','web_fetch','file_list','file_read'].forEach("
            "function(n){if(names.indexOf(n)>=0){ok=false}});"
            "['schedule_add','schedule_list','schedule_cancel',"
            "'camera_look'].forEach("
            "function(n){if(names.indexOf(n)<0){ok=false}});"
            "eq(m.toolDefs(true).length,18);"
            "eq(m.modelShort('@cf/openai/gpt-oss-20b'),'gpt-oss-20b');"
            "eq(m.modelShort(''),'gpt-oss-20b');"
            "process.exit(ok?0:1)" % json.dumps(str(APP / "js" / "app.js")))
        result = subprocess.run([node, "-e", probe],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_node_parse_config(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        probe = (
            "var m=require(%s);var ok=true;"
            "function eq(a,b){if(a!==b){ok=false;console.error(a,'!==',b)}}"
            "var c=m.parseConfig(JSON.stringify({account_id:' acct ',"
            "api_token:'tok',model:'@cf/openai/gpt-oss-120b',"
            "companion_url:'http://192.168.1.10:8765'}));"
            "eq(c.cfAccount,'acct');eq(c.cfToken,'tok');"
            "eq(c.model,'@cf/openai/gpt-oss-120b');"
            "eq(c.url,'http://192.168.1.10:8765');"
            "var c2=m.parseConfig(JSON.stringify({accountId:'a2',"
            "apiToken:'t2'}));"
            "eq(c2.cfAccount,'a2');eq(c2.cfToken,'t2');eq(c2.model,'');"
            "var c3=m.parseConfig(JSON.stringify("
            "{companionUrl:'http://x:8765'}));"
            "eq(c3.url,'http://x:8765');"
            "['not json','{}','[]',"
            "JSON.stringify({account_id:'only'})].forEach(function(bad){"
            "try{m.parseConfig(bad);ok=false}catch(e){}});"
            "process.exit(ok?0:1)" % json.dumps(str(APP / "js" / "app.js")))
        result = subprocess.run([node, "-e", probe],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_node_voice_helpers(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        probe = (
            "var m=require(%s);var ok=true;"
            "function eq(a,b){if(a!==b){ok=false;console.error(a,'!==',b)}}"
            "eq(m.base64EncodeBytes([]),'');"
            "eq(m.base64EncodeBytes([104,105]),'aGk=');"
            "eq(m.base64EncodeBytes([104]),'aA==');"
            "var bytes=[];for(var i=0;i<10000;i++){bytes.push((i*37)%%256)}"
            "var b64=m.base64EncodeBytes(bytes);"
            "eq(b64,Buffer.from(bytes).toString('base64'));"
            "eq(JSON.stringify(m.base64DecodeBytes(b64)),"
            "JSON.stringify(bytes));"
            "eq(m.base64DecodeBytes('').length,0);"
            "eq(JSON.stringify(m.base64DecodeBytes('aGk=')),'[104,105]');"
            "eq(m.formatDuration(0),'0:00');eq(m.formatDuration(7),'0:07');"
            "eq(m.formatDuration(65),'1:05');eq(m.formatDuration(600),'10:00');"
            "eq(m.speakableText('**Done!** See https://example.com/x and '"
            "+'[notes](http://y) #tag'),'Done! See link and notes tag');"
            "var sp=m.speakableText('tool trace follows\\n'"
            "+'\\u2699 todo.add done\\nReal reply.');"
            "eq(sp,'tool trace follows Real reply.');"
            "var long='';for(var j=0;j<120;j++){long+='word'+j+' '}"
            "var capped=m.speakableText(long);"
            "if(capped.length>400){ok=false;console.error('cap',capped.length)}"
            "if(capped.indexOf('Full reply is on screen.')<0){ok=false}"
            "eq(m.nativeRunUrl('acct123','@cf/openai/whisper-large-v3-turbo'),"
            "'https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/'"
            "+'@cf/openai/whisper-large-v3-turbo');"
            "eq(JSON.stringify(m.whisperPayload('QUJD')),"
            "JSON.stringify({audio:'QUJD'}));"
            "eq(JSON.stringify(m.auraPayload('**Hi** there')),"
            "JSON.stringify({text:'Hi there',speaker:'luna'}));"
            "process.exit(ok?0:1)" % json.dumps(str(APP / "js" / "app.js")))
        result = subprocess.run([node, "-e", probe],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


    def test_node_schedule_and_vision_helpers(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        probe = (
            "var m=require(%s);var ok=true;"
            "function eq(a,b){if(a!==b){ok=false;console.error(a,'!==',b)}}"
            # fixed local now: 2026-12-27 06:00
            "var now=new Date(2026,11,27,6,0,0).getTime();"
            "var w=m.parseScheduleWhen({in_minutes:20},now);"
            "eq(w.at,now+20*60000);eq(w.repeat,'none');"
            "var w2=m.parseScheduleWhen({at_iso:'2026-12-27T07:30'},now);"
            "eq(w2.at,new Date(2026,11,27,7,30,0).getTime());"
            # daily time already past today rolls to tomorrow
            "var w3=m.parseScheduleWhen({at_iso:'2026-12-27T05:00',"
            "repeat:'daily'},now);"
            "eq(w3.at,new Date(2026,11,28,5,0,0).getTime());"
            "eq(w3.repeat,'daily');"
            "var w4=m.parseScheduleWhen({in_minutes:90,repeat:'hourly'},now);"
            "eq(w4.repeat,'hourly');"
            "[{},{in_minutes:0},{in_minutes:-5},{at_iso:'junk'},"
            "{at_iso:'2026-12-27T05:00'},"
            "{in_minutes:5,repeat:'weekly'}].forEach(function(bad){"
            "try{m.parseScheduleWhen(bad,now);ok=false;"
            "console.error('accepted',JSON.stringify(bad))}catch(e){}});"
            # nextOccurrence
            "eq(m.nextOccurrence(now,'none',now),now);"
            "eq(m.nextOccurrence(new Date(2026,11,27,7,0).getTime(),"
            "'daily',new Date(2026,11,29,8,0).getTime()),"
            "new Date(2026,11,30,7,0).getTime());"
            "eq(m.nextOccurrence(new Date(2026,11,27,6,0).getTime(),"
            "'hourly',new Date(2026,11,27,8,30).getTime()),"
            "new Date(2026,11,27,9,0).getTime());"
            # formatScheduleTime
            "eq(m.formatScheduleTime(new Date(2026,11,27,19,5).getTime(),now),"
            "'today 19:05');"
            "eq(m.formatScheduleTime(new Date(2026,11,28,7,0).getTime(),now),"
            "'tomorrow 07:00');"
            "eq(m.formatScheduleTime(new Date(2027,0,3,9,30).getTime(),now),"
            "'3 Jan 2027 09:30');"
            # vision payload shape
            "var vp=m.visionPayload('What is this?',"
            "'data:image/jpeg;base64,QUJD');"
            "eq(vp.model,'@cf/meta/llama-3.2-11b-vision-instruct');"
            "eq(vp.messages[0].content[0].type,'text');"
            "eq(vp.messages[0].content[0].text,'What is this?');"
            "eq(vp.messages[0].content[1].type,'image_url');"
            "eq(vp.messages[0].content[1].image_url.url,"
            "'data:image/jpeg;base64,QUJD');"
            "eq(m.visionPayload('','data:x').messages[0].content[0].text,"
            "'Describe what you see briefly.');"
            "process.exit(ok?0:1)" % json.dumps(str(APP / "js" / "app.js")))
        result = subprocess.run([node, "-e", probe],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_readme_covers_required_topics(self):
        readme = (ROOT / "README.md").read_text("utf-8")
        for needle in ("manifest.webapp", "kaiclaw-gerdapkg.zip", "GerdaPKG",
                       "WebIDE", "mock", "KAICLAW_API_KEY", "KAICLAW_TOKEN",
                       "8765", "Trusted LAN", "no shell", "PicoClaw",
                       "bash scripts/package.sh",
                       "python3 -m unittest discover -s tests -v",
                       "todo.add", "pc.stats", "web.fetch", "SoftLeft",
                       "privileged", "systemXHR", "mozSystem",
                       "Cloudflare Account ID", "direct mode",
                       "@cf/openai/gpt-oss-20b", "localStorage",
                       "kaiclaw.example.json", "kaiclaw.json",
                       "deepseek-v4.1-flash-1017", "Workers Paid",
                       "device-storage:sdcard", "voice note",
                       "whisper-large-v3-turbo", "aura-2-en",
                       "audio-capture", "speech-recognition",
                       "Speak replies automatically",
                       "session only", "schedule", "camera",
                       "alarms", "llama-3.2-11b-vision-instruct",
                       "remind me in 20 minutes"):
            self.assertIn(needle, readme, needle)


class PackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        result = subprocess.run(["bash", str(ROOT / "scripts" / "package.sh")],
                                capture_output=True, text=True, cwd=str(ROOT))
        if result.returncode != 0:
            raise AssertionError("package.sh failed:\n%s\n%s"
                                 % (result.stdout, result.stderr))

    def test_zip_layout_and_freshness(self):
        with zipfile.ZipFile(ZIP_PATH) as zf:
            self.assertIsNone(zf.testzip())
            names = zf.namelist()
            self.assertIn("manifest.webapp", names)
            self.assertFalse(any(n.startswith("kaiclaw/") for n in names))
            self.assertTrue(EXPECTED.issubset(set(names)), EXPECTED - set(names))
            for n in names:
                self.assertNotIn(".DS_Store", n)
                self.assertNotIn("companion", n.split("/"))
            for rel in EXPECTED:
                self.assertEqual(zf.read(rel), (APP / rel).read_bytes(), rel)

    def test_gerdapkg_wrapper_is_omnisd_layout(self):
        with zipfile.ZipFile(WRAP_PATH) as zw:
            self.assertIsNone(zw.testzip())
            self.assertEqual(sorted(zw.namelist()),
                             ["application.zip", "metadata.json", "update.webapp"])
            meta = json.loads(zw.read("metadata.json").decode("utf-8"))
            self.assertEqual(meta, {"version": 1, "manifestURL": APP_ORIGIN})
            self.assertEqual(zw.read("update.webapp"), b"")
            self.assertEqual(zw.read("application.zip"), ZIP_PATH.read_bytes())
            app_bytes = zw.read("application.zip")
        with zipfile.ZipFile(io.BytesIO(app_bytes)) as za:
            self.assertIn("manifest.webapp", za.namelist())
            for forbidden in ("metadata.json", "update.webapp", "application.zip"):
                self.assertNotIn(forbidden, za.namelist())

    def test_rebuild_is_fresh_no_leftovers(self):
        with zipfile.ZipFile(ZIP_PATH) as zf:
            first = zf.namelist()
        again = subprocess.run(["bash", str(ROOT / "scripts" / "package.sh")],
                               capture_output=True, text=True, cwd=str(ROOT))
        self.assertEqual(again.returncode, 0, again.stderr)
        with zipfile.ZipFile(ZIP_PATH) as zf:
            self.assertEqual(zf.namelist(), first)
        leftovers = [p.name for p in (ROOT / "dist").iterdir()
                     if p.name.startswith(".") or p.name.endswith(".tmp")]
        self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
