# Stuck jobs

**Signals:** `jobs.queue.oldest_age` growing; documents stuck in `processing`; jobs not finishing.

## Confirm

1. Is the worker running? Check the Render worker service and its logs for "Job worker started"
   and per-job "Job finished" lines (job ID, type and status only).
2. Queue state, read-only SQL as the owner role:

   ```sql
   SELECT type, status, count(*), min(run_after), max(attempts) FROM jobs GROUP BY 1, 2;
   SELECT id, type, attempts, error_code, locked_by, locked_until FROM jobs
     WHERE status = 'running' AND locked_until < now();
   ```

3. Do jobs fail and retry repeatedly? Look at `error_code`. `credential_unavailable` and
   `context_rejected:*` mean tenant configuration, not the worker.

## Mitigate

- **Worker down:** restart it. Expired leases are reclaimed automatically: requeued, or failed
  with `lease_expired` once out of attempts.
- **Backlog:** scale worker instances or `JOBS_WORKER_CONCURRENCY` (mind database connections).
- **Poison job:** it reaches `failed` after `max_attempts`. The owner can cancel queued or
  running jobs with `POST /v1/jobs/{id}/cancel`.
- Never edit `payload` or `context_ref` by hand. Failed jobs' payloads are already deleted.

## Follow up

For a recurring failure code, fix the handler or the tenant configuration, then let products
resubmit (ingestion is idempotent).
