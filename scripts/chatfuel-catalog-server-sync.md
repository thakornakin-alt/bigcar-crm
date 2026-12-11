# CRM server Catalog dry run

The proposed runner lives in the existing CRM backend. It reuses its JSON Store data access layer for booking state, import integrity, stock version/snapshot, and one small job/status record. CRM sheets are read with an approved Sheets read-only grant because the Apps Script report history can truncate rows or initialize sheet structure. The runner does not use an external PostgreSQL login, OIDC exchange, or the staged Catalog RPC. Leave that RPC disabled.

## Process and safeguards

1. The owner imports and confirms stock as usual. Existing successful import, booking, cancellation, sale, delivery and LINE paths request a background dry run. The Vercel invocation keeps the task alive with `waitUntil`. Scheduling or Catalog source failures cannot replace the existing successful HTTP response. The server feature is off by default and cannot run in Preview. The existing daily LINE reminder invocation also requests a separate Catalog check when enabled. It retains its reminder behavior and schedule. The admin endpoint can queue a manual dry run.
2. The runner checks the confirmed import version and import integrity before reading StockInventory. It requires the expected count, matching normalized plates/status/display fields for a same-version cached snapshot, and workbook timestamps close to the recorded import. If the CRM stock page never built that snapshot, the runner reconstructs a version-bound view in memory from confirmed StockInventory. It never overwrites the CRM cache with a reduced Catalog shape. The runner rechecks the marker and import integrity before returning the plan. A future-dated, incomplete, superseded or more-than-48-hours-old import stops the run.
3. RT and PDI come from the approved Gmail workbook with an explicit RT column. Staging confirmations use the recorded attachment SHA-256 when it matches the import. For a direct import without matching staging metadata, the fallback requires the exact confirmed filename, approved sender and subject, attachment received during the 48 hours before confirmation, and an exact match of normalized plates and statuses. Distinct matching attachments are treated as ambiguous. Delay7Days attachments and sheets are excluded. Numeric PDI zero is retained, including where the stock snapshot converted it to blank.
4. StockInventory status is the primary record. The runner also reads LINE, BookingReports, SalesReports, Booking Delivery, and Realtime V2. Empty LINE with a successful read is valid. Cancelled reports/queue records do not block a plate on their own. Another active record for the same plate still blocks it. Delivery cases awaiting finance are conservatively retained as reservations. The runner deduplicates by normalized plate. Existing reports may include open drafts, which are conservatively treated as blocking until reconciled. LINE is incomplete by business design. The owner verifies availability again before accepting a reservation. No per-channel fifteen-minute external coverage certificate is required by this server path.
5. Only products carrying the integration's valid signed identity are managed. Changing price or model text keeps the same normalized plate identity. A matched unavailable item becomes an availability-off update; it is not deleted. An unrelated product is never modified. Re-opening an eligible plate updates the same item. The prospective payload explicitly allows model, registration year, plate, color, gear, mileage, RT price, parking branch, vehicle group and reviewed customer disclosures. It excludes raw PDI, VIN, engine number, customer, staff and cost fields.
6. A compare-and-swap job lease coalesces concurrent events. A result from an older generation cannot replace a newer one. Failure clears the previous ready plan, records a safe error code and calculates how many signed offers should be suspended, when Catalog could be read. The next successful source event, an admin check, or the daily retry can re-read the sources. Retry eligibility backs off by one, two, four, eight, sixteen and thirty-two minutes. These are retry eligibility times, not guaranteed polling intervals. No Catalog mutation is wired to this server job. Before authorizing any live publisher, verify the availability-off plan and confirm an operator procedure to suspend managed offers if the Chatfuel API itself is unavailable. An API outage prevents confirming that remote items were suspended.

## Configuration and owner view

- Leave `CATALOG_SERVER_DRY_RUN` unset until owner approval. Use `manual` for the first admin-triggered check on the existing Production CRM server. The check writes a job status record to `chatfuel-catalog-dry-run.json`; approve that operational write explicitly before clicking the button. Import, booking, sale, LINE and cron triggers are gated separately and require `1`. Keep Catalog secrets Production-only. Use the existing configured Supabase provider.
- Store the existing Chatfuel Editor token as `CATALOG_SERVER_EDITOR_TOKEN` in a Production-only server Secret Store. Use `CATALOG_SERVER_BOT_ID` and a distinct stable secret `CATALOG_SERVER_IDENTITY_SECRET`. Keep the identity secret stable across later approved deployments. Avoid putting credentials in public environment names, source, Git or logs.
- Google settings are `CATALOG_SHEETS_ID` and dedicated `CATALOG_SHEETS_CLIENT_ID`, `CATALOG_SHEETS_CLIENT_SECRET`, `CATALOG_SHEETS_REFRESH_TOKEN`, with corresponding `CATALOG_GMAIL_*` values. These grants are scoped to read-only Sheets and Gmail. Optional `chatfuel-reviewed-stock.json` uses the existing store and holds approved decisions keyed by plate, exact PDI and stock version. A yard approval includes an expiry and otherwise remains excluded. No records were provisioned in Production for this implementation.
- The owner view is `/admin/chatfuel-catalog`. It reports the last check, totals, add/update/pause/unchanged counts, exclusions and errors. `GET /api/admin/chatfuel-catalog` reports the same status and POST requires both a CRM admin session and a same-origin request. After the page queues a check, return to the owner view and refresh to see its outcome. A failed verification or expired stock must be treated as paused. The UI does not enable Chatfuel or send any message.

### Owner setup after approval

1. In Google Cloud, enable the Sheets API and Gmail API for the approved OAuth clients. Request offline consent separately for `https://www.googleapis.com/auth/spreadsheets.readonly` and `https://www.googleapis.com/auth/gmail.readonly`. Use identities with access to the intended spreadsheet and RT mailbox. The server validates that each refreshed token returns only its requested scope. Keep the OAuth client credentials and refresh tokens in the owner's password manager until provisioning.
2. In the `bigcar-crm` Vercel project, open **Settings → Environment Variables**. Select **Production** only. Add `CATALOG_SERVER_BOT_ID` and `CATALOG_SHEETS_ID` as Config. Add `CATALOG_SERVER_EDITOR_TOKEN`, `CATALOG_SERVER_IDENTITY_SECRET`, and each `CATALOG_SHEETS_*` and `CATALOG_GMAIL_*` OAuth setting listed above as Secret. Use the Virtual User Editor token, and generate a distinct stable identity secret with at least 32 characters. Enter values directly into the dashboard from the secure source. Keep the feature flag unset until the approved release.
3. Audit the existing Preview targets for `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Scope metadata confirms that both are currently assigned to Production and Preview. Assign Preview a separate non-production backend or fixture configuration before removing its Production credential access, and validate the new Preview. Review previously deployed Preview builds and coordinate any necessary key rotation with the existing CRM owner. The feature gate protects the Catalog worker, while Preview scope controls whether other CRM code can receive the credential.
4. For the separately approved release, set `CATALOG_SERVER_DRY_RUN` to `manual` for Production only. After the authorized deployment and approval to record job status, sign in as a CRM Admin and run one check. Review the counts and expiry in `/admin/chatfuel-catalog`. Continue verifying availability in the CRM before accepting a booking.

If the Editor token only exists in Windows DPAPI, use the same Windows user that created it. After verifying the Vercel CLI is signed in and linked to `bigcar-crm`, run this once after approval. It passes the token to the CLI over standard input without printing it or saving a plaintext file. Use Vercel CLI 59.6 or later for `--type secret`.

```powershell
$vault = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BigCarCRM\Chatfuel'
$tokenFile = Join-Path $vault '6b159498d7ad5107333bc747.dpapi'
$editor = ConvertTo-SecureString -String ([IO.File]::ReadAllText($tokenFile))
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($editor)
try {
  [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) |
    vercel env add CATALOG_SERVER_EDITOR_TOKEN production --type secret
  if ($LASTEXITCODE -ne 0) { throw 'Vercel did not save the Editor credential.' }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  $editor.Dispose()
}
```

[Google OAuth web server flow](https://developers.google.com/identity/protocols/oauth2/web-server) · [Vercel Config and Secret variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables) · [Supabase API keys](https://supabase.com/docs/guides/api/api-keys)

## Verification, costs and rollback

On 11 December 2026, the read-only check matched 479 StockInventory rows against the confirmed snapshot and Gmail RT workbook. Of 176 rows marked `รอขาย`, five distinct plates were blocked by reconciliation across the five booking and sale feeds, leaving 171 eligible for the local plan. The workbook contained 86 yard vehicles, 184 booked-status vehicles, 33 sold, 222 nonzero PDI notes, 257 PDI zeros and 25 invalid or missing RT prices. These counts overlap. V2 returned three cancelled records, with its last update in July. This check provides no assurance that every reservation was entered in the CRM. The DPAPI Editor credential separately confirmed four products in the live Catalog. The local eligible count does not establish actual additions, updates or pauses against those four products. The server needs its own approved credentials and signed identity to calculate that delta.

The branch includes fixture and mock checks for RT provenance, Delay7Days, PDI zero, new and changed inventory, booking/cancellation/sale, repeats, version races, unavailable sources, expiry and payload isolation. The server Dry Run was not enabled on Production. No real Catalog mutation was executed.

Baseline comparison on Node 24 used detached checkouts of `origin/main` (`e3fd2c1`, 16/18) and the prior integration (`edd37c4`, 10/18). Both exposed the stale same-name duplicate fixture and the bare Node runner's inability to resolve `@/lib` in the Outbox. The integration also introduced a Next.js build error on Booking Delivery through the Catalog worker's default `xlsx` imports. This failed five HTTP checks and their parent suite. The namespace imports match the existing CRM import implementation. Booking and Sales business logic remains intact. The Apps Script booking duplicate matcher still uses its own ID-first rule. Alignment between the two matchers is outside this release.

Run alias-dependent tests with the pinned TypeScript runner from the repository root. Use Node directly for the other `.mjs` tests and run the fixture HTTP tests serially because the Next.js development servers share `.next`.

Release verification passed 68 native Node checks and 47 TypeScript runner checks. These include an authenticated Delivery update and cancellation in a temporary JSON store, and Admin route checks for the CRM role, origin and disabled Preview state.

```powershell
$env:DATA_PROVIDER = 'json'
$env:BIG_CAR_STORE_PROVIDER = 'json'
$env:GOOGLE_APPS_SCRIPT_URL = ''
$env:SUPABASE_URL = ''
$env:SUPABASE_SERVICE_ROLE_KEY = ''
$tests = (Get-ChildItem tests -File | Where-Object {
  $_.Name -match '^(chatfuel-.*|stock-import-mobile-actions|sales-report-booking-race|sales-report-real-duplicate|booking-report-duplicate-identity|booking-delivery-auth-compatibility)\.test\.mjs$'
}).FullName
node --test --test-concurrency=1 $tests
npm exec --yes --package=tsx@4.21.0 -- tsx --test tests/realtime-booking-outbox.test.mjs tests/line-reservations.test.ts tests/booking-delivery-foundation.test.ts tests/booking-delivery-v2.test.ts tests/stock-export-reliability.test.ts tests/chatfuel-stock-fixture.test.ts
```

This design adds no database instance, external PostgreSQL login, OIDC vendor or separate scheduler. It reuses the configured daily cron rather than assuming the team can schedule hourly. Each event can add Vercel function duration, Supabase JSON calls, Google API calls and a Chatfuel Catalog read; charges and rate limits depend on the current plan and volume. No plan upgrade or hourly cron is configured. [Vercel cron usage and pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)

Rollback after approval is to unset `CATALOG_SERVER_DRY_RUN`, revoke the server Catalog token if needed, and revert the feature commit. Existing stock and booking paths remain in place. The small job/status record can remain inert or be removed later by an authorized owner. If a future approved release actually writes Catalog data, review the signed managed items and suspend them using the approved availability-only procedure. Do not re-enable stale listings during rollback.

Changed areas are the Catalog planner/payload and Gmail validation, CRM event hooks/worker and owner status page, plus fixture coverage. The previous external credential and database SQL files are retained for reference and are not part of the proposed server activation.
