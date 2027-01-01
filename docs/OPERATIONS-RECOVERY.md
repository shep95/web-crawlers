# Corpus backup, migration and recovery runbook (v1)

Scope: SQLite single-node and PostgreSQL replicas. A backup is only usable after a restore into an isolated database passes integrity, provenance and search checks. These examples assume operator-approved, private storage and authorized access. Do not publish backups, credentials, corpus contents or logs.

## Before a deployment

1. Record the current Git commit, database engine/version, app schema migration IDs, redaction/retention configuration, and a database-specific restore point. Keep secrets in the approved secret store; never include connection strings in the manifest. Keep the previous application binary available.
2. Pause new discovery/crawlers and wait for in-flight claims to settle; optionally disable writes for a consistent operational checkpoint. Keep API readers on the old version if safe. Verify adequate space for a complete independent restore. Do not restore over a running or live database.
3. Produce a consistent backup, encrypt it per organizational policy, restrict file access, and record its SHA-256 and timestamp. Align retention with source rights and deletion policy. A backup may contain historical data that current filtering would refuse; access is restricted and restore must not re-publish withdrawn data.

### SQLite

Use the SQLite CLI online backup API rather than copying a live WAL database. Example with operator-chosen paths:

```sh
sqlite3 /approved/source/corpus.db ".backup '/approved/backup/corpus-2026-12-31.db'"
sqlite3 /approved/backup/corpus-2026-12-31.db "PRAGMA integrity_check; PRAGMA foreign_key_check;"
```

Expected: integrity returns exactly `ok`; foreign key check returns no rows. Record migration IDs with `SELECT id, applied_at FROM data_migrations ORDER BY id;`. For a standalone restored copy, stop any writers to the destination and use `.restore` into a new, unused path, not the existing production file. Do not pair a restored database with old WAL/SHM files.

### PostgreSQL

Use a compatible `pg_dump` and `pg_restore` and authenticated service configuration. Example names are placeholders; no credentials on command lines:

```sh
pg_dump --format=custom --file=/approved/backup/corpus.dump --dbname=service=corpus_backup
pg_restore --list /approved/backup/corpus.dump
pg_restore --exit-on-error --single-transaction --no-owner --dbname=service=corpus_restore_isolated /approved/backup/corpus.dump
```

The target must be an empty, isolated database, owned by the appropriately privileged restore role. The custom-format dump includes table data, sequences, constraints and index definitions; cluster-global roles and replication/PITR setup require separate provisioning. For large installations, plan restore capacity/time and use your tested managed database snapshot/WAL recovery procedure. Do not use `--clean` against production.

## Recovery verification

Run on the isolated restored database, with crawlers and external egress disabled. Compare against the captured source checkpoint:

- Migration ID list; row counts for resources, snapshots, observations, relationships, transitions, resource_coverage, and the actual search storage (SQLite corpus_fts or Postgres corpus_docs and corpus_titles).
- A small deterministic fixture of permitted resources: IDs, snapshot content hashes, observation evidence/source references, category counts, lifecycle history and search results.
- Check orphan observations and coverage. Example compatible SQL:
```sql
SELECT COUNT(*) FROM observations o LEFT JOIN snapshots s ON s.id=o.snapshot_id WHERE s.id IS NULL OR s.resource_id<>o.resource_id;
SELECT COUNT(*) FROM resource_coverage c LEFT JOIN resources r ON r.id=c.resource_id WHERE r.id IS NULL;
SELECT COUNT(*) FROM resources r WHERE r.snapshot_count<>(SELECT COUNT(*) FROM snapshots s WHERE s.resource_id=r.id);
```
- Use synthetic known fixtures to check indexed search results and ensure restricted/withdrawn records are not searchable. Replay any legally required takedowns that occurred after the checkpoint before restoring public access. Historical backups are not permission to redistribute.
- Start the exact target version against the isolated copy, verify migration completion and repeated startup idempotence. A migration marker is not a substitute for checking actual rows. PostgreSQL lifecycle marker records schema readiness; background lifecycle/facet/vector work is separate.
- Record actual restore duration, check results, resource counts, known discrepancies, and operator sign-off. Do not switch production until these pass. Retain the old database until rollback window closes under approved retention.

## Migration failure handling

SQLite now runs startup data/schema-column changes in one immediate transaction after base schema creation. Lifecycle repair v2 backfills rows left null by the old marker-first path. PostgreSQL runs schema and content refresh migrations transactionally while holding a session advisory lock, rolling back and retrying only confirmed transient lock/deadlock failures. On uncertain commit or connection loss, reconnect and inspect actual migration markers and data before restarting. Existing content-text-v1 markers cannot retroactively prove the historical update succeeded; do not blindly reset every revisit schedule. Investigate against the previous checkpoint, or arrange a bounded refresh if needed.

For rollback of a schema-incompatible deployment, route traffic only after validating the pre-deployment restore or a tested forward fix. Never point the old binary at an incompatible database without compatibility checks. Recover outstanding leases with the application's normal recovery procedure, not manual state updates.

## Verification status

The repository fixtures and local synthetic SQLite recovery smoke test do not constitute a production backup/restore exercise. PostgreSQL restore and performance validation require a compatible database service and tools.
