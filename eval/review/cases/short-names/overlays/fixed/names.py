def advertised(tool):
    server, name = tool["server"], tool["name"]
    return name if name.startswith(f"{server}_") else f"{server}_{name}"


def find(tools, called):
    matches = [tool for tool in tools if advertised(tool) == called]
    if len(matches) != 1:
        raise LookupError(called)
    return matches[0]
