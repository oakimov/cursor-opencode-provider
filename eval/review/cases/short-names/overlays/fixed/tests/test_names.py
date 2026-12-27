import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from names import advertised, find

send = {"server": "chat", "name": "send_text"}
read = {"server": "chat", "name": "chat_read"}
assert advertised(send) == "chat_send_text"
assert find([send], "chat_send_text") is send
assert advertised(read) == "chat_read"
