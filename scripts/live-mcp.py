#!/usr/bin/env python3
"""Check where native OpenCode puts MCP tools with the plugin loaded, on both
majors, and call them from Cursor.

Each host starts the same four local MCP servers (scripts/mcp-standin.mjs).
OpenCode 1.x offers their tools one by one. OpenCode 2.x keeps them inside its
Code Mode tool, `execute`, unless a server sets `codemode: false` or the agent
may not use `execute`. The provider must leave that choice to the host, so a
scripted model of another provider must get the same MCP tools as Cursor in
the same location.

A local stand-in for Cursor's backend (scripts/cursor-standin.mjs) records the
tools and rules it is offered, asks for the catalog and calls the tools: direct
ones in their server's namespace, the others through `execute`. One direct
server also lists a tool whose own name repeats that server's id; Cursor calls
it by the advertised identity and again with only the combined name. The tool
of the fourth server is denied and must not appear anywhere.

No Cursor account or model is involved, and it needs no CURSOR_API_KEY.
"""

import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import tempfile
import time
import urllib.parse


SCRIPTS = Path(__file__).resolve().parent
READ = runpy.run_path(str(SCRIPTS / "live-read.py"))
SWITCH = READ["SWITCH"]
SHELL = READ["SHELL"]
Failure, require, wait_for, entry = SHELL["Failure"], SHELL["require"], SHELL["wait_for"], READ["entry"]

TURN_TIMEOUT = 120
MARKER = "CURSOR_LIVE_MCP_STEP"
PEER = SWITCH["CHAT"]
# Agent that may not use `execute`, so OpenCode 2.x offers every tool directly.
FLAT = "review-flat"
# Server name in the config, its OpenCode id, and its `codemode` on 2.x. The
# dots check that the provider reads the names from each major's config form:
# without them it cannot tell the server from the tool.
SERVERS = (("default.docs", "default_docs", None), ("nested", "nested", True),
           ("direct.docs", "direct_docs", False), ("denied", "denied", None))
ALLOWED = [name for _, name, _ in SERVERS if name != "denied"]
EXECUTE_RULE = '"toolName":"execute"'
# Host tool on `direct.docs` whose own name repeats the sanitized server id.
PREFIX_TOOL = "direct_docs_search"
PREFIX_HOST = f"direct_docs_{PREFIX_TOOL}"


class Standin(READ["Standin"]):
    def plan(self, calls):
        (self.root / "plan.json").write_text(json.dumps({"marker": MARKER, "calls": calls}), encoding="utf-8")

    def runs(self):
        file = self.root / "mcp.jsonl"
        if not file.exists():
            return []
        return [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines() if line]


class Peer(SWITCH["Peer"]):
    """Another provider's model, which records the tools the host offers it."""

    def __init__(self):
        self.tools = []
        super().__init__()

    def reply(self, raw):
        body = json.loads(raw)
        if MARKER in SWITCH["latest_request"](body)[0]:
            self.tools.append([(tool.get("function") or tool).get("name") for tool in body.get("tools") or []])
        return super().reply(raw)


class Server(READ["Server"]):
    def __init__(self, major, binary, tree, root, standin, peer):
        super().__init__(major, binary, tree, root, standin)
        node = shutil.which("node")
        require(node, "node is unavailable")
        config = Path(self.env["OPENCODE_CONFIG_DIR"]) / "opencode.json"
        data = json.loads(config.read_text(encoding="utf-8"))
        data["permission"] = {"*": "deny", "execute": "allow", **{f"{name}_echo": "allow" for name in ALLOWED},
                              PREFIX_HOST: "allow"}
        servers = {}
        for name, _, codemode in SERVERS:
            command = [node, str(SCRIPTS / "mcp-standin.mjs"), name]
            if name == "direct.docs":
                command.append(PREFIX_TOOL)
            servers[name] = {"type": "local", "command": command}
            if major == 2 and codemode is not None:
                servers[name]["codemode"] = codemode
        data.setdefault("providers" if major == 2 else "provider", {}).update(peer.providers(major))
        if major == 2:
            data["agents"][FLAT] = {"mode": "primary", "permissions": [
                {"action": "execute", "resource": "*", "effect": "deny"}]}
        # In OPENCODE_CONFIG_DIR, as the 2.x guide recommends.
        data["mcp"] = {"servers": servers} if major == 2 else servers
        config.write_text(json.dumps(data), encoding="utf-8")

    def connected(self):
        """A server that is still connecting would only join a later step."""
        directory = str(self.workspace)

        def ready():
            if self.major == 2:
                query = urllib.parse.urlencode({"location[directory]": directory})
                listed = {item["name"]: item["status"]["status"]
                          for item in self.request("GET", f"/api/mcp?{query}", timeout=SHELL["BOOT_TIMEOUT"])["data"]}
            else:
                listed = {name: status["status"]
                          for name, status in self.request("GET", "/mcp", timeout=SHELL["BOOT_TIMEOUT"]).items()}
            return all(listed.get(name) == "connected" for name, _, _ in SERVERS)
        wait_for(ready, SHELL["BOOT_TIMEOUT"], "The MCP servers did not connect")

    def turn(self, model, agent="build"):
        """One turn in a new session, so no earlier catalog is frozen in it."""
        provider, name = model.split("/", 1)
        text = f"{MARKER}: use the review servers."
        if self.major == 2:
            session = self.request("POST", "/api/session", {
                "title": "MCP placement", "model": {"providerID": provider, "id": name}, "agent": agent,
                "location": {"directory": str(self.workspace)},
            })["data"]["id"]
            self.request("POST", f"/api/session/{session}/prompt", {"text": text})
            self.request("POST", f"/api/experimental/session/{session}/wait", {}, timeout=TURN_TIMEOUT)
        else:
            session = self.request("POST", "/session", {"title": "MCP placement"},
                                   timeout=SHELL["BOOT_TIMEOUT"])["id"]
            self.request("POST", f"/session/{session}/message", {
                "model": {"providerID": provider, "modelID": name}, "agent": agent,
                "parts": [{"type": "text", "text": text}],
            }, timeout=TURN_TIMEOUT)
        answers = [entry(self.major, message) for message in self.messages(session)]
        answers = [answer for answer in answers if answer["kind"] == "assistant"]
        require(answers, f"The {provider} turn produced no answer")
        require(not answers[-1]["error"], f"The {provider} turn ended in an error")


def advertised_tools(server_id):
    tools = ["echo"]
    if server_id == "direct_docs":
        tools.append(PREFIX_HOST)
    return tools


def direct_call(name, tool="echo", identity=None):
    call = {"server": name, "tool": tool, "args": {"text": f"{name} {tool}"}}
    if identity:
        call["identity"] = identity
    return call


def nested_call(code):
    return {"server": "opencode", "tool": "execute", "args": {"code": code}}


def mcp_names(offered):
    """The MCP part of a flat tool list: the review servers' tools and `execute`."""
    return sorted(name for name in offered
                  if name == "execute" or name.endswith("_echo") or name == PREFIX_HOST)


def flatten(servers):
    names = []
    for server, tools in servers.items():
        for tool in tools:
            if server == "opencode" or tool.startswith(f"{server}_"):
                names.append(tool)
            else:
                names.append(f"{server}_{tool}")
    return names


def check_placement(run, peer_tools, direct, execute):
    """Cursor and the other provider get exactly these MCP tools, named by server."""
    flat = sorted([host for name in direct for host in
                   ([f"{name}_echo", PREFIX_HOST] if name == "direct_docs" else [f"{name}_echo"])]
                  + (["execute"] if execute else []))
    require(mcp_names(peer_tools) == flat, f"Another provider has {mcp_names(peer_tools)}, not {flat}")
    expected = {name: advertised_tools(name) for name in direct}
    for source in ("offered", "catalog"):
        servers = {name: sorted(tools) for name, tools in run[source].items() if name != "opencode"}
        wanted = {name: sorted(tools) for name, tools in expected.items()}
        require(servers == wanted, f"Cursor's {source} MCP servers are {servers}, not {wanted}")
        require(("execute" in run[source].get("opencode", [])) == execute,
                f"Cursor was {'not ' if execute else ''}offered execute ({source})")
        found = mcp_names(flatten(run[source]))
        require(found == flat, f"Cursor has {found} ({source}), but another provider has {flat}")
    require((EXECUTE_RULE in run["rules"]) == execute,
            f"The rules {'do not explain' if execute else 'point Cursor to'} execute")
    for name in ALLOWED:
        require((f"`{name}`" in run["rules"]) == (name in direct),
                f"The rules {'do not name' if name in direct else 'name'} the {name} server")


def check_results(run, expected):
    require(len(run["results"]) == len(expected), f"Cursor received {len(run['results'])} of {len(expected)} results")
    for result, texts in zip(run["results"], expected):
        require(result["ok"], f"An MCP call failed: {result['text']}")
        for text in texts:
            require(text in result["text"], f"An MCP result lacks {text!r}: {result['text']}")


def placement(server, standin, peer, calls, agent="build"):
    standin.plan(calls)
    before = len(standin.runs()), len(peer.tools)
    server.turn(server.model, agent)
    server.turn(PEER, agent)
    runs, offers = standin.runs()[before[0]:], peer.tools[before[1]:]
    require(len(runs) == 1, f"Cursor finished {len(runs)} Runs for one turn")
    require(len(offers) == 1, f"The other provider received {len(offers)} requests for one turn")
    return runs[0], offers[0]


def prefix_calls():
    return [
        direct_call("direct_docs", PREFIX_TOOL),
        direct_call("direct_docs", PREFIX_TOOL, "combined"),
    ]


def prefix_results():
    # The answer names the tool that ran, so a call routed to `echo` fails.
    return [[f"direct.docs {PREFIX_TOOL} received direct_docs {PREFIX_TOOL}"]] * 2


def every_direct(server, standin, peer, agent="build"):
    run, offered = placement(server, standin, peer,
                             [direct_call(name) for name in ALLOWED] + prefix_calls(), agent)
    check_placement(run, offered, ALLOWED, execute=False)
    check_results(run, [[f"{name} received {server_id} echo"] for name, server_id, _ in SERVERS if server_id in ALLOWED]
                  + prefix_results())


def code_mode(server, standin, peer):
    run, offered = placement(server, standin, peer, [
        direct_call("direct_docs"),
        *prefix_calls(),
        nested_call('return JSON.stringify(await search("echo"))'),
        nested_call('return [await tools.default_docs.echo({ text: "one" }), await tools.nested.echo({ text: "two" })]'),
    ])
    check_placement(run, offered, ["direct_docs"], execute=True)
    check_results(run, [["direct.docs received direct_docs echo"], *prefix_results(),
                        ["default_docs", "nested"],
                        ["default.docs received one", "nested received two"]])
    search = run["results"][3]["text"]
    for name in ("denied", "direct_docs"):
        require(name not in search, f"Code Mode search lists the {name} server")


CASES = {
    1: (("DIRECT", every_direct),),
    2: (("CODE_MODE", code_mode), ("NO_EXECUTE", lambda *args: every_direct(*args, agent=FLAT))),
}


def scenarios(server, standin, peer):
    server.connected()
    failed = False
    for name, run in CASES[server.major]:
        label = f"LIVE_MCP_{server.major}_{name}"
        try:
            run(server, standin, peer)
            print(f"{label}=passed", flush=True)
        except Failure as error:
            print(f"{label}=failed ({error})", flush=True)
            failed = True
    server.prove_plugin()
    require(not standin.refused(), "The host tried to reach another host through the stand-in's proxy")
    return failed


def main():
    tree = Path(os.environ.get("OPENCODE_CONFIG_ROOT") or SCRIPTS.parent).resolve()
    failed = False
    for major, name in ((1, "opencode1"), (2, "opencode")):
        started = time.monotonic()
        try:
            binary = shutil.which(name)
            require(binary, f"OpenCode {major}.x binary is unavailable")
            scratch = os.environ.get("OPENCODE_REVIEW_SHELL_TMP") or "/tmp"
            with tempfile.TemporaryDirectory(prefix="", dir=scratch) as directory:
                # A short root: the 2.x process daemon puts a Unix socket under it.
                root = Path(directory).resolve()
                standin = Standin(tree, root)
                try:
                    peer = Peer()
                    try:
                        server = Server(major, binary, tree, root, standin, peer)
                        try:
                            server.start()
                            failed = scenarios(server, standin, peer) or failed
                        finally:
                            server.cleanup()
                    finally:
                        peer.close()
                finally:
                    standin.stop()
        except Failure as error:
            print(f"LIVE_MCP_{major}=failed ({error}) seconds={time.monotonic() - started:.0f}", flush=True)
            failed = True
        except (OSError, ValueError, KeyError, TypeError, IndexError,
                http.client.HTTPException, subprocess.SubprocessError) as error:
            print(f"LIVE_MCP_{major}=failed ({type(error).__name__})", flush=True)
            failed = True
    print(f"LIVE_MCP={'failed' if failed else 'passed'}", flush=True)
    return int(failed)


if __name__ == "__main__":
    for forwarded in (signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(forwarded, SHELL["interrupted"])
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("LIVE_MCP=interrupted", flush=True)
        raise SystemExit(130) from None
