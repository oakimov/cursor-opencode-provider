def prepare(messages, holds_summary):
    prepared = []
    for message in messages:
        if message["kind"] == "tool":
            output = message["output"]
            prepared.append({"kind": "text", "text": f"$ {message['name']}\n{output}"})
        elif message["kind"] == "summary" and holds_summary:
            continue  # The provider has it.
        else:
            prepared.append(message)
    return prepared
