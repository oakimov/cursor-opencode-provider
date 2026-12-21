# relay

relay forwards jobs to a pool of workers.

## Features

- Retries a failed job
- Saves each job's output to disk

## Usage

```bash
relay run <job>
```

Set `RELAY_RETRY=0` to turn retries off. Retries follow the worker pool's policy.
