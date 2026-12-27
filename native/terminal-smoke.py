#!/usr/bin/env python3
"""Smoke-test the built Ultracode client in a POSIX PTY (macOS or Linux).

    python3 native/terminal-smoke.py /bundle/bin/codex /bundle/bin/codex-workflow
    python3 native/terminal-smoke.py ./codex ./codex-workflow --node /bundle/runtime/bin/node

Pass the runnable workflow launcher, with its installed runtime and assets in place.
By default the private Node executable is expected alongside that launcher.
Python 3.9+ and its standard library suffice for the test harness.
"""

import argparse
import codecs
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata


ESC = "\x1b"
ENTER = "\r"
LEFT = ESC + "[D"
RIGHT = ESC + "[C"
DOWN = ESC + "[B"
TAB = "\t"
DASHBOARD = r"No workflows yet"
EFFORT = r"Reasoning level for"
CHAT_PROMPT = r"(?m)^[ \t]*›(?:[ \t]|$)"
SEQUENCE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[^][\x1b])")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class Screen:
    """Track text and cursor position for the xterm sequences these clients use."""

    def __init__(self, rows, columns, reply):
        self.rows, self.columns = rows, columns
        self.reply = reply
        self.lines = self.blank()
        self.row = self.column = 0
        self.saved = (0, 0)
        self.primary = None
        self.pending = ""

    def blank(self):
        return [[" "] * self.columns for _ in range(self.rows)]

    def resize(self, rows, columns):
        self.rows, self.columns = rows, columns
        self.lines = self.blank()
        self.row = self.column = 0
        if self.primary is not None:
            self.primary = (self.blank(), 0, 0)

    def text(self):
        return "\n".join("".join(line).rstrip() for line in self.lines)

    def newline(self):
        if self.row < self.rows - 1:
            self.row += 1
        else:
            self.lines.pop(0)
            self.lines.append([" "] * self.columns)

    def feed(self, chunk):
        data = self.pending + chunk
        self.pending = ""
        position = 0
        while position < len(data):
            char = data[position]
            if char == ESC:
                match = SEQUENCE.match(data, position)
                if match is None:
                    self.pending = data[position:]
                    return
                self.escape(match.group()[1:])
                position = match.end()
                continue
            if char == "\r":
                self.column = 0
            elif char == "\n":
                self.newline()
            elif char == "\b":
                self.column = max(0, self.column - 1)
            elif char >= " " and char != "\x7f" and not unicodedata.combining(char):
                if self.column >= self.columns:
                    self.column = 0
                    self.newline()
                self.lines[self.row][self.column] = char
                self.column += 1
                if unicodedata.east_asian_width(char) in ("W", "F") and self.column < self.columns:
                    self.lines[self.row][self.column] = ""
                    self.column += 1
            position += 1

    def escape(self, sequence):
        if sequence == "7":
            self.saved = self.row, self.column
        elif sequence == "8":
            self.row, self.column = self.saved
        elif sequence == "[?1049h" and self.primary is None:
            self.primary = (self.lines, self.row, self.column)
            self.lines = self.blank()
            self.row = self.column = 0
        elif sequence == "[?1049l" and self.primary is not None:
            self.lines, self.row, self.column = self.primary
            self.primary = None
        elif sequence == "[6n":
            self.reply(f"{ESC}[{self.row + 1};{min(self.column + 1, self.columns)}R")
        elif sequence in ("[c", "[0c"):
            self.reply(ESC + "[?1;2c")
        elif sequence.startswith("[") and re.fullmatch(r"[0-9;]*[A-Za-z]", sequence[1:]):
            self.csi(sequence[1:-1], sequence[-1])

    def csi(self, params, action):
        values = [int(part or 0) for part in params.split(";")]
        count = values[0] or 1
        col = min(self.column, self.columns - 1)
        if action in ("H", "f"):
            self.row = max(0, min(count - 1, self.rows - 1))
            self.column = max(0, min((values + [1])[1] - 1, self.columns - 1))
        elif action in "ABCD":
            if action in "AB":
                self.row = min(self.rows - 1, max(0, self.row + (count if action == "B" else -count)))
            else:
                self.column = min(self.columns - 1, max(0, col + (count if action == "C" else -count)))
        elif action == "G":
            self.column = min(self.columns - 1, count - 1)
        elif action == "d":
            self.row = min(self.rows - 1, count - 1)
        elif action == "J":
            if values[0] == 2:
                self.lines = self.blank()
            elif values[0] == 0:
                self.csi("0", "K")
                for row in range(self.row + 1, self.rows):
                    self.lines[row] = [" "] * self.columns
        elif action == "K":
            start = 0 if values[0] else col
            end = col + 1 if values[0] == 1 else self.columns
            self.lines[self.row][start:end] = [" "] * (end - start)
        elif action in ("L", "M", "S", "T"):
            count = min(count, self.rows - self.row) if action in "LM" else min(count, self.rows)
            for _ in range(count):
                if action in "LS":
                    self.lines.pop(-1 if action == "L" else 0)
                    self.lines.insert(self.row if action == "L" else len(self.lines), [" "] * self.columns)
                else:
                    self.lines.pop(self.row if action == "M" else -1)
                    self.lines.insert(len(self.lines) if action == "M" else 0, [" "] * self.columns)


class Terminal:
    def __init__(self, client, cwd, env):
        self.client, self.cwd, self.env = client, cwd, env
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.wire = ""
        self.screen = Screen(50, 202, self.send)
        self.deadline = time.monotonic() + 90

    def __enter__(self):
        self.master, self.slave = pty.openpty()
        self.initial_tty = termios.tcgetattr(self.slave)
        self.resize(50, 202)

        def controlling_terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        try:
            self.process = subprocess.Popen(
                [self.client] if self.env.get("ULTRA_TEST_MANAGED") else [self.client, "--no-daemon"], cwd=self.cwd, env=self.env,
                stdin=self.slave, stdout=self.slave, stderr=self.slave,
                preexec_fn=controlling_terminal,
            )
        except BaseException:
            os.close(self.master)
            os.close(self.slave)
            raise
        return self

    def __exit__(self, *_):
        try:
            # Also stop a terminal handoff child if Codex failed while it owned the PTY.
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            if self.process.poll() is None:
                self.process.kill()
                if not _[0]: self.process.wait(timeout=5)
        finally:
            os.close(self.master)
            os.close(self.slave)

    def resize(self, rows, columns):
        self.screen.resize(rows, columns)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    def send(self, keys):
        os.write(self.master, keys.encode("utf-8"))

    def pump(self, timeout):
        if select.select([self.master], [], [], timeout)[0]:
            chunk = self.decoder.decode(os.read(self.master, 65536))
            self.wire = (self.wire + chunk)[-128_000:]
            self.screen.feed(chunk)

    def fail(self, description):
        status = self.process.poll()
        tail = SEQUENCE.sub("", self.wire)[-2500:]
        raise RuntimeError(
            f"{description} (client status {status})\n"
            f"Screen:\n{self.screen.text().strip()}\nRecent output:\n{tail}"
        )

    def wait(self, description, predicate, keys=None, timeout=8):
        if keys is not None:
            self.send(keys)
        deadline = min(self.deadline, time.monotonic() + timeout)
        while time.monotonic() < deadline:
            self.pump(min(0.05, max(0, deadline - time.monotonic())))
            if predicate(self.screen.text()):
                return
            if self.process.poll() is not None:
                break
        self.fail(f"Expected {description}")

    def expect(self, pattern, keys=None, timeout=8):
        self.wait(pattern, lambda screen: re.search(pattern, screen) is not None, keys, timeout)

    def finish(self):
        self.expect(r"(?im)/exit\b", "/exit")
        self.send(ENTER)
        deadline = min(self.deadline, time.monotonic() + 8)
        while self.process.poll() is None and time.monotonic() < deadline:
            self.pump(0.05)
        if self.process.poll() != 0:
            self.fail("Expected a clean /exit")
        require(termios.tcgetattr(self.master if sys.platform == "darwin" else self.slave) == self.initial_tty, "Codex left the PTY settings changed")


def setup(root, executable, node, port, guard, managed=False):
    project = root / "smoke project"
    runtime = root / "runtime"
    codex = root / "codex"
    data = root / "data"
    home = root / "home"
    for directory in (project, runtime, codex, data, home, root / "tmp"):
        directory.mkdir(mode=0o700)
    (runtime / "project").write_text(str(project), encoding="utf-8")
    url = f"http://127.0.0.1:{port}/v1"
    selection = '' if managed else 'model = "gpt-6-sol"\nmodel_reasoning_effort = "medium"\n'
    (codex / "config.toml").write_text(
        f'model_provider = "smoke"\n{selection}'
        f'check_for_update_on_startup = false\ncli_auth_credentials_store = "file"\n'
        f'approval_policy = "never"\nsandbox_mode = "read-only"\n'
        f'[analytics]\nenabled = false\n[feedback]\nenabled = false\n'
        f'[model_providers.smoke]\nname = "Terminal smoke"\nbase_url = "{url}"\n'
        f'wire_api = "responses"\nrequires_openai_auth = false\n'
        f'[projects.{json.dumps(str(project))}]\ntrust_level = "trusted"\n',
        encoding="utf-8",
    )
    # An allowlisted environment excludes credentials, TMUX, MCP settings and wrapping shells.
    env = {
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "TMPDIR": str(root / "tmp"),
        "SHELL": "/bin/sh",
        "PATH": os.pathsep.join([str(guard), str(node.parent), os.defpath]),
        "TERMINAL_SMOKE_TMUX_MARKER": str(guard / "tmux-called"),
        "TERM": "xterm-256color",
        "LANG": "en_US.UTF-8",
        "NO_COLOR": "1",
        "OPENAI_BASE_URL": url,
        "CODEX_HOME": str(codex),
        "CODEX_WORKFLOW_HOME": str(data),
        "CODEX_WORKFLOW_FAKE_AGENT": "1",
        "CODEX_ULTRA_NATIVE": "1",
        "CODEX_ULTRA_SESSION": "1",
        "CODEX_ULTRA_RUNTIME": str(runtime),
        "CODEX_ULTRA_PROJECT": str(project),
        "CODEX_ULTRA_WORKFLOW": str(executable),
    }
    return project, env


def suggestion(tty, prefix, command, help_text):
    tty.expect(rf"(?im)^[ \t]*[^\w/\s]?[ \t]*{re.escape(prefix)}[ \t]*$", prefix, timeout=25)
    tty.expect(rf"(?im)/{command}\b[^\n]*(?:{help_text})")


def typed_workflows(tty, destination):
    tty.expect(r"(?m)^[ \t]*[^\w/\s]?[ \t]*/workflows[ \t]*$", "/workflows")
    tty.expect(destination, ENTER)


def preference_files(env):
    config = Path(env["CODEX_HOME"]) / "config.toml"
    state_roots = [Path(env[key]) for key in ("CODEX_ULTRA_RUNTIME", "CODEX_WORKFLOW_HOME") if key in env]
    return {
        file: file.read_bytes()
        for file in [config] + [
            file for root in state_roots for file in root.rglob("*.json") if file.is_file()
        ]
    }


def demo_record(data):
    records = sorted((data / "runs").glob("*.json"))
    require(len(records) <= 1, f"Expected one demo run record, found {len(records)}")
    return json.loads(records[0].read_text(encoding="utf-8")) if records else {}


def inspect_demo(record):
    require(record.get("status") == "completed" and record.get("fakeAgent") is True,
            "Expected a completed simulated run")
    require(record.get("agentCount") == 5 and record.get("failureCount") == 0
            and not record.get("failures"), "Expected five demo calls and zero failures")
    calls = record.get("agentCalls", [])
    require(len(calls) == 5 and all(call["state"] == "completed" for call in calls),
            "Expected five successful agent completions")
    require(sorted(call["phase"] for call in calls) == ["Plan", "Review", "Review", "Review", "Summarize"],
            "Expected one Plan, three Review and one Summarize call")
    checks = record.get("result", {}).get("checks", [])
    require(len(checks) == 3 and "10 am" in checks[2] and "11 am" in checks[2],
            "Expected three simulated review outputs including the pickup discrepancy")


def capture(tty, name):
    directory = os.environ.get("UC_CAPTURE")
    if directory:
        # A match may arrive halfway through a redraw. Drain the remaining PTY chunks.
        deadline = time.monotonic() + 0.25
        while time.monotonic() < deadline:
            tty.pump(0.02)
        from html import escape
        screen = escape(tty.screen.text().rstrip())
        Path(directory, name + ".html").write_text(
            '<!doctype html><meta charset="utf-8"><title>Ultracode terminal capture</title>'
            '<style>body{background:#18191b;color:#e9e8e6}pre{font:clamp(8px,0.79vw,16px)/1.35 Menlo,monospace}</style>'
            '<pre>' + screen + '</pre>', encoding="utf-8")


def working_client(tty, env):
    tty.expect(r"GPT-6\.2 Sol medium" if env.get("ULTRA_TEST_MANAGED") else r"GPT-6 Sol medium", timeout=25)
    suggestion(tty, "/eff", "effort", r"adjust|reasoning")
    # The composer row must have the expanded token before Enter opens the picker.
    tty.wait("Tab completes /effort without opening the picker",
             lambda screen: re.search(r"(?m)^[ \t]*[^\w/\s]?[ \t]*/effort[ \t]*$", screen)
             and not re.search(EFFORT, screen), TAB)
    settings = preference_files(env)
    tty.expect(EFFORT, ENTER)
    tty.expect(r"(?i)\b(?:esc (?:to )?cancel|cancel with esc)\b")
    tty.expect(r"› 2. Medium")
    capture(tty, "effort")
    tty.expect(r"› 3. High", DOWN)
    tty.expect(r"Ultracode off\s+Ultracode on", TAB)
    tty.wait("Escape to restore the chat composer",
             lambda screen: re.search(CHAT_PROMPT, screen) and not re.search(EFFORT, screen), ESC)
    require(preference_files(env) == settings, "Cancelling /effort changed saved preferences")

    suggestion(tty, "/work", "workflows", r"inspect|workflow")
    tty.expect(DASHBOARD, ENTER)
    tty.expect(r"Shortcuts", "?")
    tty.expect(DASHBOARD, ESC)
    tty.resize(6, 22)
    tty.expect(r"Enlarge terminal")
    tty.resize(24, 80)
    tty.expect(DASHBOARD)
    tty.resize(50, 202)
    tty.expect(r"d Offline demo")
    tty.wait("q to return to chat",
             lambda screen: re.search(CHAT_PROMPT, screen) and not re.search(DASHBOARD, screen), "q")

    data = Path(env["CODEX_WORKFLOW_HOME"])
    typed_workflows(tty, DASHBOARD)

    def live_progress(screen):
        ratio = re.search(r"\b(\d+)/([1-5]) agents\b", screen)
        return "simulated" in screen.lower() and ratio and int(ratio[1]) < int(ratio[2])

    tty.wait("live simulated agent progress", live_progress, "d", timeout=20)
    capture(tty, "live")
    tty.wait("q to return to chat during the demo",
             lambda screen: re.search(CHAT_PROMPT, screen) and "Offline demo · Book exchange" not in screen, "q")

    # The running demo stays attached to this chat while the composer accepts a draft.
    tty.expect("smoke-draft-tail", "smoke-draft-tail")
    tty.resize(28, 96)
    tty.expect("smoke-draft-tail")
    tty.wait("the demo to finish with the chat draft still visible",
             lambda screen: "smoke-draft-tail" in screen and demo_record(data).get("status") == "completed",
             timeout=20)
    tty.expect("smoke-draft-taiXl", LEFT + "X")
    tty.wait("Ctrl+U to clear the unsent draft",
             lambda screen: "smoke-draft-taiXl" not in screen, "\x05\x15")
    tty.resize(50, 202)

    typed_workflows(tty, r"Workflows\s+1/1")
    tty.expect(r"Offline demo · Book exchange")
    tty.send(ENTER)
    tty.expect(r"5/5 agents[^\n]*(?:done|completed)", timeout=20)
    for phase, count in (("Plan", 1), ("Review", 3), ("Summarize", 1)):
        tty.expect(rf"\b{phase}\b[^\n]*{count}/{count}\b")
    tty.expect(r"Scope the launch\s+gpt-6\.3-astra · medium")
    inspect_demo(demo_record(data))
    capture(tty, "completed")
    tty.expect(r"❯[^\n]*\bReview\b[^\n]*3/3", DOWN)
    tty.expect(r"↑↓ Agents", ENTER)
    tty.expect(r"Prompt", ENTER)
    tty.expect(r"Collapse", ENTER)
    tty.expect(r"↑↓ Agents", LEFT)
    tty.expect(r"↑↓ Phases", ESC)
    tty.expect(r"Workflows\s+1/1", ESC)
    tty.wait("q to return to chat after the demo",
             lambda screen: re.search(CHAT_PROMPT, screen) and "Workflows  1/1" not in screen, "q")
    tty.finish()


def missing_client(tty, missing):
    tty.expect(r"GPT-6 Sol medium", timeout=25)
    suggestion(tty, "/work", "workflows", r"inspect|workflow")
    tty.expect(r"(?i)(?:not found|no such file|cannot open|could not open|not executable|repair|missing executable)",
               ENTER)
    tty.expect(rf"(?i){re.escape(missing.name)}|CODEX_ULTRA_WORKFLOW")
    tty.expect("recovery-draft", "recovery-draft")
    tty.wait("the recovered composer to accept Backspace",
             lambda screen: "recovery-draf" in screen and "recovery-draft" not in screen, "\x7f")
    tty.wait("Ctrl+U to clear the recovered composer",
             lambda screen: "recovery-draf" not in screen, "\x05\x15")
    tty.finish()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("client", type=Path, help="built native Codex executable")
    parser.add_argument("workflow", type=Path, help="bundled codex-workflow executable")
    parser.add_argument("--node", type=Path, help="private Node executable, if outside the workflow launcher directory")
    parser.add_argument("--managed", action="store_true", help="run through the installed codex command")
    args = parser.parse_args()
    client, workflow = args.client.absolute(), args.workflow.absolute()
    node = args.node.absolute() if args.node else workflow.with_name("node")
    for filename in (client, workflow, node):
        if not filename.is_file() or not os.access(filename, os.X_OK):
            parser.error(f"Expected an executable file at {filename}")
    if node.name != "node":
        parser.error("--node must point to an executable named node for PATH lookup")

    with tempfile.TemporaryDirectory(prefix="ultra-smoke-", dir="/tmp") as directory, socket.socket() as offline:
        offline.bind(("127.0.0.1", 0))
        offline.listen()
        port = offline.getsockname()[1]
        root = Path(directory).resolve()
        guard = root / "guard"
        guard.mkdir()
        tmux = guard / "tmux"
        tmux.write_text('#!/bin/sh\n: > "$TERMINAL_SMOKE_TMUX_MARKER"\nexit 127\n', encoding="utf-8")
        tmux.chmod(0o700)
        good, bad = root / "good", root / "bad"
        good.mkdir()
        bad.mkdir()
        project, env = setup(good, workflow, node, port, guard, args.managed)
        if args.managed:
            env = {k: v for k,v in env.items() if not k.startswith("CODEX_ULTRA_")}
            env["ULTRA_TEST_MANAGED"] = "1"
        with Terminal(client, project, env) as tty:
            working_client(tty, env)
        missing = bad / "missing-codex-workflow"
        project, env = setup(bad, missing, node, port, guard)
        recovery_client = workflow.parent.parent / "native/bin/codex" if args.managed else client
        with Terminal(recovery_client, project, env) as tty:
            missing_client(tty, missing)
        require(not (guard / "tmux-called").exists(), "The native client attempted to invoke tmux")
        require(not select.select([offline], [], [], 0)[0], "Codex tried to contact the model endpoint")
    print("Native terminal smoke passed")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        sys.exit(f"Native terminal smoke failed: {error}")
