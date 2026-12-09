# Maintenance, power, and diagnostics

Control how aggressively N1 Code runs background checks, keep your computer awake while agents work, inspect server health, and analyze local trace files.

## Background activity and power

Configure under **Settings → Maintenance** (per environment):

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn is running.
- **Continue threads after restarts**: Automatically resumes supported active threads after an upgrade, crash, or reboot ([details](./updating.md#continue-threads-after-restarts)).
- **Provider update checks**: Enables checking for newer provider CLIs and refreshing the public model catalog (see [Zero telemetry and diagnostics](./telemetry.md#non-telemetry-public-data-fetches-disclosure)).
- **Artifacts and logs / Delete now**: Manage disk cleanup ([Storage cleanup](./project-settings.md#storage-cleanup)) and database compaction ([Reclaim database space](./background-service.md#reclaim-database-space)).

## Diagnostics view

Open **Settings → Maintenance → Diagnostics** (select an environment) to inspect:

- Live local server logs and recent failures
- Local trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)

External OpenTelemetry (OTLP) export is hard-disabled in N1 Code's pure-local mode; all diagnostic data stays on local disk ([Zero telemetry and diagnostics](./telemetry.md)).

On self-built mobile clients, startup crashes from the last 7 days are recorded under **Settings → Diagnostics** for bug reports.

## Inspect local trace files (`n1 trace`)

Summarize latency, rates, interrupts, and failures from the server's rotated local trace files directly from the host terminal:

```sh
n1 trace summary                    # Top 25 busiest spans
n1 trace summary --since 30m        # Spans ended in the last 30 minutes
n1 trace summary --since 2h --limit 50
```

Pass `--base-dir <path>` (or set `T3CODE_HOME`) for a non-default data directory (default `~/.n1`).
