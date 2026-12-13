/**
 * Integration tests for the Postgres store. They need a database to write to:
 *
 *   TEST_DATABASE_URL=postgres://user@localhost:5432/scratch deno test -A
 *
 * Each test uses its own throwaway schema and drops it afterwards. Without
 * TEST_DATABASE_URL the tests are skipped.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import pg from "npm:pg@8.23.1";
import {
  checkSchemaName,
  PgStore,
  type ResourceRow,
  type ScanWrite,
} from "./_lib/store.ts";

const url = Deno.env.get("TEST_DATABASE_URL");
const TENANCY = "ocid1.tenancy.oc1..aaaatest";

function row(key: string, overrides: Partial<ResourceRow> = {}): ResourceRow {
  return {
    resourceKey: key,
    tenancyId: TENANCY,
    label: "test",
    region: "us-ashburn-1",
    compartmentId: "ocid1.compartment.oc1..prod",
    compartmentPath: "/prod",
    resourceType: "Vcn",
    displayName: key,
    availabilityDomain: null,
    lifecycleState: "AVAILABLE",
    timeCreated: "2026-01-02T03:04:05.000Z",
    freeformTags: { env: "dev" },
    definedTags: { ops: { owner: "tg" } },
    systemTags: null,
    ...overrides,
  };
}

function scan(rows: ResourceRow[], covered: ScanWrite["covered"]): ScanWrite {
  const now = new Date().toISOString();
  return {
    scanId: crypto.randomUUID(),
    tenancyId: TENANCY,
    label: "test",
    startedAt: now,
    finishedAt: now,
    complete: true,
    rows,
    covered,
    regions: [],
    errors: [],
  };
}

async function withSchema(
  fn: (
    store: PgStore,
    q: (sql: string) => Promise<unknown[]>,
    schema: string,
  ) => Promise<void>,
) {
  const schema = `inv_test_${crypto.randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const store = new PgStore(url!, schema);
  try {
    await fn(store, async (sql) => (await admin.query(sql)).rows, schema);
  } finally {
    await store.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

const opts = { ignore: !url, sanitizeResources: false, sanitizeOps: false };

Deno.test({
  name: "store: insert, update, mark removed, and bring back",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      const first = await store.write(
        scan([row("vcn-1"), row("vcn-2")], [{ region: "us-ashburn-1" }]),
      );
      assertEquals(first, {
        inserted: 2,
        updated: 0,
        removed: 0,
        heldBack: [],
      });

      // vcn-2 is gone from a fully covered region.
      const second = await store.write(
        scan([row("vcn-1", { displayName: "main" })], [{
          region: "us-ashburn-1",
        }]),
      );
      assertEquals(second, {
        inserted: 0,
        updated: 1,
        removed: 1,
        heldBack: [],
      });

      // Seen again: removed_at is cleared and first_seen_at is kept.
      const third = await store.write(
        scan([row("vcn-1"), row("vcn-2")], [{ region: "us-ashburn-1" }]),
      );
      assertEquals(third, {
        inserted: 0,
        updated: 2,
        removed: 0,
        heldBack: [],
      });

      const rows = await q(
        `SELECT resource_key, removed_at, time_created, defined_tags
         FROM ${schema}.resources ORDER BY resource_key`,
      ) as {
        resource_key: string;
        removed_at: Date | null;
        time_created: Date;
        defined_tags: unknown;
      }[];
      assertEquals(rows.map((r) => [r.resource_key, r.removed_at]), [
        ["vcn-1", null],
        ["vcn-2", null],
      ]);
      assertEquals(
        rows[0].time_created.toISOString(),
        "2026-01-02T03:04:05.000Z",
      );
      assertEquals(rows[0].defined_tags, { ops: { owner: "tg" } });
      const scans = await q(
        `SELECT inserted, updated, removed FROM ${schema}.scans
         ORDER BY started_at`,
      );
      assertEquals(scans.length, 3);
    }),
});

Deno.test({
  name: "store: per-type scopes and uncovered regions leave other rows alone",
  ...opts,
  fn: () =>
    withSchema(async (store) => {
      await store.write(scan([
        row("vcn-1"),
        row("inst-1", { resourceType: "Instance" }),
        row("vcn-phx", { region: "us-phoenix-1" }),
      ], [{ region: "us-ashburn-1" }, { region: "us-phoenix-1" }]));

      // Only VCNs read in us-ashburn-1 (type names compare without case);
      // us-phoenix-1 not read at all.
      const r = await store.write({
        ...scan([], [{ region: "us-ashburn-1", types: ["vcn"] }]),
        allowEmptyScopes: true,
      });
      assertEquals(r.removed, 1); // vcn-1 only
    }),
});

Deno.test({
  name: "store: a failed write changes nothing",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([row("vcn-1")], [{ region: "us-ashburn-1" }]));
      const bad = scan([row("vcn-2")], [{ region: "us-ashburn-1" }]);
      bad.scanId = "not-a-uuid";
      await assertRejects(() => store.write(bad));
      const rows = await q(
        `SELECT resource_key, removed_at FROM ${schema}.resources`,
      ) as { resource_key: string; removed_at: Date | null }[];
      assertEquals(rows.map((x) => [x.resource_key, x.removed_at]), [
        ["vcn-1", null],
      ]);
      // The store still works after the rollback.
      const ok = await store.write(
        scan([row("vcn-1")], [{ region: "us-ashburn-1" }]),
      );
      assertEquals(ok.updated, 1);
    }),
});

Deno.test({
  name: "store: once the tables exist, a role without CREATE rights can write",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([row("vcn-1")], [{ region: "us-ashburn-1" }]));
      const role = `inv_writer_${crypto.randomUUID().slice(0, 8)}`;
      await q(`CREATE ROLE ${role} LOGIN`);
      try {
        await q(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        await q(
          `GRANT SELECT, INSERT, UPDATE ON ${schema}.resources, ${schema}.scans TO ${role}`,
        );
        await q(`GRANT SELECT ON ${schema}.current_resources TO ${role}`);
        const u = new URL(url!);
        u.username = role;
        u.password = "";
        const limited = new PgStore(u.toString(), schema);
        try {
          const r = await limited.write(
            scan([row("vcn-1"), row("vcn-2")], [{ region: "us-ashburn-1" }]),
          );
          assertEquals(r, {
            inserted: 1,
            updated: 1,
            removed: 0,
            heldBack: [],
          });
        } finally {
          await limited.close();
        }
      } finally {
        await q(`DROP OWNED BY ${role}`);
        await q(`DROP ROLE ${role}`);
      }
    }),
});

Deno.test({
  name: "store: aborting a write rolls it back",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([row("vcn-1")], [{ region: "us-ashburn-1" }]));
      // Hold the advisory lock so the next write waits inside its transaction.
      const blocker = new pg.Client({ connectionString: url });
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `oci-resource-inventory:${schema}`,
      ]);
      const second = new PgStore(url!, schema);
      try {
        const controller = new AbortController();
        const pending = second.write(
          scan([row("vcn-9")], [{ region: "us-ashburn-1" }]),
          controller.signal,
        );
        setTimeout(() => controller.abort(new Error("cancelled")), 200);
        await assertRejects(() => pending, Error, "cancelled");
      } finally {
        await blocker.query("ROLLBACK");
        await blocker.end();
        await second.close().catch(() => {});
      }
      const rows = await q(
        `SELECT resource_key FROM ${schema}.resources ORDER BY 1`,
      ) as { resource_key: string }[];
      assertEquals(rows.map((r) => r.resource_key), ["vcn-1"]);
    }),
});

Deno.test({
  name: "store: an empty listing over live rows is held back unless allowed",
  ...opts,
  fn: () =>
    withSchema(async (store) => {
      await store.write(scan([
        row("vcn-1"),
        row("vcn-phx", { region: "us-phoenix-1" }),
      ], [{ region: "us-ashburn-1" }, { region: "us-phoenix-1" }]));
      // Phoenix comes back empty: held back. Ashburn saw something: normal.
      const r = await store.write(
        scan([row("vcn-2")], [
          { region: "us-ashburn-1" },
          { region: "us-phoenix-1" },
        ]),
      );
      assertEquals(r.heldBack, ["us-phoenix-1"]);
      assertEquals(r.removed, 1); // vcn-1
      // An empty region with nothing live left is simply covered.
      const again = await store.write(
        scan([row("vcn-2")], [{ region: "eu-frankfurt-1" }]),
      );
      assertEquals(again.heldBack, []);
      // Confirmed empty: removed.
      const allowed = await store.write({
        ...scan([row("vcn-2")], [{ region: "us-phoenix-1" }]),
        allowEmptyScopes: true,
      });
      assertEquals(allowed, {
        inserted: 0,
        updated: 1,
        removed: 1,
        heldBack: [],
      });
    }),
});

Deno.test({
  name: "store: an unknown path keeps the stored one unless the resource moved",
  ...opts,
  fn: () =>
    withSchema(async (store, q, schema) => {
      await store.write(scan([
        row("vcn-1"),
        row("vcn-2"),
      ], [{ region: "us-ashburn-1" }]));
      await store.write(scan([
        row("vcn-1", { compartmentPath: null }),
        row("vcn-2", {
          compartmentPath: null,
          compartmentId: "ocid1.compartment.oc1..other",
        }),
      ], [{ region: "us-ashburn-1" }]));
      const rows = await q(
        `SELECT resource_key, compartment_path FROM ${schema}.resources
         ORDER BY 1`,
      ) as { resource_key: string; compartment_path: string | null }[];
      assertEquals(rows.map((r) => [r.resource_key, r.compartment_path]), [
        ["vcn-1", "/prod"],
        ["vcn-2", null],
      ]);
    }),
});

Deno.test({
  name: "store: a role that owns an existing schema can make the first write",
  ...opts,
  fn: () =>
    withSchema(async (_store, q, schema) => {
      const role = `inv_owner_${crypto.randomUUID().slice(0, 8)}`;
      await q(`CREATE ROLE ${role} LOGIN`);
      try {
        await q(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
        const u = new URL(url!);
        u.username = role;
        u.password = "";
        const owner = new PgStore(u.toString(), schema);
        try {
          const r = await owner.write(
            scan([row("vcn-1")], [{ region: "us-ashburn-1" }]),
          );
          assertEquals(r.inserted, 1);
        } finally {
          await owner.close();
        }
      } finally {
        await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await q(`DROP ROLE ${role}`);
      }
    }),
});

Deno.test({
  name: "store: aborting before the connection is up rejects at once",
  ...opts,
  fn: async () => {
    const store = new PgStore(
      url!,
      `inv_test_${crypto.randomUUID().slice(0, 8)}`,
    );
    const controller = new AbortController();
    const pending = store.write(
      scan([row("vcn-1")], [{ region: "us-ashburn-1" }]),
      controller.signal,
    );
    queueMicrotask(() => controller.abort(new Error("cancelled")));
    const started = Date.now();
    await assertRejects(() => pending, Error, "cancelled");
    assert(Date.now() - started < 1000);
    await store.close();
  },
});

Deno.test("checkSchemaName accepts identifiers and rejects anything else", () => {
  assertEquals(checkSchemaName("oci_inventory"), "oci_inventory");
  for (
    const bad of ["", "Inventory", "a-b", "x;drop", "1abc", "a".repeat(64)]
  ) {
    let threw = false;
    try {
      checkSchemaName(bad);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, bad);
  }
});
