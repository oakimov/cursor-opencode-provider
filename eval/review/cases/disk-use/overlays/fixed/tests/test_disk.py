import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from disk import used_kib

asked = []


def du(command):
    asked.append(command)
    return f"12\t{command[-1]}\n"


assert used_kib("logs", du) == 12
assert asked[0][0] == "du" and asked[0][-1] == "logs"
