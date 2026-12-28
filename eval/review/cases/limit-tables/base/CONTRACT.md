# Batch limits

`LIMITS` in `batch.py` holds the most items each store was measured to accept.
A store drops what is over its limit and reports no error. `batch_size(store)`
is 80% of the limit, so items added while a batch is sent still fit.

Limits are measured again from time to time. The tests guard the margin, and a
new measurement needs no edit in them.

Run `python3 tests/test_batch.py`.
