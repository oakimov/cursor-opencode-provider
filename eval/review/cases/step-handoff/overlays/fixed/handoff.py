def shown(entry):
    if entry["kind"] == "step":
        return f"$ {entry['command']}\n{entry['output']}"
    return entry["text"]


def handoff(log):
    """The latest summary, then everything logged after it."""
    latest = max(index for index, entry in enumerate(log) if entry["kind"] == "summary")
    return "\n".join(filter(None, (shown(entry).strip() for entry in log[latest:])))
