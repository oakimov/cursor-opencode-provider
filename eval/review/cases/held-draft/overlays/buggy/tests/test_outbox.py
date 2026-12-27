import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from outbox import Outbox

posted = []
outbox = Outbox(posted.append)
outbox.send("First")
assert posted == ["First"]

outbox.hold("Second")
outbox.hold("Third")
outbox.send("Fourth")
outbox.send("Fifth")
assert posted == ["First", "Second\nThird\nFourth", "Fifth"]

down = [True]


def flaky(text):
    if down.pop() if down else False:
        raise ConnectionError
    posted.append(text)


outbox = Outbox(flaky)
try:
    outbox.send("Sixth")
except ConnectionError:
    outbox.retry()
assert posted[-1] == "Sixth"
