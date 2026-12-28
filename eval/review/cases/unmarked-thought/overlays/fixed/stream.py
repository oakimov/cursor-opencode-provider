def shown(events):
    lines, thought = [], None
    for event in events:
        kind = event["kind"]
        if kind == "thought":
            thought = None
            if event.get("note") is True:
                lines.append(event["text"])
            elif "note" not in event:
                thought = event["text"]  # The next event decides.
            continue
        if thought is not None and kind == "tool":
            lines.append(thought)
        thought = None
        if kind == "text":
            lines.append(event["text"])
    return lines
