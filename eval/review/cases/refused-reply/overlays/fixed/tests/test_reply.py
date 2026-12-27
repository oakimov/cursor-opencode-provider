import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from host import show
from reply import Refused, reply

assert show(reply, [{"text": "Hel"}, {"text": "lo"}]) == "Hello"
assert show(reply, [{"refused": "Over the limit", "status": 429}]) == "failed: Over the limit"
error = Refused(400, "Not allowed")
assert (error.status, str(error)) == (400, "Not allowed")
