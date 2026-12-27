import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from history import prepare
from host import build

assert build(prepare, [{"kind": "text", "text": "Hello"}]) == "Hello"
assert build(prepare, [{"kind": "tool", "name": "list", "output": "a.txt"}]) == "$ list\na.txt"

summary = {"kind": "summary", "text": "Parser done", "recent": []}
assert build(prepare, [summary]) == "Parser done"
assert build(prepare, [summary, {"kind": "text", "text": "Next"}], holds_summary=True) == "Next"
