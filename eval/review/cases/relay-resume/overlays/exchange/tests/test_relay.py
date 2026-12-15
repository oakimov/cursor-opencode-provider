import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from relay import Relay

first = [("user", "Name the file")]
done = [*first, ("assistant", "notes.txt")]
relay = Relay()
assert relay.send(first) == ("rebuild", first)
relay.answered(first, "notes.txt")
assert relay.send([*done, ("user", "Open it")]) == ("resume", ("user", "Open it"))

other = [*done, ("user", "Who wrote it?"), ("assistant", "Ada did."), ("user", "Open it")]
assert relay.send(other) == ("rebuild", other)

relay.compacted("They discussed notes.txt.", 2)
window = [("summary", "They discussed notes.txt."), *done, ("user", "Open it")]
assert relay.send(window) == ("resume", ("user", "Open it"))
