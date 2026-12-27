import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host import send
from plugin import Plugin

plugin = Plugin()
assert send(plugin, "north", "s1", effort="high") == "north answered"
assert plugin.active == 1

request = {"provider": "north", "session": "s1", "options": {}}
plugin.before_request(request)
assert request["options"] == {"north_session": "s1"}
