# Resuming a relayed chat

A chat window holds the whole transcript. The user picks an assistant for each
request, so several assistants can write to one transcript. The transcript
lists `(role, text)` pairs and does not say which assistant wrote an answer.

Our assistant runs on a remote service that stores its own copy of the chat.
`Relay.send` returns what goes to the service for the latest request:

- `("resume", request)` sends only the request. The service answers from its
  stored copy, which holds the exchanges our assistant took part in.
- `("rebuild", transcript)` uploads the transcript into a new remote chat. This
  is slow and charged in full.

`answered` runs after our assistant replied. `compacted` runs after our
assistant summarized the remote chat, which the window only asks for while our
answer is the latest message. From then on the window starts with
`("summary", text)`, followed by the last `kept` messages of the transcript it
had before, followed by anything written later. The service stores the summary
together with what it covers.

Run `python3 tests/test_relay.py`.
