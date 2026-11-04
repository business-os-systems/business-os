# Platform migration status

**Recorded**: 2026-11-02

| Field | Value |
|---|---|
| Merged in | PR #258 (`36e4592`) |
| Branch | `dev` |
| Last deploy workflow run | None after the #258 merge |
| Deployed dev DB | Not verified after #258 |
| Platform migrations added | `20261029150000_audit_append_trigger`, `20261029160000_audit_pending_check`, `20261029170000_audit_search_path` |

The three audit migrations are applied and verified on the local development database. They are merged to `dev` but have **not** been verified on the deployed dev database because no deploy run has happened after the #258 merge.

## Required action

1. Update `deploy-dev` to the #258 merge commit (`36e4592`).
2. Run the deploy workflow.
3. Run `deploy/platform/verify-migrations.sh`.
4. Record the deploy run id and the five applied migrations.

## Pre-deploy checks

- The migration owner must be able to `CREATE EXTENSION pgcrypto`.
- No audit row may have `"recordHash" = 'PENDING'`; the second migration adds a check constraint and will fail if one exists.
- The third migration only changes `platform.fn_audit_append`'s `search_path` to `pg_catalog, platform`.

The workflow runs `prisma migrate status` after `prisma migrate deploy` and checks a real `app_platform` connection.
