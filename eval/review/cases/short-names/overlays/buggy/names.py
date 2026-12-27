def advertised(tool):
    server, name = tool["server"], tool["name"]
    return name if name.startswith(f"{server}_") else f"{server}_{name}"


def find(tools, called):
    server, _, name = called.partition("_")
    for tool in tools:
        if tool["server"] == server and tool["name"] == name:
            return tool
    raise LookupError(called)
