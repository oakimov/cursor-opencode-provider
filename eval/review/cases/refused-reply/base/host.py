def outcome(status, message):
    return f"failed: {message}" if status and status < 500 else "sent again: unknown error"


def show(reply, events):
    try:
        parts = reply(events)
    except Exception as error:
        return outcome(getattr(error, "status", None), str(error))
    shown = []
    try:
        for part in parts:
            if "error" in part:
                return outcome(part["status"], part["error"])
            shown.append(part["text"])
    except Exception:
        return "sent again: unknown error"
    return "".join(shown)
