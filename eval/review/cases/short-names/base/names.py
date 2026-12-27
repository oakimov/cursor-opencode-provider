def advertised(tool):
    return f"{tool['server']}_{tool['name']}"


def find(tools, called):
    server, _, name = called.partition("_")
    for tool in tools:
        if tool["server"] == server and tool["name"] == name:
            return tool
    raise LookupError(called)
