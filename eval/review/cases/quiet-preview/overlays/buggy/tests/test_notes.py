import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from notes import Notes

notes = Notes()
assert notes.send("title", ["Checking", "page: ops", "Nightly build"]) == "Nightly build"
assert notes.paged == []
notes.queue("Disk almost full")
assert notes.send("message", ["Built", "page: ops"]) == "Disk almost full\nBuilt"
assert notes.paged == ["ops"]
assert notes.send("message", ["Built"]) == "Built"

assert notes.send("preview", ["page: ops", "Built", "Signed"]) == "Built\nSigned"
assert notes.paged == ["ops"]
notes.queue("Disk almost full")
notes.send("preview", ["Built"])
assert notes.warnings == ["Disk almost full"]
