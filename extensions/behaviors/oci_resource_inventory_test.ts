/**
 * Unit tests for @dodgy-cloud/oci-resource-inventory. OCI is replaced by a
 * fake connection (`_oci`) and Postgres by a fake store (`_store`); no network
 * calls are made. OCIDs are made up.
 *
 * Postgres itself is covered by store_test.ts, which needs TEST_DATABASE_URL.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import {
  behavior,
  compartmentPaths,
  type Connection,
  GLOBAL_TYPES,
  type InventoryStore,
  isGlobalType,
  type OciApi,
  redact,
  rowFromSearch,
  type ScanWrite,
  type SearchItem,
  searchQuery,
} from "./oci_resource_inventory.ts";

const TENANCY = "ocid1.tenancy.oc1..aaaatest";
const PROD = "ocid1.compartment.oc1..prod";
const NET = "ocid1.compartment.oc1..net";

type Handler = (arg: unknown, signal: AbortSignal) => unknown;

interface Call {
  region: string;
  method: string;
  arg: unknown;
}

/**
 * Fake OCI. Handlers are keyed `<region>:<method>`, with `*` as a region
 * wildcard; a call with no handler fails the test.
 */
class FakeOci implements Connection {
  tenancyId = TENANCY;
  region: string | null = null;
  opened: string[] = [];
  closed: string[] = [];
  calls: Call[] = [];

  constructor(public handlers: Record<string, Handler>) {}

  searches(region?: string): string[] {
    return this.calls
      .filter((c) =>
        c.method === "searchResources" &&
        (region === undefined || c.region === region)
      )
      .map((c) => (c.arg as { query: string }).query);
  }

  api(region: string, signal: AbortSignal): OciApi {
    this.opened.push(region);
    const call = async (method: string, arg: unknown) => {
      this.calls.push({ region, method, arg });
      const handler = this.handlers[`${region}:${method}`] ??
        this.handlers[`*:${method}`];
      if (!handler) throw new Error(`Unexpected call: ${region} ${method}`);
      return await handler(arg, signal);
    };
    return {
      listRegions: () => call("listRegions", null) as never,
      listRegionSubscriptions: (t) =>
        call("listRegionSubscriptions", t) as never,
      searchResources: (query, page) =>
        call("searchResources", { query, page }) as never,
      close: () => {
        this.closed.push(region);
      },
    };
  }
}

/** Records what the scan would write to Postgres. */
class FakeStore implements InventoryStore {
  writes: ScanWrite[] = [];
  signals: (AbortSignal | undefined)[] = [];
  closed = false;
  heldBack: string[] = [];
  constructor(private fail?: Error) {}
  write(scan: ScanWrite, signal?: AbortSignal) {
    this.signals.push(signal);
    if (this.fail) return Promise.reject(this.fail);
    this.writes.push(scan);
    return Promise.resolve({
      inserted: scan.rows.length,
      updated: 0,
      removed: 0,
      heldBack: this.heldBack,
    });
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
  get last(): ScanWrite {
    return this.writes[this.writes.length - 1];
  }
}

/** A call that never answers, rejecting only when its signal aborts. */
function hang(_arg: unknown, signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

function ociError(statusCode: number, serviceCode: string, message: string) {
  return Object.assign(new Error(message), { statusCode, serviceCode });
}

function item(
  resourceType: string,
  identifier: string,
  extra: Partial<SearchItem> = {},
): SearchItem {
  return { resourceType, identifier, compartmentId: PROD, ...extra };
}

const IAM: SearchItem[] = [
  item("Compartment", PROD, { compartmentId: TENANCY, displayName: "prod" }),
  item("Compartment", NET, { compartmentId: PROD, displayName: "network" }),
  item("Group", "ocid1.group.oc1..admins", {
    compartmentId: TENANCY,
    displayName: "Administrators",
  }),
  item("Policy", "ocid1.policy.oc1..admin", {
    compartmentId: TENANCY,
    displayName: "Tenant Admin Policy",
  }),
];

/**
 * Baseline tenancy: home us-ashburn-1, also subscribed to us-phoenix-1,
 * eu-frankfurt-1 not subscribed. Ashburn has an instance and a VCN; Phoenix
 * is empty. Every region's `query all` also returns the IAM resources, as
 * Search may, so the test sees them dropped there.
 */
function tenancy(
  overrides: Record<string, Handler> = {},
  regional: Record<string, SearchItem[]> = {
    "us-ashburn-1": [
      item("Instance", "ocid1.instance.oc1.iad.i1", {
        compartmentId: NET,
        displayName: "web-1",
        availabilityDomain: "Uocm:US-ASHBURN-AD-1",
        lifecycleState: "RUNNING",
        timeCreated: "2026-01-02T03:04:05.000Z",
        freeformTags: { env: "prod" },
        definedTags: { ops: { owner: "tg" } },
      }),
      item("Vcn", "ocid1.vcn.oc1.iad.v1", { compartmentId: NET }),
      item("Instance", "ocid1.instance.oc1.iad.dead", {
        lifecycleState: "TERMINATED",
      }),
    ],
    "us-phoenix-1": [],
  },
): FakeOci {
  return new FakeOci({
    "us-ashburn-1:listRegions": () => [
      { key: "PHX", name: "us-phoenix-1" },
      { key: "FRA", name: "eu-frankfurt-1" },
      { key: "IAD", name: "us-ashburn-1" },
    ],
    "us-ashburn-1:listRegionSubscriptions": () => [
      { regionName: "us-ashburn-1", status: "READY", isHomeRegion: true },
      { regionName: "us-phoenix-1", status: "READY" },
    ],
    "*:searchResources": () => ({ items: [] }),
    ...Object.fromEntries(
      Object.entries(regional).map(([region, items]) => [
        `${region}:searchResources`,
        (arg: unknown) => {
          const { query } = arg as { query: string };
          if (query === "query all resources") {
            return { items: [...items, ...IAM] };
          }
          if (query.startsWith("query compartment")) {
            const types = query.slice(6, -10).split(", ");
            return {
              items: IAM.filter((i) =>
                types.includes(i.resourceType.toLowerCase())
              ),
            };
          }
          // An onlyTypes query.
          const types = query.slice(6, -10).split(", ");
          return {
            items: items.filter((i) =>
              types.includes(i.resourceType.toLowerCase())
            ),
          };
        },
      ]),
    ),
    ...overrides,
  });
}

interface RunOptions {
  globalArgs?: Record<string, unknown>;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
  store?: FakeStore;
}

function setup(fake: FakeOci, options: RunOptions = {}) {
  const store = options.store ?? new FakeStore();
  const test = createModelTestContext({
    globalArgs: {
      homeRegion: "us-ashburn-1",
      label: "test",
      skipRegions: [],
      databaseUrl: "postgres://unused",
      databaseSchema: "oci_inventory",
      ...options.globalArgs,
    },
    methodName: "scan",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const run = () =>
    behavior.methods.scan.execute(
      {
        concurrency: 4,
        callTimeoutSeconds: 30,
        includeGlobal: true,
        _oci: fake,
        _store: store,
        ...options.args,
      } as never,
      test.context as never,
    );
  const summary = () =>
    test.getWrittenResources().find((r) => r.name === "summary")?.data as
      | Record<string, unknown>
      | undefined;
  return { ...test, run, store, summary };
}

const keys = (w: ScanWrite) => w.rows.map((r) => r.resourceKey).sort();

Deno.test("every region is listed once, IAM once as global, all stored", async () => {
  const fake = tenancy();
  const t = setup(fake);
  await t.run();

  assertEquals(fake.searches("us-phoenix-1"), ["query all resources"]);
  assertEquals(fake.searches("us-ashburn-1").sort(), [
    "query all resources",
    `query ${
      [
        "compartment",
        "policy",
        ...GLOBAL_TYPES.filter((t) => t !== "compartment" && t !== "policy"),
      ].join(", ")
    } resources`,
  ]);
  assertEquals(fake.searches("eu-frankfurt-1"), []);

  const w = t.store.last;
  assertEquals(keys(w), [
    "ocid1.compartment.oc1..net",
    "ocid1.compartment.oc1..prod",
    "ocid1.group.oc1..admins",
    "ocid1.instance.oc1.iad.i1",
    "ocid1.policy.oc1..admin",
    "ocid1.vcn.oc1.iad.v1",
  ]);
  const byKey = Object.fromEntries(w.rows.map((r) => [r.resourceKey, r]));
  // IAM is global, however many regions returned it.
  assertEquals(byKey[PROD].region, "global");
  assertEquals(byKey["ocid1.group.oc1..admins"].region, "global");
  const web = byKey["ocid1.instance.oc1.iad.i1"];
  assertEquals(web.region, "us-ashburn-1");
  assertEquals(web.compartmentPath, "/prod/network");
  assertEquals(web.displayName, "web-1");
  assertEquals(web.lifecycleState, "RUNNING");
  assertEquals(web.timeCreated, "2026-01-02T03:04:05.000Z");
  assertEquals(web.freeformTags, { env: "prod" });
  assertEquals(web.definedTags, { ops: { owner: "tg" } });
  assertEquals(web.systemTags, null);
  assertEquals(byKey[PROD].compartmentPath, "/");
  assertEquals(byKey[NET].compartmentPath, "/prod");

  // Everything read completely, the unsubscribed region included.
  assertEquals(
    w.covered.map((c) => c.region).sort(),
    ["eu-frankfurt-1", "global", "us-ashburn-1", "us-phoenix-1"],
  );
  assert(w.covered.every((c) => !c.types));
  assertEquals(w.complete, true);

  const s = t.summary()!;
  assertEquals(s.complete, true);
  assertEquals(s.tenancyHomeRegion, "us-ashburn-1");
  assertEquals(s.disabledRegions, ["eu-frankfurt-1"]);
  assertEquals(s.resources, 6);
  const regions = s.regions as Record<string, unknown>[];
  assertEquals(regions.map((r) => r.region), [
    "global",
    "us-ashburn-1",
    "us-phoenix-1",
  ]);
  const iad = regions.find((r) => r.region === "us-ashburn-1")!;
  assertEquals(iad.resources, 2);
  assertEquals(iad.resourceTypes, 2);
  assertEquals(iad.goneSkipped, 1);
  assert(t.store.closed);
  assertEquals(fake.closed.sort(), fake.opened.sort());
});

Deno.test("search pages are followed to the end", async () => {
  const fake = tenancy({
    "us-phoenix-1:searchResources": (arg) => {
      const { page } = arg as { page?: string };
      return page ? { items: [item("Bucket", "ocid1.bucket.oc1.phx.b2")] } : {
        items: [item("Bucket", "ocid1.bucket.oc1.phx.b1")],
        nextPage: "p2",
      };
    },
  });
  const t = setup(fake);
  await t.run();
  assert(keys(t.store.last).includes("ocid1.bucket.oc1.phx.b2"));
});

Deno.test("a failing region is left incomplete and uncovered; the rest is stored", async () => {
  const fake = tenancy({
    "us-phoenix-1:searchResources": () => {
      throw ociError(429, "TooManyRequests", "slow down");
    },
  });
  const t = setup(fake);
  await t.run();
  const w = t.store.last;
  assertEquals(w.covered.some((c) => c.region === "us-phoenix-1"), false);
  assertEquals(w.complete, false);
  const phx = (t.summary()!.regions as Record<string, unknown>[])
    .find((r) => r.region === "us-phoenix-1")!;
  assertEquals(phx.complete, false);
  assertStringIncludes(phx.error as string, "429 TooManyRequests");
  assertEquals(
    (w.errors as { region: string }[]).map((e) => e.region),
    ["us-phoenix-1"],
  );
});

Deno.test("a region that never answers times out and is recorded", async () => {
  const fake = tenancy({ "us-phoenix-1:searchResources": hang });
  const t = setup(fake, { args: { callTimeoutSeconds: 0.05 } });
  await t.run();
  const phx = (t.summary()!.regions as Record<string, unknown>[])
    .find((r) => r.region === "us-phoenix-1")!;
  assertStringIncludes(phx.error as string, "Timed out");
});

Deno.test("a failed IAM listing fails the scan without writing", async () => {
  const fake = tenancy();
  const regional = fake.handlers["us-ashburn-1:searchResources"];
  fake.handlers["us-ashburn-1:searchResources"] = (arg, signal) => {
    if ((arg as { query: string }).query.startsWith("query compartment")) {
      throw ociError(500, "InternalServerError", "oops");
    }
    return regional(arg, signal);
  };
  const t = setup(fake);
  await assertRejects(
    () => t.run(),
    Error,
    "IAM listing in us-ashburn-1 failed",
  );
  assertEquals(t.store.writes, []);
});

Deno.test("includeGlobal false still reads compartments for paths, stores no IAM", async () => {
  const fake = tenancy();
  const t = setup(fake, { args: { includeGlobal: false } });
  await t.run();
  assert(
    fake.searches("us-ashburn-1").includes(
      "query compartment, policy resources",
    ),
  );
  const w = t.store.last;
  assertEquals(w.rows.some((r) => r.region === "global"), false);
  assertEquals(w.covered.some((c) => c.region === "global"), false);
  assertEquals(
    w.rows.find((r) => r.resourceKey === "ocid1.instance.oc1.iad.i1")!
      .compartmentPath,
    "/prod/network",
  );
  assertEquals(w.complete, true);
});

Deno.test("onlyTypes narrows the queries and the removal scopes", async () => {
  const fake = tenancy();
  const t = setup(fake, { args: { onlyTypes: ["instance", "policy"] } });
  await t.run();
  assertEquals(fake.searches("us-phoenix-1"), ["query instance resources"]);
  assert(
    fake.searches("us-ashburn-1").includes(
      "query compartment, policy resources",
    ),
  );
  const w = t.store.last;
  assertEquals(keys(w), [
    "ocid1.instance.oc1.iad.i1",
    "ocid1.policy.oc1..admin",
  ]);
  const scopes = Object.fromEntries(w.covered.map((c) => [c.region, c.types]));
  assertEquals(scopes["us-ashburn-1"], ["instance"]);
  assertEquals(scopes["global"], ["policy"]);
  assertEquals(w.complete, false);
});

Deno.test("onlyTypes rejects anything that isn't a type name", async () => {
  for (const bad of ["instance resources where 1=1 || vcn", "all", "ALL"]) {
    const t = setup(tenancy(), { args: { onlyTypes: [bad] } });
    await assertRejects(() => t.run(), Error, "onlyTypes must be", bad);
  }
  const t = setup(tenancy(), {
    args: { onlyTypes: ["policy"], includeGlobal: false },
  });
  await assertRejects(() => t.run(), Error, "nothing would be read");
});

Deno.test("onlyRegions and skipRegions limit what is read and covered", async () => {
  const fake = tenancy();
  const t = setup(fake, {
    globalArgs: { skipRegions: ["us-phoenix-1", "us-phoneix-1"] },
  });
  await t.run();
  assertEquals(fake.searches("us-phoenix-1"), []);
  assertEquals(t.summary()!.skippedRegions, ["us-phoenix-1"]);
  assertEquals(
    t.store.last.covered.some((c) => c.region === "us-phoenix-1"),
    false,
  );
  assert(
    t.getLogs().some((l) =>
      l.level === "warning" && JSON.stringify(l).includes("us-phoneix-1")
    ),
  );

  const fake2 = tenancy();
  const t2 = setup(fake2, { args: { onlyRegions: ["us-phoenix-1"] } });
  await t2.run();
  assertEquals(
    fake2.searches("us-ashburn-1").includes("query all resources"),
    false,
  );
  assertEquals(t2.store.last.complete, false);
});

/** A tenancy whose IAM listing works but whose regions answer `handler`. */
function regionsAnswer(handler: Handler): FakeOci {
  const fake = tenancy();
  for (const region of ["us-ashburn-1", "us-phoenix-1"]) {
    const original = fake.handlers[`${region}:searchResources`];
    fake.handlers[`${region}:searchResources`] = (arg, signal) =>
      (arg as { query: string }).query.startsWith("query compartment")
        ? original(arg, signal)
        : handler(arg, signal);
  }
  return fake;
}

Deno.test("every region failing throws without writing", async () => {
  const fake = regionsAnswer(() => {
    throw ociError(404, "NotAuthorizedOrNotFound", "no access");
  });
  const t = setup(fake);
  await assertRejects(() => t.run(), Error, "Every region's listing failed");
  assertEquals(t.store.writes, []);
});

Deno.test("credentials that can't see the root policy fail the scan, whatever the arguments", async () => {
  for (
    const args of [
      {},
      { includeGlobal: false },
      { onlyTypes: ["instance"] },
    ]
  ) {
    // Search sees nothing at all: every region empty, no IAM.
    const fake = tenancy({}, { "us-ashburn-1": [], "us-phoenix-1": [] });
    fake.handlers["us-ashburn-1:searchResources"] = () => ({ items: [] });
    const t = setup(fake, { args });
    await assertRejects(
      () => t.run(),
      Error,
      "no policy in the root compartment",
      JSON.stringify(args),
    );
    assertEquals(t.store.writes, [], JSON.stringify(args));
  }
});

Deno.test("an in-progress or unknown subscription is neither read nor covered", async () => {
  const fake = tenancy({
    "us-ashburn-1:listRegionSubscriptions": () => [
      { regionName: "us-ashburn-1", status: "READY", isHomeRegion: true },
      { regionName: "us-phoenix-1", status: "IN_PROGRESS" },
      { regionName: "eu-frankfurt-1", status: "SUSPENDED" },
    ],
  });
  const t = setup(fake);
  await t.run();
  assertEquals(fake.searches("us-phoenix-1"), []);
  assertEquals(
    t.store.last.covered.map((c) => c.region).sort(),
    ["global", "us-ashburn-1"],
  );
  assertEquals(t.summary()!.disabledRegions, [
    "eu-frankfurt-1",
    "us-phoenix-1",
  ]);
});

Deno.test("subscriptions without a ready home region are refused", async () => {
  for (const subs of [[], [{ regionName: "us-ashburn-1", status: "READY" }]]) {
    const fake = tenancy({
      "us-ashburn-1:listRegionSubscriptions": () => subs,
    });
    const t = setup(fake);
    await assertRejects(() => t.run(), Error, "no ready home region");
    assertEquals(t.store.writes, []);
  }
});

Deno.test("a skipped region that isn't subscribed is still left alone", async () => {
  const fake = tenancy();
  const t = setup(fake, { globalArgs: { skipRegions: ["eu-frankfurt-1"] } });
  await t.run();
  assertEquals(
    t.store.last.covered.some((c) => c.region === "eu-frankfurt-1"),
    false,
  );
});

Deno.test("a tenancy-level failure throws a clear error", async () => {
  const fake = tenancy({
    "us-ashburn-1:listRegions": () => {
      throw ociError(401, "NotAuthenticated", "bad key");
    },
  });
  const t = setup(fake);
  await assertRejects(
    () => t.run(),
    Error,
    "Tenancy-level call in us-ashburn-1 failed",
  );
  assertEquals(t.store.writes, []);
});

Deno.test("a database failure fails the scan and writes no summary", async () => {
  const store = new FakeStore(new Error("connection refused"));
  const t = setup(tenancy(), { store });
  await assertRejects(() => t.run(), Error, "nothing was changed");
  assertEquals(t.summary(), undefined);
  assert(store.closed);
});

Deno.test("database errors never carry the URL or its password", async () => {
  const url = "postgres://inv:S3cr%23t@db.example.com:5432/inv";
  const store = new FakeStore(
    new Error(`could not connect to ${url} as inv with S3cr#t`),
  );
  const t = setup(tenancy(), { store, globalArgs: { databaseUrl: url } });
  const e = await assertRejects(() => t.run(), Error);
  assert(!e.message.includes("S3cr"), e.message);
  assertStringIncludes(e.message, "***");

  // A URL the driver can't parse: its message would quote it.
  const bad = setup(tenancy(), {
    store: undefined,
    globalArgs: { databaseUrl: "postgres://inv:pa#ss@db.example.com:x/inv" },
  });
  const run = () =>
    behavior.methods.scan.execute(
      {
        concurrency: 1,
        callTimeoutSeconds: 5,
        includeGlobal: true,
        _oci: tenancy(),
      } as never,
      bad.context as never,
    );
  const e2 = await assertRejects(
    run,
    Error,
    "Could not set up the Postgres client",
  );
  assert(!e2.message.includes("pa#ss"), e2.message);
});

Deno.test("redact covers the URL, the raw password and the decoded one", () => {
  const url = "postgres://u:p%40ss@h/db";
  assertEquals(
    redact(`a ${url} b p%40ss c p@ss`, url),
    "a *** b *** c ***",
  );
  assertEquals(redact("nothing secret", "postgres://h/db"), "nothing secret");
});

Deno.test("NUL characters are stripped and items without an OCID skipped", async () => {
  const fake = tenancy({}, {
    "us-ashburn-1": [
      item("Bucket", "ocid1.bucket.oc1.iad.b", {
        displayName: "bad\u0000name",
        freeformTags: { "k\u0000": "v\u0000" },
      }),
      { resourceType: "Bucket" } as SearchItem,
    ],
    "us-phoenix-1": [],
  });
  const t = setup(fake);
  await t.run();
  const row = t.store.last.rows.find((r) =>
    r.resourceKey === "ocid1.bucket.oc1.iad.b"
  )!;
  assertEquals(row.displayName, "badname");
  assertEquals(row.freeformTags, { k: "v" });
  assertEquals(
    t.store.last.rows.filter((r) => r.region === "us-ashburn-1").length,
    1,
  );
});

Deno.test("the run's signal reaches the store, and held-back regions are reported", async () => {
  const controller = new AbortController();
  const store = new FakeStore();
  store.heldBack = ["us-phoenix-1"];
  const t = setup(tenancy(), {
    store,
    signal: controller.signal,
    args: { allowEmptyRegions: false },
  });
  await t.run();
  assertEquals(store.signals.length, 1);
  assert(store.signals[0], "no signal passed to the store");
  assertEquals(store.last.allowEmptyScopes, false);
  assertEquals(t.summary()!.heldBackRegions, ["us-phoenix-1"]);
  assert(
    t.getLogs().some((l) =>
      l.level === "warning" && JSON.stringify(l).includes("us-phoenix-1")
    ),
  );
});

Deno.test("cancelling the run stops it instead of recording errors", async () => {
  const controller = new AbortController();
  const fake = tenancy({
    "us-phoenix-1:searchResources": (arg, signal) => {
      controller.abort(new Error("cancelled by user"));
      return hang(arg, signal);
    },
  });
  const t = setup(fake, { signal: controller.signal });
  await assertRejects(() => t.run(), Error, "cancelled by user");
  assertEquals(t.store.writes, []);
});

Deno.test("refuses a schema name that isn't a plain identifier", async () => {
  const t = setup(tenancy(), {
    globalArgs: { databaseSchema: "inv; drop table x" },
  });
  await assertRejects(() => t.run(), Error, "databaseSchema");
});

Deno.test("homeRegion is required when nothing supplies it", async () => {
  const t = setup(tenancy(), { globalArgs: { homeRegion: undefined } });
  await assertRejects(() => t.run(), Error, "Set homeRegion");
});

Deno.test("compartmentPaths follows parents to the root and stops at gaps", () => {
  const paths = compartmentPaths(TENANCY, [
    item("Compartment", NET, { compartmentId: PROD, displayName: "network" }),
    item("Compartment", PROD, { compartmentId: TENANCY, displayName: "prod" }),
    item("Compartment", "orphan", {
      compartmentId: "unknown-parent",
      displayName: "lost",
    }),
    item("Compartment", "a", { compartmentId: "b", displayName: "a" }),
    item("Compartment", "b", { compartmentId: "a", displayName: "b" }),
  ]);
  assertEquals(paths.get(TENANCY), "/");
  assertEquals(paths.get(PROD), "/prod");
  assertEquals(paths.get(NET), "/prod/network");
  assertEquals(paths.get("orphan"), undefined);
  assertEquals(paths.get("a"), undefined);
});

Deno.test("row helpers: OCIDs are keys, empty tags are null, bad dates are null", () => {
  const row = rowFromSearch(
    item("Bucket", "ocid1.bucket.oc1.iad.b", {
      displayName: "",
      timeCreated: "not a date",
      freeformTags: {},
    }),
    "us-ashburn-1",
    TENANCY,
    null,
    new Map(),
  );
  assertEquals(row.resourceKey, "ocid1.bucket.oc1.iad.b");
  assertEquals(row.displayName, null);
  assertEquals(row.timeCreated, null);
  assertEquals(row.freeformTags, null);
  assertEquals(row.compartmentPath, null);
  const dated = rowFromSearch(
    item("Bucket", "x", { timeCreated: new Date("2026-05-06T00:00:00Z") }),
    "us-ashburn-1",
    TENANCY,
    null,
    new Map(),
  );
  assertEquals(dated.timeCreated, "2026-05-06T00:00:00.000Z");
});

Deno.test("type helpers", () => {
  assert(isGlobalType("Compartment"));
  assert(isGlobalType("TagNamespace"));
  assert(!isGlobalType("Instance"));
  assertEquals(searchQuery(null), "query all resources");
  assertEquals(searchQuery(["vcn", "subnet"]), "query vcn, subnet resources");
});
