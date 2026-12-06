# Attio HTTP deployment

[Back to the README](../README.md) · [SQL reference](reference.md) · [Development](development.md)

## Single-host HTTP deployment

The supplied deployment uses one worker host with persistent VGI state. It does
not provide distributed job execution or automatic replay after failure.

```sh
export ATTIO_HTTP_TOKEN="$(openssl rand -hex 32)"
export VGI_SIGNING_KEY="$(openssl rand -hex 32)"
# Keep these values stable in your deployment's secret store across restarts.
docker compose up --build -d
```

The service binds host port 8000 on loopback, runs as the unprivileged `bun` user,
and stores SDK state in the `attio-state` volume. The container filesystem is read-only
apart from that volume and temporary storage. Place TLS termination in front if
remote access is required. Non-loopback worker listeners refuse to start without
a stable signing key and authentication (ATTIO_HTTP_TOKEN or Orchard hosted auth).

The worker access token is separate from the Attio API credential:

```sql
ATTACH 'attio' AS crm (TYPE vgi,
  LOCATION 'http://127.0.0.1:8000',
  bearer_token '<worker access token>',
  TOKEN '<Attio API token>');
SELECT count(*) FROM crm.objects.companies;
```

Both credentials are redacted in catalog options. `/health` is a liveness check;
it does not verify Attio availability or permissions. Loopback development workers
can still run without HTTP authentication. Multiple hosts behind a load balancer
have not been qualified; use the single-host deployment for this release.

Read the [write and recovery semantics](reference.md#sql-writes) before running
bulk mutations. Staging storage can retain CRM values after a crash. Restrict
access to the state volume; stop all workers and clients before replacing it,
then recreate existing attachments.
