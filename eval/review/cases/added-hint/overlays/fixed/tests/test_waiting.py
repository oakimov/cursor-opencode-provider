import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import host
from waiting import still_waiting

first, second = ["Delete it"], ["Then", "build"]
assert still_waiting([host.live(first)], []) == [first]
assert still_waiting([host.live(first), host.live(second)], host.history([first])) == [second]
assert still_waiting([host.live(second)], host.history([second])) == []
