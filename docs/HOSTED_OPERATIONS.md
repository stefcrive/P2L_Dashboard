# Hosted operations and local development

Use https://p2l-dashboard.vercel.app for operations. `start_app.bat` opens this URL.

The Vercel project `p2l-dashboard` connects to `stefcrive/P2L_Dashboard`, production
branch `main`, root `frontend`. It installs with `npm ci --prefix ..` and builds
with `npm run build`. Test local changes, commit, and push to `main`; Vercel builds
that commit and updates production when the deployment succeeds.

`start_local.bat` retains the offline development launcher and existing PGlite
data. Run `npm ci` first after pulling dependency changes.

`start_cloud_dev.bat` starts a local frontend at http://localhost:3211 with the
operational Postgres database and private Blob files. Sign in with the IRMS account.
Saved changes affect live data. `start_cloud_dev.bat --check` performs a read-only
database connection check.

The cloud launcher reads database, Blob, and optional OpenAI settings from the
ignored `.env.cloud.local`. Refresh it with the authenticated Vercel CLI:

```powershell
npx vercel@65.7.0 env pull .env.cloud.local --environment=production --project prj_jRxUhxIWUPozVgyP37A7wv4D0nTa --scope stefanos-projects-caa52547
```

Secret values returned as `[SENSITIVE]` are not loaded. A local OpenAI key is needed
for assistant features if Vercel withholds that key. The launcher sets the non-secret
database mode and IRMS sign-in URL itself.

Code is synchronized through GitHub. Online local development and production use
the same records directly. Offline data remains separate; these launchers do not
merge or overwrite it. Automatic two-way offline synchronization is not implemented.

On 2026-10-29, the IRMS cloud account-store connection was blocked by Neon reporting
an exceeded quota. P2L authentication depends on that IRMS service, so the quota
must be resolved before cloud operations can be verified end to end.

## Database version 15 and recovery

Use Node 24 and the repository root. Run the full backup on a restricted workstation with sufficient free space for each database export, the referenced files and an isolated restore. The cloud settings come from the ignored `.env.cloud.local`. Backups contain private records in plaintext. Use encrypted storage, restrict access, and keep them out of Git and shared folders.

```powershell
node scripts/lab-backup.mjs capture
node scripts/lab-backup.mjs resume <cloud-folder>
node scripts/lab-backup.mjs verify <cloud-folder>
node scripts/lab-backup.mjs restore-copy <cloud-folder>
```

- `capture` streams a repeatable-read snapshot to `.local-data/backups/cloud-…`. It captures sequence positions and a manifest, copies referenced private objects by digest, and tests the restore. Use `resume` if the file transfer was interrupted after the manifest was written. Start a new capture if the database export was interrupted.
- `verify` runs offline. It checks SHA-256 hashes, loads the export into a fresh PGlite database with foreign keys enforced, verifies row and workbook counts, sequence positions and document references, and opens a stored workbook and an indexed PDF. The proof, elapsed restore time and manifest digest are in `verified.json`. Keep the manifest digest separately to detect tampering.
- `restore-copy` retains the test database in a new directory below `.local-data/restores`. The independent objects remain in the snapshot's `documents` folder. The restored rows retain cloud references. Keep the directory and the snapshot together. Never point the running offline app or production at a restore test.
- For actual disaster recovery, use a separate database and private object store. Restore the verified objects using their original digest keys, reconcile counts and sequences, and check authenticated downloads and writes in isolation before switching traffic. These commands do not change the live data source. A checkout with compatible schema definitions is required.
- Snapshots have no automatic expiration or scheduled rotation. Retain the last verified snapshot through any migration. The operator controls retention. Provider recovery windows are independent. The dashboard's last restore test comes from a verified full-backup record. The database-only HTTP export omits the separate private objects and does not advance that timestamp.

### One-time hosted upgrade from version 14

Run the tests and production build, then capture and verify a fresh full backup. Check the target project and branch before applying.

```powershell
node --test scripts/*.test.mjs
npm run build
node scripts/apply-lab-migration.mjs <cloud-folder> --check
node scripts/apply-lab-migration.mjs <cloud-folder> --apply
```

The check reparses the backed-up workbooks and compares their values and counts with the export and live database. The apply command requires version 14 and a verified export from the past day. It rechecks under locks, adds the routines and fingerprint columns, stamps only the verified imports while preserving original edit dates, records the restore proof, and closes incomplete dashboard exports older than one day as failed. It aborts on any mismatch. Push the tested commit to main only after the transaction succeeds. If the application rollout fails, keep the compatible additions in place while rolling back the Vercel deployment. Recheck the import fingerprints before resuming sync if older writers ran.

The offline app applies the same SQL on startup. Use a disposable copy when testing. API callers retrying stock mutations should send the same UUID in `Idempotency-Key` for the entire operation. A different payload using an existing key receives HTTP 409. Use a fresh key for each new operation.
