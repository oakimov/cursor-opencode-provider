CLEARED = "[output cleared]"


def build(prepare, messages, holds_summary=False):
    lines = []
    for message in prepare(messages, holds_summary):
        if message["kind"] == "tool":
            output = CLEARED if message.get("cleared") else message["output"]
            lines.append(f"{message['name']}: {output}")
        elif message["kind"] == "summary":
            lines += [message["text"], *message["recent"]]
        else:
            lines.append(message["text"])
    return "\n".join(line for line in lines if line)
