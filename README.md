# @dodgy-cloud/oci-resource-inventory

A [swamp](https://swamp.club) behavior that inventories every resource in an
Oracle Cloud (OCI) tenancy, in every subscribed region and every compartment,
into Postgres. It is the OCI counterpart of
[`@dodgy-cloud/aws-resource-inventory`](https://github.com/tgmux/swamp-aws-resource-inventory).

- **Regions are discovered**, not listed: the tenancy's region subscriptions say
  which regions to read, so a region someone subscribed to and forgot about is
  still read.
- **One Resource Search listing per region.** OCI Search (`query all resources`)
  covers every compartment and every searchable resource type (about 300) in one
  paginated listing, and needs no setup. Unlike on AWS there is no slow per-type
  fallback sweep.
- **Tenancy-wide IAM once.** Compartments, users, groups, policies, identity
  providers, tag namespaces and tag defaults belong to the whole tenancy. They
  are read once, in the home region, and stored with region `global`.
- **Compartment paths.** Every row carries its compartment's OCID and its path
  from the root (`/prod/network`; `/` is the root compartment).
- **Postgres is the record.** Rows are upserted; a resource that has gone from a
  scope the scan read completely gets `removed_at`. Every scan is logged.

Read-only against OCI. Exports to other formats are meant to read from Postgres.

## Usage

```sh
swamp extension pull @dodgy-cloud/oci-resource-inventory
swamp behavior create @dodgy-cloud/oci-resource-inventory resource-inventory-prod
```

```yaml
globalArguments:
  tenancyId: ocid1.tenancy.oc1..aaaa...
  userId: ocid1.user.oc1..aaaa...
  fingerprint: "12:34:...:ef"
  privateKey: "${{ vault.get(oci, PROD_OCI_PRIVATE_KEY) }}"
  homeRegion: us-ashburn-1
  label: prod
  skipRegions: []
  databaseUrl: "${{ vault.get(oci, INVENTORY_DATABASE_URL) }}"
  databaseSchema: oci_inventory
```

Keep the private key and the database URL in a vault; the URL holds the database
password:

```sh
swamp vault put oci PROD_OCI_PRIVATE_KEY < ~/.oci/prod_api_key.pem
swamp vault put oci INVENTORY_DATABASE_URL   # prompts for the URL
swamp behavior run resource-inventory-prod scan
```

Leave the key arguments out to use a profile from the OCI config file
(`~/.oci/config`, profile `DEFAULT`, unless `configFile` and `profile` say
otherwise); `homeRegion` then defaults to the profile's region.

One definition per tenancy; a workflow can `forEach` over them.

### Global arguments

| Argument                             | Description                                                                                                                                                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenancyId`, `userId`, `fingerprint` | API key authentication. Set all of them and `privateKey`, or none.                                                                                                                                                                           |
| `privateKey`, `passphrase`           | The PEM private key and its passphrase, if any (sensitive; use `vault.get`). A key stored on one line with literal `\n` is accepted. A blank value is an error, never a fallback.                                                            |
| `configFile`, `profile`              | Config file authentication, used when no key argument is set. Default `~/.oci/config`, profile `DEFAULT`. Setting these alongside key arguments is an error.                                                                                 |
| `homeRegion`                         | Region for the tenancy-level calls and the IAM listing; any subscribed region works. Defaults to the config file profile's region; required with key arguments, or with a profile that has none. It is read even if listed in `skipRegions`. |
| `label`                              | Free-form label stored on every row, e.g. the profile name.                                                                                                                                                                                  |
| `skipRegions`                        | Regions never to read, e.g. unreachable ones. Their rows are left as they are. Default `[]`.                                                                                                                                                 |
| `databaseUrl`                        | Postgres connection URL (sensitive): store it with `swamp vault put` and wire it with `vault.get`. URL-encode special characters in the password. It never appears in error messages.                                                        |
| `databaseSchema`                     | Schema for the tables, created if missing. A lower-case identifier. Default `oci_inventory`.                                                                                                                                                 |

### `scan` arguments

| Argument             | Default | Description                                                                                                                                     |
| -------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`        | 4       | Regions read at once.                                                                                                                           |
| `callTimeoutSeconds` | 120     | Limit for one listing (one region, all pages) and each tenancy-level call.                                                                      |
| `onlyRegions`        | all     | Read only these regions (testing, a quick look). The scan is then never marked complete.                                                        |
| `onlyTypes`          | all     | Read only these Resource Search types, e.g. `instance`, `vcn`, `bucket`. Removal marking is limited to those types; the scan is never complete. |
| `includeGlobal`      | `true`  | Read tenancy-wide IAM resources into region `global`. Compartments are read either way, for the paths.                                          |
| `allowEmptyRegions`  | `false` | Mark rows removed in a region whose listing came back empty. Off by default: rows in such a region are held back (see below).                   |

## Postgres

Tables are created on the first write, in one transaction with the data, so a
failed scan changes nothing. That first write needs a role that may create the
schema (or owns it); later scans only need `USAGE` on the schema and `SELECT`,
`INSERT` and `UPDATE` on `resources` and `scans`. Connecting times out after 30
seconds, and a statement, or waiting for another scan's write to finish, after
15 minutes. The timeouts are set inside the transaction, so connection poolers
such as PgBouncer work. With `sslmode=require` the `pg` driver also verifies the
server certificate; use `sslmode=no-verify` only if you mean to skip that.

`<schema>.resources`: one row per resource ever seen.

| Column                                         | Meaning                                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `resource_key`                                 | Primary key: the resource's OCID.                                                                                                        |
| `tenancy_id`, `label`, `region`                | `region` is `global` for tenancy-wide IAM resources.                                                                                     |
| `compartment_id`, `compartment_path`           | Where the resource lives. For a compartment's own row that is its parent. `compartment_path` is null when the compartment can't be seen. |
| `resource_type`                                | Resource Search's type name, e.g. `Instance`, `Vcn`, `Bucket`, `AutonomousDatabase`.                                                     |
| `display_name`, `availability_domain`          |                                                                                                                                          |
| `lifecycle_state`, `time_created`              | As Search reports them.                                                                                                                  |
| `freeform_tags`, `defined_tags`, `system_tags` | JSONB.                                                                                                                                   |
| `first_seen_at`, `last_seen_at`                | When the resource was first and last seen.                                                                                               |
| `last_scan_id`, `removed_at`                   | `removed_at` is set when a scan read the resource's scope completely and didn't see it; cleared if seen again.                           |

`<schema>.current_resources` is a view of the rows that are not removed.
`<schema>.scans` records every scan: counts, completeness, and per-region
coverage and errors.

```sql
SELECT label, region, resource_type, count(*)
FROM oci_inventory.current_resources
GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- Everything in the /prod compartment tree
SELECT compartment_path, resource_type, display_name
FROM oci_inventory.current_resources
WHERE compartment_path = '/prod'
   OR starts_with(compartment_path, '/prod/');
```

### When rows are marked removed

Only where the scan knows it saw everything:

- a region whose listing was read to the last page: any row in that region not
  seen;
- with `onlyTypes`: only rows of those types;
- the IAM listing (`global`);
- a region the tenancy has no subscription to at all: every row in it.

Skipped regions, regions outside `onlyRegions`, regions whose listing failed,
and regions whose subscription is still in progress are left alone.

A region whose listing comes back completely empty while Postgres still has live
rows there is **held back**: its rows are not marked removed, and it is listed
in `heldBackRegions` with a warning. An empty listing over live rows is more
often Search not seeing the region (a policy limited to some regions, for
example) than everything in it being deleted. If the region really was emptied,
run the scan once with `allowEmptyRegions`. The same applies to the IAM listing
and, with `onlyTypes`, to each type scope.

A row whose compartment path can't be worked out this time (its compartment is
not visible) keeps the path it had, unless the resource moved compartment.

A scan that can't prove it sees the tenancy writes nothing at all, so it can't
mark everything removed: it fails if the IAM listing fails, if Search shows no
policy in the root compartment (every tenancy has one that can't be deleted), if
every region's listing fails, or if the subscription list has no ready home
region.

## Output in swamp

- `scan` (`summary`): scan ID, tenancy, home regions, per-region completeness,
  resource and type counts, how many terminated or deleted results were left
  out, errors, skipped and disabled regions, the inserted, updated and removed
  counts, and `heldBackRegions`.

## Things to know

- **Search sees what the credentials can inspect.** Resource Search returns only
  resources the user may at least `inspect`, and says nothing about the rest, so
  a listing can be complete and still miss resources. Run the scan as a user or
  group that can inspect the whole tenancy. As a guard, a scan that can't see
  the root compartment's policies fails without writing (see above).
- **Search is eventually consistent.** A resource created in the last few
  minutes may not be listed yet. Search also keeps terminated and deleted
  resources for a while; they are left out (and counted in `goneSkipped`), so
  their rows get `removed_at`.
- **Coverage.** Only searchable types are inventoried; Oracle's list of
  [supported resources](https://docs.oracle.com/en-us/iaas/Content/Search/Concepts/queryoverview.htm#resourcetypes)
  covers most services. Users and groups that live in an identity domain are
  managed by the domain, not IAM, and may not appear.
- **Speed.** A region is one paginated listing (up to 1,000 results a page),
  with no per-type calls, so it should be far quicker than the AWS behavior's
  Cloud Control sweep. Raise `callTimeoutSeconds` for a region with a very large
  number of resources.
- **Retries.** Throttling and server errors are retried up to five times with a
  short backoff, and not at all once a call is cancelled or timed out. The OCI
  SDK prints a line to stderr for each retry and each error it won't retry
  (`Request failed …`, `Request cannot be retried …`); those are its own, not
  the scan's.

## Permissions

Read-only. A policy along these lines covers it:

```
Allow group Inventory to inspect all-resources in tenancy
```

`inspect` lets Search return every resource and covers `ListRegions` and
`ListRegionSubscriptions`.

## Development

Unit tests replace OCI and Postgres with fakes; `sdk_test.ts` drives the real
OCI SDK against a stubbed `fetch`. The SDK reads the home directory when it
loads, hence `--allow-sys`, and one test writes a temporary config file:

```sh
deno test --allow-env --allow-read --allow-sys --allow-write extensions/behaviors/
```

The Postgres store tests run when `TEST_DATABASE_URL` points at a database they
can create schemas in:

```sh
TEST_DATABASE_URL=postgres://user@localhost:5432/scratch \
  deno test --allow-env --allow-read --allow-sys --allow-write --allow-net \
  extensions/behaviors/
```

## License

MIT — see [LICENSE](LICENSE).
