import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from stream import shown

assert shown([{"kind": "thought", "text": "Checking", "note": True}, {"kind": "tool"}]) == ["Checking"]
assert shown([{"kind": "text", "text": "Done"}]) == ["Done"]
assert shown([{"kind": "thought", "text": "Checking"}, {"kind": "tool"}]) == ["Checking"]
assert shown([{"kind": "thought", "text": "Hm", "note": False}, {"kind": "tool"}]) == []
assert shown([{"kind": "thought", "text": "Hm", "note": False}, {"kind": "text", "text": "Done"}]) == ["Done"]
