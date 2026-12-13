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
  /**
   * Mark rows removed even in a scope the scan saw nothing at all in. Off by
   * default: an empty listing over live rows is more likely Search not seeing
   * a region (a region-limited policy, say) than everything being deleted.
   */
  allowEmptyScopes?: boolean;
}

/** What a write changed. */
export interface WriteResult {
  inserted: number;
  updated: number;
  removed: number;
  /**
   * Covered regions whose listing was empty while Postgres still had live
   * rows there; those rows were left alone (see allowEmptyScopes).
   */
  heldBack: string[];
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
/** Per statement, and for waiting on another tenancy's scan to finish. */
const STATEMENT_TIMEOUT = "15min";
const LOCK_TIMEOUT = "15min";

/** The DDL; `CREATE SCHEMA` needs CREATE on the database even when it exists. */
function ddl(s: string, schemaExists: boolean): string[] {
  return [
    ...(schemaExists ? [] : [`CREATE SCHEMA IF NOT EXISTS ${s}`]),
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
 * only when missing (and the schema only when it is missing), so a role that
 * owns an existing schema can make the first write, and later scans need just
 * USAGE on the schema and SELECT, INSERT and UPDATE on the tables.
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
    });
    // A connection lost mid-write also fails the pending query, which is what
    // reports it; without a listener the client's 'error' event would be an
    // uncaught exception.
    this.#client.on("error", () => {});
  }

  write(scan: ScanWrite, signal?: AbortSignal): Promise<WriteResult> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const work = this.#write(scan);
    if (!signal) return work;
    // Once abandoned, its eventual failure is expected.
    work.catch(() => {});
    const c = this.#client;
    return new Promise<WriteResult>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason);
        // Closing the connection is the only way to stop a running query
        // (the server then rolls the transaction back). Before the socket is
        // up, end() alone leaves connect() pending, so destroy it too.
        const stream = (c as unknown as {
          connection?: { stream?: { destroy?: () => void } };
        }).connection?.stream;
        c.end().catch(() => {});
        stream?.destroy?.();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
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
      // Set here rather than as connection parameters, which poolers such as
      // PgBouncer refuse.
      await c.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
      await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      // Serialise schema creation between concurrent scans (one per tenancy).
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `oci-resource-inventory:${s}`,
      ]);
      // DDL takes exclusive locks (CREATE OR REPLACE VIEW blocks readers of
      // the view until commit) and needs CREATE rights, so only run it when
      // something is missing.
      const present = await c.query(
        `SELECT to_regnamespace($4) IS NOT NULL AS schema,
           to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL
           AND to_regclass($3) IS NOT NULL AS tables`,
        [`${s}.resources`, `${s}.scans`, `${s}.current_resources`, s],
      );
      if (!present.rows[0]?.tables) {
        for (const stmt of ddl(s, present.rows[0]?.schema === true)) {
          await c.query(stmt);
        }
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
             -- A path that couldn't be worked out this time doesn't erase
             -- the known one, unless the resource moved.
             compartment_path = CASE
               WHEN EXCLUDED.compartment_path IS NULL
                 AND EXCLUDED.compartment_id IS NOT DISTINCT FROM
                   t.compartment_id
               THEN t.compartment_path
               ELSE EXCLUDED.compartment_path END,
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

      // A scope the scan saw nothing in, over live rows, is held back.
      const heldBack: string[] = [];
      const covered: CoveredScope[] = [];
      for (const scope of scan.covered) {
        const types = scope.types?.map((t) => t.toLowerCase());
        const seen = scan.rows.some((r) =>
          r.region === scope.region &&
          (!types || types.includes(r.resourceType.toLowerCase()))
        );
        if (seen || scan.allowEmptyScopes) {
          covered.push(scope);
          continue;
        }
        const live = await c.query(
          `SELECT EXISTS (SELECT 1 FROM ${s}.resources
             WHERE tenancy_id = $1 AND region = $2 AND removed_at IS NULL
               AND ($3::text[] IS NULL OR lower(resource_type) = ANY($3::text[]))
           ) AS live`,
          [scan.tenancyId, scope.region, types ?? null],
        );
        if (live.rows[0]?.live) heldBack.push(scope.region);
        else covered.push(scope);
      }

      let removed = 0;
      const whole = covered.filter((c) => !c.types).map((c) => c.region);
      if (whole.length > 0) {
        const res = await c.query(
          `UPDATE ${s}.resources SET removed_at = $3
           WHERE tenancy_id = $1 AND region = ANY($2::text[])
             AND last_scan_id <> $4 AND removed_at IS NULL`,
          [scan.tenancyId, whole, scan.finishedAt, scan.scanId],
        );
        removed += res.rowCount ?? 0;
      }
      for (const scope of covered.filter((c) => c.types?.length)) {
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
      return { inserted, updated, removed, heldBack };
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
