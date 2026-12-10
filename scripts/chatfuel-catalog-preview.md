# Big Car CRM Catalog Preview

Run the credential script in Windows PowerShell as the Windows user who will run Catalog reads.

```powershell
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1 -CreateVirtualUser
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1
```

The first invocation prompts for the bot Admin CLI token as a SecureString, checks for an existing teammate with the integration name, creates the Editor, and verifies a Catalog query. The second invocation reads the Catalog with the stored credential. Both commands log only status and product count. Windows DPAPI binds the credential in LocalAppData to the current Windows user and device. If the credential is lost after creation, use the Chatfuel Teammates page to identify the user and follow the official token rotation procedure before provisioning again.

## Read-only Catalog plan

### Production source verification before granting access

The Vercel alias `bigcar-crm.vercel.app` resolved to deployment `dpl_6yK8xYcsYviRaLaMyAkLtR9Y4rXi` at commit `e3fd2c1e4c6c636d6c0fcff8171b627d66b927f3`. Its code still uses all four Catalog store keys listed below. Vercel Production provider and table settings were `supabase` and `big_car_crm_store`. Runtime logs on that deployment showed reads of `line-reservations.json` and `stock-snapshot.json` from that table. The protected `SUPABASE_URL` prevented independent verification of the project reference. The database owner should compare only the project reference against `ufwmwkqnsvxpftfrdise` before applying permissions.

Use [catalog-source-audit.sql](../supabase/catalog-source-audit.sql) in the confirmed project with an already-approved read-only account. It reports missing keys separately from empty containers and returns timestamps and counts. The secondary query inventories related key names only. Both the direct stock import and staging confirm clear LINE reservations in the deployed code. Store counts and write timestamps are diagnostics and do not establish channel coverage.

The deployed legacy Gmail webhook can still feed `realtime-booking.json` through local file I/O. It does not route that data through the four Supabase keys. The Apps Script approval lookup can read the `Booking` tab with fallback to `BookingReports`; the `Booking List` lookup in this commit supplies commission group context. Confirm actual legacy usage and source coverage before treating either tab as a booking-status feed. The Storage Status and V2 dashboard GET routes can write or initialize local/database state, so they are excluded from the audit.

### Direct CRM read

The Windows command accepts `-CrmDryRun` for a memory-only plan. It uses the local DPAPI Chatfuel credential and the CRM reader configuration below. Use it only after the data owner has approved the Production read. The command sends only GET requests to CRM data providers and one read query to Chatfuel. It emits totals and exclusion reasons. It performs no imports, spreadsheet updates, LINE sends or Catalog mutations.

| Data | Existing path in source | Direct read |
| --- | --- | --- |
| Latest confirmed stock, status and PDI | Stock Import calls Gmail API for Excel/CSV, stages entries in `stock-import-staging.json`, then Confirm writes the Apps Script `StockInventory` sheet. Stock List also caches stock in JSON store snapshots. | Google Sheets API header and selected stock columns from `StockInventory`, including import timestamp. |
| RT price | Stock import and realtime booking normalize several headings into generic price fields. | Read the exact RT column if present. Otherwise match the latest confirmed Gmail staging entry by import timestamp and verify the original attachment checksum before taking the exact RT column. |
| LINE bookings | The LINE webhook records plate and active state in `line-reservations.json`. Confirming stock staging can clear this store. | Read the current store and cross-check separately against CRM and realtime bookings. Confirm whether any LINE channels are unrepresented or booking state can be lost on reset. |
| CRM bookings and deliveries | Apps Script uses `BookingReports`. The CRM delivery lifecycle uses `booking-delivery.json`. | Read plate/status columns and the existing delivery store. |
| Realtime bookings | Gmail matching and V2 queue use `realtime-booking-v2.json`. The legacy queue can read a separate local file from the CRM data directory. | Read the V2 store. Enable the legacy file only if operations still use it and the approved runner can access its current store. |
| Sales | Apps Script uses `SalesReports` and the delivery workflow carries delivery outcomes. Drive is used for documents/attachments. | Read plate/status columns. Reports with cancellation/deletion status are excluded from blocking. Other report statuses conservatively block the plate, including drafts. |
| Automatic jobs | Realtime booking has Gmail sync/webhook and an auto-sync path. Stock sync is invoked by the stock-import screen in this checkout and confirmation is a separate action. The Vercel cron defined here is for LINE reminders. | Read current state. Do not run existing import, sync, or notification actions as part of the Catalog reader. |

For Google Sheets, provision an identity with Viewer access to the existing workbook and an access token with `spreadsheets.readonly`. Provide `CATALOG_SHEETS_ID` and `CATALOG_SHEETS_READ_TOKEN`. The existing Apps Script getter can ensure headers or initialize sheets and has a report-history result cap, so the direct reader uses Sheets GET requests for complete, selected columns.

For Supabase, use [catalog-role-audit.sql](../supabase/catalog-role-audit.sql) to inspect effective table, column, sequence, routine and membership privileges. Review the project's real exposed schema list and add any additional schemas to the audit and migration gate. The audit includes implicit grants from PUBLIC. Existing privileges of `authenticated` are left intact and are not used by the Catalog credential.

The existing disabled migration is reviewed and enabled in place using [the activation runbook](chatfuel-catalog-activation.md). Do not re-run [catalog-read-access.sql](../supabase/catalog-read-access.sql) on that project. The dedicated role is `bigcar_catalog_reader`. It is not a member of `authenticated`, `anon`, `service_role`, or the function owner. Activation blocks API access if the connector could reach an additional relation, routine, sequence, or schema-creation privilege. Re-run the audit after changing database grants, exposed schemas, or default privileges.

Supply the confirmed `CATALOG_SUPABASE_PROJECT_REF`, matching `CATALOG_SUPABASE_ORIGIN` and `CATALOG_SUPABASE_PUBLISHABLE_KEY`. Scheduled runs use a renewable machine credential from the approved issuer. For manually executed tests only, the reader also accepts a short-lived machine JWT via `CATALOG_SUPABASE_READ_TOKEN`. An ordinary Supabase Auth token, Service Role, or secret API key is rejected. The runner calls GET `/rest/v1/rpc/catalog_read_store`. The separate function owner has SELECT on the required columns and row-level access to four keys.

If Google Sheets lacks the explicit RT column, provision `CATALOG_GMAIL_READ_TOKEN` with `gmail.readonly` for the existing stock mailbox and authorize the staging store key. The runner fetches only the candidate email around the confirmed staging time and uses only the checksum-matching workbook. The approved runtime supplies token refresh.

Set `CATALOG_EXTRA_CHANNELS` to the confirmed list of extra feeds. The direct command supports `["legacy-realtime"]` with the approved Legacy evidence URL or an existing local fixture for manual tests, or `[]` when Legacy is independently verified inactive. Add any other operational feed adapters before running. The scheduled mode requires HTTPS evidence endpoints and does not use manually exported stock or channel files. No scheduler or Production credentials are configured by this change.

`CATALOG_CHANNEL_COVERAGE` points to a private JSON document from the independent reconciliation process. It contains `inventoryReference`, `inventoryReviewedAt`, `inventoryValidUntil`, and `channels`. Each channel entry has `name`, `state`, `method: "authoritative-reconciliation"`, `reference`, and `checkedAt`. Active entries also contain the independently reconciled `blockedPlates` and must be checked within 15 minutes. Include LINE, CRM bookings, V2 realtime bookings, CRM sales, Legacy (active or verified inactive), and every extra feed. Obtain references and plate sets from the corresponding authoritative feed or reconciliation record. A fresh store or a copied store count is not evidence. Empty stores are accepted only when the separate authoritative result is also empty. A missing/expired inventory, omitted channel, or plate mismatch stops the plan.

The stock gate accepts `รอขาย` and `พร้อมขาย`, subject to sale permission and reconciled reservation/sale status. `รอขาย-ลาน` requires individual approval. The 48-hour gate uses the recorded import time. A missing or unverified booking feed stops the direct plan.

The internal stock package preserves the complete PDI note. Customer output shows model, year, plate, color, gear, mileage, RT price and parking location. Reviewed material defects appear in the customer output. Minor verified observations appear in responses to direct condition questions. For an unreviewed note, the result asks sales to verify and disclose material defects before the purchase decision. PDI `0` means no important issue was found in the structure, engine or gearbox and implies nothing about mileage or cosmetic condition. PDI alone never removes a vehicle from eligibility.

For direct CRM reads, `CATALOG_REVIEWED_CONDITIONS` optionally points to an approved JSON array outside the checkout. Each entry has `plate`, the exact `pdiNote`, the current import's ISO `importedAt`, and optional `conditionReview`. For a yard approval, set `yardApproved: true` and explicit timezone-qualified `yardApprovalExpiresAt` (such as `2026-12-11T18:00:00+07:00`). The plate, note and import must match, and the approval stops at the exact timestamp. `conditionReview` has `verified: true`, `classification` (`surface-rust-verified`, `corrosion-verified`, `hood-removed-verified`, or `other-reviewed`), and two arrays of approved customer wording, `materialDefects` and `otherFacts`. The corrosion classification requires a material disclosure. This input has no Production writeback.

Use `-SearchQuery` with `-CrmDryRun` or `-StockPackage` to preview customer results. The query combines group, model, trim, engine, gear, price, year and mileage. For example, `กระบะแคป Hilux Revo 2.4 รุ่นย่อย Smart เกียร์ธรรมดา งบไม่เกิน 5 แสน ปี 2564 เลขไมล์ไม่เกิน 8 หมื่น`. Structured searches accept `vehicleGroup`, `model`, `trim`, `engine`, `gear`, `minPrice`, `maxPrice`, `year` or `minYear`/`maxYear`, and `minMileage`/`maxMileage`. Search returns every match. When enabled, other gear alternatives must meet all non-gear constraints. Condition sorting ranks reviewed PDI first and mileage second. Price sorting uses RT price first.

### Local exports

Prepare a folder with approved local exports, then build a package outside the checkout. The exporter only reads the inputs and creates a new output file. It rejects missing channels and existing output files.

```powershell
node .\scripts\chatfuel-catalog-export.mjs 'C:\private\approved-exports' 'C:\private\catalog-stock-package.json'
```

The input folder has the following files.

- `stock-snapshot.json` and `stock-snapshot-version.json` hold the stock and version marker described below. Preserve the raw RT column, internal PDI text, parking location, and vehicle group where supplied. Keep this internal package private.
- `channels.json` contains `expectedSources` with any extra feed names and `coverage` in the same format as the direct reader. Use lowercase filenames such as `branch-orders.json`.
- `line-reservations.json` contains the CRM export's `byPlate` object with `active` and `plateNormalized`, with `capturedAt` and `complete` added by the export source. Use the time the full feed was captured. Old active bookings remain active until canceled.
- `crm-bookings.json`, `realtime-bookings.json`, `crm-sales.json`, and each extra feed file contain `capturedAt`, `complete`, and `blockedPlates`. Derive these from the authoritative booking and sales records. The CRM booking and sales reports use report-history data. Realtime coverage must include queues and the Gmail-derived flow wherever active. Signed or delivered sales must block the plate even if stock still shows it as ready.

```powershell
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1 -StockPackage 'C:\private\catalog-stock-package.json'
```

Keep this JSON file outside the checkout. Supply the following fields from approved read-only exports.

- `stock` contains `version`, `updatedAt`, `total`, and `vehicles`. Include the original `ราคาเสนอขายRT` column and an explicit `pdiNote` value for each ready vehicle. A normalized `salePrice` can come from several CRM columns, so use the original RT export. Provide the standard stock fields `plate`, `status`, `brand`, `model`, `year`, `mileage`, `color`, `gear`, and `parkingLocation`.
- `marker` contains the matching stock `version` and `updatedAt`. The snapshot and marker must be complete and at most 48 hours old.
- `sources` contains one entry per booking and sales feed. Include `line`, `crm-bookings`, `realtime-bookings`, and `crm-sales`. Supply any extra booking feeds such as branch orders through `expectedSources`. Map each source to `name`, `capturedAt`, `complete`, and `blockedPlates`. Use only active bookings and sold plates requiring exclusion, and include all applicable realtime inputs such as Gmail and V2 queues. Each export must be current within 15 minutes. An empty array represents a checked feed with zero blocking entries.
- `expectedSources` is the array of any additional channel names. Confirm this list against operations before preparing data. Code inspection can identify CRM flows but cannot verify which offline or external channels are in active use.

Read the source snapshots directly from an approved export location. The existing stock list and realtime-booking routes can refresh or initialize stores, so they are unsuitable for this read-only workflow. Use only plate and status for booking reconciliation. Keep customer information and original booking messages out of the package.

The plan returns counts and an approval fingerprint. The command uses only a Catalog query. The signed product marker lets future runs recognize integration-owned items without relying on the ID returned by the create mutation. Keep the DPAPI-protected identity secret alongside the token on the same Windows profile. A different identity secret represents a different integration namespace. The library's write path is covered by tests with a simulated API. Publishing requires separate authorization and a reviewed current plan.

The exclusion counts assign one reason per vehicle. Status on the stock row takes precedence. A plate blocked by multiple feeds is counted under sales first, then LINE, CRM bookings, realtime bookings, and additional channels in manifest order.

- [Chatfuel Virtual Users](https://chatfuel.com/docs/public-api/virtual-users)
- [Chatfuel Catalog API](https://chatfuel.com/docs/public-api/bookings-and-catalog)
