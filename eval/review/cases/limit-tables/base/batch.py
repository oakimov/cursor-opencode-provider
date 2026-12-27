LIMITS = {"north": 500, "south": 2000}
SHARE = 0.8


def batch_size(store):
    return int(LIMITS[store] * SHARE)


def batches(store, items):
    size = batch_size(store)
    return [items[start:start + size] for start in range(0, len(items), size)]
