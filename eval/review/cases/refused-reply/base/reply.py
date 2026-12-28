def reply(events):
    for event in events:
        if "refused" in event:
            raise RuntimeError(event["refused"])
        yield {"text": event["text"]}
