import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from waiting import still_waiting

assert still_waiting([["Delete it"]], []) == [["Delete it"]]
