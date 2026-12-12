# Herald

English | [简体中文](README_CN.md)

Herald is a single-user notification inbox and durable forwarding service. A Cloudflare Worker serves the React dashboard and HTTP API from one origin, stores messages in D1, and forwards them to Bark, ntfy, or Gotify on a scheduled scan.

A receipt succeeds only after the message, its routing decision, and all selected deliveries are committed. The dashboard shows delivery outcomes and can requeue failed deliveries individually or as a batch. Delivery is **at least once**: a provider may accept a request before Herald records the result.

In **Messages**, select **Failed deliveries** to find terminal failures across all receipt history without paging through unrelated messages.

## Run locally

Requires Node.js 24.22+ within the 24.x line and Corepack. From the repository root:

```sh
corepack pnpm@10.30.1 --dir frontend install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker exec cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local
```

Set the three [local test credentials](docs/07_operations.md#credentials), then run:

```sh
corepack pnpm@10.30.1 --dir worker dev --host 127.0.0.1
```

Open the loopback URL printed by the server and sign in with the management token. The included D1 binding is synthetic and for local use. The application does not import data from previous releases.

## Send

Configure a supported target and a routing rule or default. Use the separate ingest token:

```sh
curl --fail-with-body -X POST http://127.0.0.1:5173/api/ingest \
  -H "Authorization: Bearer $HERALD_INGEST_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Backup","body":"Backup completed","idempotency_key":"example-backup-1"}'
```

Use the port printed by the local server. An explicit `target_ids` list bypasses routing; otherwise Herald unions all matching rule targets and uses defaults only if no rule matches. A request using the same idempotency key and payload returns the original receipt even after routing changes. `201` means queued, not delivered.

The local server does not run the Cron schedule, so queued deliveries wait until you trigger a scan with `curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'`. Trigger another scan for each retry. While deliveries are due and no recent scan has completed, **Messages** shows a warning and **Connection** shows the scheduler status.

## Validate

Run the [local validation commands](docs/07_operations.md#validation). Tests use disposable D1 databases, synthetic credentials, and controlled provider responses.

## Docs

- [Worker package](worker/README.md) and [dashboard package](frontend/README.md)
- [Architecture](docs/02_architecture.md): receipt, scheduling, and delivery
- [Data model](docs/03_data_model.md): durable records and retention
- [API](docs/04_api_spec.md) and [generated OpenAPI](docs/openapi.yaml)
- [Security](docs/06_security_privacy.md): credentials, outbound checks, and privacy
- [Operations](docs/07_operations.md): local startup, health, and recovery
- [Repository guide](docs/09_repo_structure.md): source and generated artifact ownership
