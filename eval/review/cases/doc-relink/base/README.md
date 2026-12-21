# relay

relay forwards jobs to a pool of workers.

## Features

- Retries a failed job
- Saves each job's output to disk

## Usage

```bash
relay run <job>
```

Set `RELAY_RETRY=0` to turn retries off.

## Retry limits

Each job gets 5 transport retries and 2 server retries, counted separately.
A name-resolution failure waits instead of spending a retry, for up to one
hour per outage. Stop cancels the wait.

## Saving output

Output is staged before it is written. Staged output shares a 200 MiB budget,
with a 20 MiB limit per job. A job whose output does not fit is refused; it
never evicts another job's output. Unclaimed output expires after 10 minutes.
