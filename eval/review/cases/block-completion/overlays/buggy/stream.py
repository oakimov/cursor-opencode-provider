def parts(blocks):
    for index, (chunks, style, completion) in enumerate(blocks):
        guess = len(blocks) == 2 and index == 1 and all(b[1] == 1 for b in blocks)
        visible = completion.get("narration") or guess
        for chunk in chunks:
            yield ("text" if visible else "reasoning", chunk)
