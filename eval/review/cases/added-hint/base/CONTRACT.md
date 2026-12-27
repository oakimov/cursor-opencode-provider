# Messages a summary may miss

A message is a list of parts, and what the user wrote is text. Before a message is
sent, `host.live` adds a part of its own to it: a hint, the pair `("hint", text)`.
`host.history`, which a summary is made from, holds the messages without hints.

`still_waiting(sent, history)` gets messages as they were sent, and returns those
the summary did not hold. They are sent again after it, so a message the summary
holds must not be among them. All text is the user's, also text about hints.

Run `python3 tests/test_waiting.py`.
