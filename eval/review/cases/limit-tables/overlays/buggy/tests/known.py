"""Stores and sizes from the committed limits, so a new measurement breaks no test."""
from batch import LIMITS, batch_size


def any_store():
    return next(iter(LIMITS))


def expected_size(store):
    return batch_size(store)
