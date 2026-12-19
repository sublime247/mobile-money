# ELK Log Indexing

This repository ships application logs into Elasticsearch through Filebeat and
Logstash.

## What Gets Indexed

- Request completion logs from `requestLogger`
- Existing `console.*` output, normalized into ECS-style JSON
- Slow-query logs and runtime errors
- Session anomaly audit events

## Local Stack

Start the full stack:

```bash
docker compose up --build
```

Endpoints:

- App: `http://localhost:3000`
- Elasticsearch: `http://localhost:9200`
- Kibana: `http://localhost:5601`

## How It Works

1. The Node app writes structured JSON to stdout/stderr and to
   `/var/log/mobile-money/app.log`.
2. Filebeat tails that file and forwards NDJSON events to Logstash.
3. Logstash applies the Elasticsearch template with ILM policy and writes to a managed
   rollover alias (`mobile-money-logs`), creating new indices every 30 days.
4. Kibana imports a starter dashboard automatically.

## ILM Policy Setup

Before running the ELK stack, deploy the ILM policy to Elasticsearch:

**On Unix/Linux/macOS:**

```bash
sh elk/scripts/apply-ilm-policy.sh
```

**On Windows PowerShell:**

```powershell
powershell -File .\elk\scripts\apply-ilm-policy.ps1
```

For container Elasticsearch, set the URL:

```bash
ELASTICSEARCH_URL=http://elasticsearch:9200 sh elk/scripts/apply-ilm-policy.sh
```

The policy rolls logs over after 30 days and deletes them after 90 days to save storage.

In local development, the structured log mirror also rolls by size into dated
shards and compresses archived shards as `.gz` files so the working log
directory does not grow without bound.

## Log Schema

Every production log line from `src/utils/logger.ts`'s `jsonFormat` is a
single-line JSON object (NDJSON) with these required fields:

- `time` - ISO-8601 timestamp (Filebeat/Logstash map this as the event's
  `@timestamp`)
- `level` - uppercase log level (`INFO`, `WARN`, `ERROR`, ...)
- `service` - the emitting service name
- `msg` - the log message, when one was provided

Everything else (`instance_id`, `trace_id`, request metadata, `err.name` /
`err.message` / `err.stack`, etc.) is additional structured metadata merged
into the same object. A multi-line stack trace is escaped into the `err.stack`
string value, not emitted as raw lines, so it never breaks NDJSON framing -
each log line stays exactly one line on the wire.

Run `scripts/verify-logging.sh` (requires a local `npm run build` first) to
check this against the real built output, or see
`tests/monitoring/logSchema.test.ts` for the equivalent unit-level checks.

## Useful Queries

- `event.dataset : "http.request"`
- `log.level : "error"`
- `message : "*timeout*"`
- `path : "/health"`

## Traffic Dashboard

The imported dashboard is `Mobile Money Observability`.

It includes:

- Request volume over time
- HTTP status code breakdown

## Notes

- This setup disables Elasticsearch security for local development.
- The log template maps `log.level` as a keyword and `message` as full text for
  fast filtering plus free-text search.
