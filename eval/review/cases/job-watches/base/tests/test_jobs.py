import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from jobs import Jobs

store = {}
jobs = Jobs(store, None)
assert jobs.start("build", "make") == "build: started make"
assert jobs.adopt("serve", 7) == "serve: adopted 7"
jobs.note("Disk almost full")
jobs.reset("second")
assert Jobs(store, None).notes == ["Disk almost full"]
