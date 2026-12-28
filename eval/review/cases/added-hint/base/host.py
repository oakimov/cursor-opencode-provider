def live(parts, hint=None):
    return [*parts, ("hint", hint)] if hint else list(parts)


def history(messages):
    return [list(parts) for parts in messages]
