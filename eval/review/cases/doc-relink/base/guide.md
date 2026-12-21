# Operator guide

## Interrupted jobs

A job interrupted by a network outage waits under the
[retry limits](README.md#retry-limits). Stop cancels the wait.

## Output

Job output is written through the staging area; see
[staging limits](README.md#saving-output).

## Troubleshooting

Run `relay doctor` to print the worker pool's state.
