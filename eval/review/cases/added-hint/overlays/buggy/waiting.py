def words(message):
    return tuple(message)


def still_waiting(sent, history):
    """The messages in `sent` that the summary's history does not hold."""
    held = {words(message) for message in history}
    return [message for message in sent if words(message) not in held]
