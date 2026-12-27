KNOWN = {"north": {"effort", "north_session"}, "south": {"effort"}}


def send(plugin, provider, session, **options):
    request = {"provider": provider, "session": session, "options": options}
    plugin.before_request(request)
    unknown = set(request["options"]) - KNOWN[provider]
    if unknown:
        return f"{provider} refused: unknown option {', '.join(sorted(unknown))}"
    return f"{provider} answered"
