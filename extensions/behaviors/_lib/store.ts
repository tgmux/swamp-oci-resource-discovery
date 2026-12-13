/**
 * Postgres storage for the resource inventory.
 *
 * Two tables in one schema (default `oci_inventory`):
 *
 * - `resources`: one row per resource ever seen, keyed by its OCID. A scan
 *   upserts what it saw and stamps `removed_at` on rows in the scopes it
 *   covered completely but did not see; a row seen again has `removed_at`
 *   cleared.
 * - `scans`: one row per scan, with per-region coverage and errors.
 *
 * Everything a scan writes goes in one transaction, so a failed scan leaves
 * the previous state untouched.
 *
 * @module
 */
import pg from "npm:pg@8.23.1";

/** One resource as a scan saw it. */
export interface ResourceRow {
  /** The resource's OCID. */
  resourceKey: string;
  tenancyId: string;
  label: string | null;
  /** OCI region, or `global` for tenancy-wide IAM resources. */
  region: string;
  compartmentId: string | null;
  /** Path from the root compartment, e.g. `/prod/network`; `/` is the root. */
  compartmentPath: string | null;
  /** Resource Search type, e.g. `Instance`, `Vcn`, `Bucket`. */
  resourceType: string;
  displayName: string | null;
  availabilityDomain: string | null;
  lifecycleState: string | null;
  timeCreated: string | null;
  freeformTags: Record<string, string> | null;
  definedTags: Record<string, Record<string, unknown>> | null;
  systemTags: Record<string, Record<string, unknown>> | null;
}

/**
 * A part of the tenancy a scan read completely. Rows in it that the scan did
 * not see are marked removed. `types` narrows the scope to those resource
 * types (compared case-insensitively); without it the whole region is
 * covered.
 */
export interface CoveredScope {
  region: string;
  types?: string[];
}

/** Everything one scan writes. */
export interface ScanWrite {
  scanId: string;
  tenancyId: string;
  label: string | null;
  startedAt: string;
  finishedAt: string;
  complete: boolean;
  rows: ResourceRow[];
  covered: CoveredScope[];
  /** Per-region coverage and errors, stored as JSON on the scan row. */
  regions: unknown;
  errors: unknown;
}

/** What a write changed. */
export interface WriteResult {
  inserted: number;
  updated: number;
  removed: number;
}

/** Storage the scan writes to. Tests pass a fake through `_store`. */
export interface InventoryStore {
  /** Write a scan in one transaction; aborting `signal` abandons it. */
  write(scan: ScanWrite, signal?: AbortSignal): Promise<WriteResult>;
  close(): Promise<void>;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Rows per INSERT statement. */
const BATCH = 1000;

/** Limits so an unresponsive database can't hang a scan. */
const CONNECT_TIMEOUT_MS = 30_000;
const STATEMENT_TIMEOUT_MS = 15 * 60_000;
/** Covers waiting for another tenancy's scan to finish writing. */
const LOCK_TIMEOUT_MS = 15 * 60_000;

function ddl(s: string): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `CREATE TABLE IF NOT EXISTS ${s}.resources (
      resource_key        text PRIMARY KEY,
      tenancy_id          text NOT NULL,
      label               text,
      region              text NOT NULL,
      compartment_id      text,
      compartment_path    text,
      resource_type       text NOT NULL,
      display_name        text,
      availability_domain text,
      lifecycle_state     text,
      time_created        timestamptz,
      freeform_tags       jsonb,
      defined_tags        jsonb,
      system_tags         jsonb,
      first_seen_at       timestamptz NOT NULL,
      last_seen_at        timestamptz NOT NULL,
      last_scan_id        uuid NOT NULL,
      removed_at          timestamptz
    )`,
    `CREATE INDEX IF NOT EXISTS resources_tenancy_region
      ON ${s}.resources (tenancy_id, region)`,
    `CREATE INDEX IF NOT EXISTS resources_resource_type
      ON ${s}.resources (resource_type)`,
    `CREATE INDEX IF NOT EXISTS resources_compartment
      ON ${s}.resources (compartment_id)`,
    `CREATE INDEX IF NOT EXISTS resources_freeform_tags
      ON ${s}.resources USING gin (freeform_tags)`,
    `CREATE INDEX IF NOT EXISTS resources_defined_tags
      ON ${s}.resources USING gin (defined_tags)`,
    `CREATE TABLE IF NOT EXISTS ${s}.scans (
      scan_id        uuid PRIMARY KEY,
      tenancy_id     text NOT NULL,
      label          text,
      started_at     timestamptz NOT NULL,
      finished_at    timestamptz NOT NULL,
      complete       boolean NOT NULL,
      resource_count integer NOT NULL,
      inserted       integer NOT NULL,
      updated        integer NOT NULL,
      removed        integer NOT NULL,
      regions        jsonb NOT NULL,
      errors         jsonb NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS scans_tenancy_started
      ON ${s}.scans (tenancy_id, started_at DESC)`,
    `CREATE OR REPLACE VIEW ${s}.current_resources AS
      SELECT * FROM ${s}.resources WHERE removed_at IS NULL`,
  ];
}

/** Validate a schema name; it is interpolated into SQL, so it must be plain. */
export function checkSchemaName(name: string): string {
  if (!SCHEMA_NAME.test(name)) {
    throw new Error(
      `databaseSchema must be a lower-case SQL identifier (letters, digits, underscores), got ${
        JSON.stringify(name)
      }`,
    );
  }
  return name;
}

/**
 * The Postgres store. Connects lazily on the first write. Tables are created
 * only when missing, so later scans need just USAGE on the schema and SELECT,
 * INSERT and UPDATE on the tables.
 */
export class PgStore implements InventoryStore {
  #client: pg.Client;
  #schema: string;
  #connected = false;

  constructor(databaseUrl: string, schema: string) {
    this.#schema = checkSchemaName(schema);
    this.#client = new pg.Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      lock_timeout: LOCK_TIMEOUT_MS,
    });
  }

  async write(scan: ScanWrite, signal?: AbortSignal): Promise<WriteResult> {
    signal?.throwIfAborted();
    const c = this.#client;
    // Closing the connection is the only way to stop a running query; the
    // server then rolls the transaction back.
    const onAbort = () => {
      c.end().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.#write(scan);
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async #write(scan: ScanWrite): Promise<WriteResult> {
    const c = this.#client;
    const s = this.#schema;
    if (!this.#connected) {
      await c.connect();
      this.#connected = true;
    }
    await c.query("BEGIN");
    try {
      // Serialise schema creation between concurrent scans (one per tenancy).
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `oci-resource-inventory:${s}`,
      ]);
      // DDL takes exclusive locks (CREATE OR REPLACE VIEW blocks readers of
      // the view until commit) and needs CREATE rights, so only run it when
      // something is missing.
      const present = await c.query(
        `SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL
           AND to_regclass($3) IS NOT NULL AS ok`,
        [`${s}.resources`, `${s}.scans`, `${s}.current_resources`],
      );
      if (!present.rows[0]?.ok) {
        for (const stmt of ddl(s)) await c.query(stmt);
      }

      let inserted = 0;
      let updated = 0;
      for (let i = 0; i < scan.rows.length; i += BATCH) {
        const batch = scan.rows.slice(i, i + BATCH).map((r) => ({
          resource_key: r.resourceKey,
          tenancy_id: r.tenancyId,
          label: r.label,
          region: r.region,
          compartment_id: r.compartmentId,
          compartment_path: r.compartmentPath,
          resource_type: r.resourceType,
          display_name: r.displayName,
          availability_domain: r.availabilityDomain,
          lifecycle_state: r.lifecycleState,
          time_created: r.timeCreated,
          freeform_tags: r.freeformTags,
          defined_tags: r.definedTags,
          system_tags: r.systemTags,
        }));
        // xmax = 0 only on a freshly inserted row: counts inserts vs updates.
        const res = await c.query(
          `INSERT INTO ${s}.resources AS t (
             resource_key, tenancy_id, label, region, compartment_id,
             compartment_path, resource_type, display_name,
             availability_domain, lifecycle_state, time_created,
             freeform_tags, defined_tags, system_tags,
             first_seen_at, last_seen_at, last_scan_id, removed_at)
           SELECT x.resource_key, x.tenancy_id, x.label, x.region,
             x.compartment_id, x.compartment_path, x.resource_type,
             x.display_name, x.availability_domain, x.lifecycle_state,
             x.time_created, x.freeform_tags, x.defined_tags, x.system_tags,
             $2, $2, $3, NULL
           FROM jsonb_to_recordset($1::jsonb) AS x (
             resource_key text, tenancy_id text, label text, region text,
             compartment_id text, compartment_path text, resource_type text,
             display_name text, availability_domain text,
             lifecycle_state text, time_created timestamptz,
             freeform_tags jsonb, defined_tags jsonb, system_tags jsonb)
           ON CONFLICT (resource_key) DO UPDATE SET
             tenancy_id = EXCLUDED.tenancy_id, label = EXCLUDED.label,
             region = EXCLUDED.region,
             compartment_id = EXCLUDED.compartment_id,
             compartment_path = EXCLUDED.compartment_path,
             resource_type = EXCLUDED.resource_type,
             display_name = EXCLUDED.display_name,
             availability_domain = EXCLUDED.availability_domain,
             lifecycle_state = EXCLUDED.lifecycle_state,
             time_created = EXCLUDED.time_created,
             freeform_tags = EXCLUDED.freeform_tags,
             defined_tags = EXCLUDED.defined_tags,
             system_tags = EXCLUDED.system_tags,
             last_seen_at = EXCLUDED.last_seen_at,
             last_scan_id = EXCLUDED.last_scan_id, removed_at = NULL
           RETURNING (xmax = 0) AS inserted`,
          [JSON.stringify(batch), scan.finishedAt, scan.scanId],
        );
        for (const row of res.rows) {
          if (row.inserted) inserted++;
          else updated++;
        }
      }

      let removed = 0;
      const whole = scan.covered.filter((c) => !c.types).map((c) => c.region);
      if (whole.length > 0) {
        const res = await c.query(
          `UPDATE ${s}.resources SET removed_at = $3
           WHERE tenancy_id = $1 AND region = ANY($2::text[])
             AND last_scan_id <> $4 AND removed_at IS NULL`,
          [scan.tenancyId, whole, scan.finishedAt, scan.scanId],
        );
        removed += res.rowCount ?? 0;
      }
      for (const scope of scan.covered.filter((c) => c.types?.length)) {
        const res = await c.query(
          `UPDATE ${s}.resources SET removed_at = $4
           WHERE tenancy_id = $1 AND region = $2
             AND lower(resource_type) = ANY($3::text[])
             AND last_scan_id <> $5 AND removed_at IS NULL`,
          [
            scan.tenancyId,
            scope.region,
            scope.types!.map((t) => t.toLowerCase()),
            scan.finishedAt,
            scan.scanId,
          ],
        );
        removed += res.rowCount ?? 0;
      }

      await c.query(
        `INSERT INTO ${s}.scans (scan_id, tenancy_id, label, started_at,
           finished_at, complete, resource_count, inserted, updated, removed,
           regions, errors)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          scan.scanId,
          scan.tenancyId,
          scan.label,
          scan.startedAt,
          scan.finishedAt,
          scan.complete,
          scan.rows.length,
          inserted,
          updated,
          removed,
          JSON.stringify(scan.regions),
          JSON.stringify(scan.errors),
        ],
      );
      await c.query("COMMIT");
      return { inserted, updated, removed };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    }
  }

  async close(): Promise<void> {
    if (this.#connected) await this.#client.end();
    this.#connected = false;
  }
}
