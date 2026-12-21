# Operator guide

## Interrupted jobs

A job interrupted by a network outage waits under the
[retry limits](#retry-limits). Stop cancels the wait.

### Retry limits

Each job gets 5 transport retries and 2 server retries, counted separately.
A name-resolution failure waits instead of spending a retry, for up to one
hour per outage. Stop cancels the wait.

## Output

Job output is written through the staging area; see
[staging limits](#staging-limits).

### Staging limits

Output is staged before it is written. Staged output shares a 200 MiB budget,
with a 20 MiB limit per job. A job whose output does not fit is refused; it
never evicts another job's output. Unclaimed output expires after 10 minutes.

## Troubleshooting

Run `relay doctor` to print the worker pool's state.
