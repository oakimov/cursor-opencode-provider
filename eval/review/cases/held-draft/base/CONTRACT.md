# Outbox

`send(text)` posts one message. `post` raises `ConnectionError` when nothing was
delivered, and the caller then calls `retry()` until a post succeeds.

`hold(text)`, where supported, keeps a message written while the channel is
paused. It was never posted, so the next message that reaches the channel starts
with every held one, in order. No message reaches the channel twice.

Run `python3 tests/test_outbox.py`.
