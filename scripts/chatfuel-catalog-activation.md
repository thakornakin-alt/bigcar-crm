# Review the disabled Catalog reader before activation

The reported installation is `stage_chatfuel_catalog_read_access_disabled` in project `ufwmwkqnsvxpftfrdise`. The Catalog roles and `public.catalog_read_store(text)` already exist. The gateway role has no Catalog membership and the RPC has the zero UUID. Preserve this state until the following review is complete.

The currently requested route is [the dedicated PostgreSQL reader](chatfuel-catalog-postgres.md). Review that route first. The OIDC activation below is retained as a separate, inactive option.

## Issuer recommendation

Use the existing team-scoped Vercel issuer, `https://oidc.vercel.com/thakornakin-8081s-projects`, as the **workload identity** if the owner already operates an approved credential exchange that can accept it. A historical Vercel token was inspected for claims only and confirmed the team issuer, a workload-shaped subject, and no database `role` claim. The historical token is expired and is never used by this runner. Vercel renews the workload assertion at runtime. Exchange policy must verify the Vercel signature, exact issuer, audience and project/environment subject before issuing a separate Catalog JWT. Changing a Vercel token's audience alone does not supply the Catalog UUID subject or `bigcar_catalog_reader` role. [Vercel token claims](https://vercel.com/docs/oidc/reference) · [Vercel audience exchange](https://vercel.com/changelog/custom-oidc-token-audiences)

For the prepared DPAPI runner, prefer a machine-only issuer the organization already operates that can mint the reviewed Catalog token via Client Credentials. Keep the current Windows host and existing scheduler for dry runs. No new provider, broker, Vercel project or paid integration is needed if a compatible issuer and the required read-only data endpoints already exist. No compatible existing exchange or machine issuer has been verified for this workspace. Hold activation if the owner cannot confirm one. Do not register raw Vercel JWTs as Catalog database credentials, add an issuer with broad role claims, or move database or Chatfuel secrets to a Preview deployment.

## Review required before any live change

1. Have the owner confirm that Vercel Production points to the same Supabase project. In that project, run [the read-only activation review](../supabase/catalog-activation-review.sql) and [the role audit](../supabase/catalog-role-audit.sql). Review the RPC definition and 4-key RLS predicate, compare the effective permissions against the project's actual exposed API schemas, and record the definition digest. The project's connection was reported by the owner. This change did not query its database or verify its live ACLs.
2. Use an approved machine-only OIDC issuer that supports asymmetric JWTs and Client Credentials. Keep this identity separate from CRM logins. The issuer must fix the subject UUID, role `bigcar_catalog_reader`, and Catalog audience in its client policy. Use a five-minute token with a single audience. Ensure this issuer cannot issue tokens accepted as existing app-user roles or privileged database roles. Review issuer trust and verify a normal CRM session in a non-Production environment before adding trust to the target project. Prefer an issuer already approved for that project. Do not rotate project-wide JWT signing keys, change an Auth hook, or provide any project signing key to the Catalog runner. [Supabase Custom OIDC](https://supabase.com/docs/guides/auth/third-party/custom-oidc)
3. Review [the activation transaction](../supabase/catalog-activate-existing.sql) with its four values filled in from the approved machine identity and preflight. Review its exposed schema list against the project. The transaction checks the exact disabled RPC digest, rechecks effective reader privileges, replaces the existing definition in place to bind subject, issuer and audience, and grants role switching to the gateway only at the end. An unexpected function signature, access path or prior activation aborts the transaction. The full installer is for a fresh test database and must not be reapplied to this staged installation.
4. After separate authorization, test using the machine token. GET only the allowlisted RPC keys and check the projection. Verify that another subject, issuer or audience, an unrelated key, and a direct table GET are denied. Check that no CRM table or active sales or booking state is changed. The rollback is to revoke `bigcar_catalog_reader` from `authenticator`, disable the issuer's machine client, and restore the saved disabled RPC definition if desired.

## Renewable runtime credentials

Provide these through the reviewed runtime's secret store. The machine issuer retains its signing key. The runner exchanges the client credential at the approved HTTPS token endpoint using `client_secret_post`, caches tokens only in memory, and requests a new JWT before expiry. The issuer policy sets the audience. The runner checks the role, subject, issuer, single audience, expiration and maximum lifetime; Supabase checks the signature.

- Supabase runtime settings are `CATALOG_SUPABASE_PROJECT_REF`, `CATALOG_SUPABASE_ORIGIN`, and `CATALOG_SUPABASE_PUBLISHABLE_KEY`. The origin must match the confirmed project.
- Machine issuer settings are `CATALOG_OIDC_ISSUER`, `CATALOG_OIDC_TOKEN_ENDPOINT`, `CATALOG_OIDC_CLIENT_ID`, `CATALOG_OIDC_CLIENT_SECRET`, `CATALOG_OIDC_SUBJECT`, `CATALOG_OIDC_AUDIENCE`, and `CATALOG_OIDC_SCOPE`.
- Google Sheets uses `CATALOG_SHEETS_ID` plus `CATALOG_SHEETS_CLIENT_ID`, `CATALOG_SHEETS_CLIENT_SECRET`, and `CATALOG_SHEETS_REFRESH_TOKEN` for a grant with only `spreadsheets.readonly`. Gmail uses corresponding `CATALOG_GMAIL_*` values with only `gmail.readonly`. Gmail refresh is requested only if RT must be recovered from the checksum-matching stock attachment. [Google offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)
- The booking reconciliation job supplies the independent coverage JSON over the owner-approved `CATALOG_CHANNEL_COVERAGE_URL` with `CATALOG_CHANNEL_COVERAGE_READ_TOKEN`. Where Legacy is active, approve its read-only HTTPS source via `CATALOG_LEGACY_REALTIME_URL` and `CATALOG_LEGACY_REALTIME_READ_TOKEN`; otherwise require independent evidence of inactivity. See the [coverage format and CRM checks](chatfuel-catalog-preview.md#direct-crm-read). The automation stops on missing or stale evidence or a mismatch, including a store that appears empty when independent reservations exist.
- If independent evidence already lives at separate read-only HTTPS endpoints, configure `CATALOG_CHANNEL_INVENTORY` as JSON in the runner's settings with the same inventory reference and review period. Each active channel has an `evidenceUrl`, a reference, and a `tokenSetting` naming a secret with the shape `CATALOG_EVIDENCE_<CHANNEL>_TOKEN`. Each endpoint returns only `checkedAt` and `blockedPlates`. An inactive channel supplies its approved reference and check time. The runner fetches the fresh evidence in parallel and reconciles it in memory, so this path needs neither a new aggregator nor an export file. Evidence must come from an independent source; copying the same Catalog RPC result cannot establish channel completeness.

## Existing CRM sources to reuse

The source map was rechecked against [the currently deployed CRM commit](https://github.com/thakornakin-alt/bigcar-crm/commit/e3fd2c1e4c6c636d6c0fcff8171b627d66b927f3). The owner reported correlated Stock Snapshot reads in Vercel and Supabase. Treat those logs as corroboration and confirm the project before enabling credentials.

| Feed | Existing source and check |
| --- | --- |
| Stock and RT | Google Sheets `StockInventory` is the confirmed stock source. Supabase `stock-snapshot.json` is an existing cache. Use the recorded import time and the exact RT column or the approved checksum-matched Gmail attachment via staging metadata. Gmail feed activity alone does not confirm stock. |
| LINE | The webhook writes `line-reservations.json`. Stock import and staging confirm can clear it. Reconcile with independently verified LINE reservation activity rather than treating an empty map as availability. |
| Realtime V2 and Legacy | V2 uses `realtime-booking-v2.json` and can update delivery records. The Legacy Gmail route still uses the local `realtime-booking.json` file path. Confirm whether it is active and use an approved read-only endpoint if it is; an empty V2 queue cannot verify Legacy inactivity. |
| CRM bookings and sales | `BookingReports` and `SalesReports` are existing Google Sheets records. `booking-delivery.json` carries linked workflow state, including V2 and delivery updates. Reconcile these by plate; do not create another booking or sales ledger. Check any separately operated channels with the source owner. |

## Scheduled dry run

After approval, use the existing Windows user that owns the DPAPI Chatfuel credential. Configure an owner-approved scheduler with the secret environment above, the feature checkout as its working directory, no overlapping runs, and a private destination for aggregate results. The scheduler can invoke:

```powershell
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1 -ScheduledDryRun
```

This path fetches the current Catalog only for comparison, reads stock and confirmed booking feeds directly, and generates counts and a plan fingerprint. It has no live apply entry point and does not accept a stock file, search query, or static access-token fallback. Publishing to Chatfuel is a separate approval and is not part of this scheduled mode. No scheduler or issuer has been configured by these files.

## Local verification

The 26-case suite covers automatic credential renewal, direct and consolidated evidence endpoints, Google read-only scopes, existing-RPC activation without a new function identity, wrong issuer and audience rejection, effective database privileges, stock eligibility and the mock-only Preview route. SQL tests use a local PostgreSQL-compatible database. Network behavior is tested with fixtures.

```powershell
node --test tests/chatfuel-catalog-machine-auth.test.mjs tests/chatfuel-catalog-crm-source.test.mjs tests/chatfuel-catalog-permissions.test.mjs tests/chatfuel-catalog-preview.test.mjs tests/chatfuel-catalog-recommend.test.mjs tests/chatfuel-stock-route.test.mjs
```
