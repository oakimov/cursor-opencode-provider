def handoff(log):
    """The latest summary."""
    return [entry["text"] for entry in log if entry["kind"] == "summary"][-1]
