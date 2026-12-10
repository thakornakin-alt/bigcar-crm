# Big Car CRM Catalog Preview

Run the credential script in Windows PowerShell as the Windows user who will run Catalog reads.

```powershell
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1 -CreateVirtualUser
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1
```

The first invocation prompts for the bot Admin CLI token as a SecureString, checks for an existing teammate with the integration name, creates the Editor, and verifies a Catalog query. The second invocation reads the Catalog with the stored credential. Both commands log only status and product count. Windows DPAPI binds the credential in LocalAppData to the current Windows user and device. If the credential is lost after creation, use the Chatfuel Teammates page to identify the user and follow the official token rotation procedure before provisioning again.

## Read-only Catalog plan

```powershell
powershell.exe -NoProfile -File .\scripts\chatfuel-catalog-credentials.ps1 -StockPackage 'C:\private\catalog-stock-package.json'
```

Keep this JSON file outside the checkout. Supply the following fields from approved read-only exports.

- `stock` contains `version`, `updatedAt`, `total`, and `vehicles`. Include the original `ราคาเสนอขายRT` column and an explicit `pdiNote` value for each ready vehicle. A normalized `salePrice` can come from several CRM columns, so use the original RT export. Provide the standard stock fields `plate`, `status`, `brand`, `model`, `year`, `mileage`, `color`, `gear`, and `parkingLocation`.
- `marker` contains the matching stock `version` and `updatedAt`. The snapshot and marker must be complete and at most 48 hours old.
- `sources` contains one entry per booking and sales feed. Include `line`, `crm-bookings`, `realtime-bookings`, and `crm-sales`. Supply any extra booking feeds such as branch orders through `expectedSources`. Map each source to `name`, `capturedAt`, `complete`, and `blockedPlates`. Use only active bookings and sold plates requiring exclusion, and include all applicable realtime inputs such as Gmail and V2 queues. Each export must be current within 15 minutes. An empty array represents a checked feed with zero blocking entries.
- `expectedSources` is the array of any additional channel names. Confirm this list against operations before preparing data. Code inspection can identify CRM flows but cannot verify which offline or external channels are in active use.

Read the source snapshots directly from an approved export location. The existing stock list and realtime-booking routes can refresh or initialize stores, so they are unsuitable for this read-only workflow. Use only plate and status for booking reconciliation. Keep customer information and raw notes out of the package.

The plan returns counts and an approval fingerprint. The command uses only a Catalog query. The signed product marker lets future runs recognize integration-owned items without relying on the ID returned by the create mutation. Keep the DPAPI-protected identity secret alongside the token on the same Windows profile. A different identity secret represents a different integration namespace. The library's write path is covered by tests with a simulated API. Publishing requires separate authorization and a reviewed current plan.

- [Chatfuel Virtual Users](https://chatfuel.com/docs/public-api/virtual-users)
- [Chatfuel Catalog API](https://chatfuel.com/docs/public-api/bookings-and-catalog)
