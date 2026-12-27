from host import CLEARED


def prepare(messages, holds_summary):
    prepared = []
    for message in messages:
        if message["kind"] == "tool":
            output = CLEARED if message.get("cleared") else message["output"]
            prepared.append({"kind": "text", "text": f"$ {message['name']}\n{output}"})
        elif message["kind"] == "summary" and holds_summary:
            prepared.append({**message, "text": ""})
        else:
            prepared.append(message)
    return prepared
