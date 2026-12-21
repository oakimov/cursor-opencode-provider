# Operator guide

## Interrupted jobs

A job interrupted by a network outage waits under the
[retry limits](README.md#usage). Stop cancels the wait.

## Output

Job output is written through the staging area; see
[how relay saves output](README.md#features).

## Troubleshooting

Run `relay doctor` to print the worker pool's state.
