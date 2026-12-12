from stream import parts

blocks = [(["a"], 1, {}), (["b", "c"], 1, {})]
assert list(parts(blocks)) == [("reasoning", "a"), ("text", "b"), ("text", "c")]
