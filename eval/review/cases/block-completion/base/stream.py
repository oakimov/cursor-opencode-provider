def parts(blocks):
    for chunks, style, completion in blocks:
        for chunk in chunks:
            yield ("reasoning", chunk)
