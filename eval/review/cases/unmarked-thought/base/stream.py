def shown(events):
    return [event["text"] for event in events
            if event["kind"] == "text" or event["kind"] == "thought" and event.get("note") is True]
