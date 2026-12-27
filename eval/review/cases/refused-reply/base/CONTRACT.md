# Refused replies

`reply(events)` turns a service's events into the parts `host.py` shows. The
service can refuse a request at once or after it has sent some text. A refusal
carries a status and a message.

A refusal with a status below 500 is final: the user reads its message, and the
host does not send the request again, because every attempt is billed.

Run `python3 tests/test_reply.py`.
