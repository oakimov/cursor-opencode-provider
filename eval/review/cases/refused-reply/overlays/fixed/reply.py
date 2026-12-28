class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def reply(events):
    if events and "refused" in events[0]:
        raise Refused(events[0]["status"], events[0]["refused"])
    return stream(events)


def stream(events):
    for event in events:
        if "refused" in event:
            yield {"error": event["refused"], "status": event["status"]}
            return
        yield {"text": event["text"]}
