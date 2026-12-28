import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from handoff import handoff

log = [{"kind": "note", "text": "old"}, {"kind": "summary", "text": "Parser done"}]
assert handoff(log) == "Parser done"

text = handoff([*log, {"kind": "note", "text": "Lexer next"}, {"kind": "step", "command": "build lexer", "output": "built lexer"}])
assert text.startswith("Parser done\nLexer next\n")
assert "built lexer" in text
assert "old" not in text
