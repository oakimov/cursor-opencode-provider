import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from outbox import Outbox

posted = []
outbox = Outbox(posted.append)
outbox.send("First")
assert posted == ["First"]
