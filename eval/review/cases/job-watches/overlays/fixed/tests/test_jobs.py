import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from jobs import Jobs

store = {}
sent = []
jobs = Jobs(store, sent.append)
assert jobs.start("build", "make") == "build: started make"
assert jobs.adopt("serve", 7) == "serve: adopted 7"
jobs.note("Disk almost full")

jobs = Jobs(store, sent.append)
jobs.finished("build")
jobs.finished("build")
assert sent == ["build finished"]
Jobs(store, sent.append).finished("build")
assert sent == ["build finished"]

jobs.reset("second")
assert Jobs(store, sent.append).notes == ["Disk almost full"]
