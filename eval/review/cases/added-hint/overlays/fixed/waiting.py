def words(message):
    return tuple(part for part in message if isinstance(part, str))


def still_waiting(sent, history):
    """The messages in `sent` that the summary's history does not hold."""
    held = {words(message) for message in history}
    return [message for message in sent if words(message) not in held]
