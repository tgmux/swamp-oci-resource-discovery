/**
 * Inventories every resource in an OCI tenancy, in every subscribed region,
 * into Postgres.
 *
 * Each region is read with one OCI Resource Search query (`query all
 * resources`), which covers every compartment and every searchable resource
 * type at once and needs no setup. Tenancy-wide IAM resources (compartments,
 * users, groups, policies, identity providers, tag namespaces and defaults)
 * are read once, in the home region, and stored with region `global`.
 *
 * Rows are upserted into `<schema>.resources`; resources no longer seen in a
 * scope the scan read completely get `removed_at`. Each scan is recorded in
 * `<schema>.scans`. Regions come from the tenancy's subscriptions, so nobody
 * has to keep a list.
 *
 * Read-only against OCI: Identity ListRegions and ListRegionSubscriptions,
 * and Resource Search SearchResources.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type Connection,
  errorText,
  mapPool,
  sdkConnection,
  searchAll,
  type SearchItem,
  tenancyRegions,
} from "./_lib/oci.ts";
import {
  checkSchemaName,
  type CoveredScope,
  type InventoryStore,
  PgStore,
  type ResourceRow,
} from "./_lib/store.ts";

export type { Connection, OciApi, SearchItem } from "./_lib/oci.ts";
export type {
  InventoryStore,
  ResourceRow,
  ScanWrite,
  WriteResult,
} from "./_lib/store.ts";

const GlobalArgsSchema = z.object({
  tenancyId: z.string().optional().describe(
    "Tenancy OCID for API key authentication. Set it with userId, fingerprint and privateKey, or leave all four out to use the OCI config file.",
  ),
  userId: z.string().optional().describe(
    "User OCID the API key belongs to.",
  ),
  fingerprint: z.string().optional().describe(
    "Fingerprint of the API signing key.",
  ),
  privateKey: z.string().meta({ sensitive: true }).optional().describe(
    "API signing private key (PEM). Wire with a vault.get(...) expression.",
  ),
  passphrase: z.string().meta({ sensitive: true }).optional().describe(
    "Passphrase of the private key, if it has one.",
  ),
  configFile: z.string().optional().describe(
    "OCI config file used when no key arguments are set. Default ~/.oci/config.",
  ),
  profile: z.string().optional().describe(
    "Profile in the config file. Default DEFAULT.",
  ),
  homeRegion: z.string().optional().describe(
    "Region for the tenancy-level calls and the IAM listing; any subscribed region works. Defaults to the config file profile's region; required with key arguments, or with a profile that has none.",
  ),
  label: z.string().optional().describe(
    "Free-form tenancy label stored on every row, e.g. the profile name.",
  ),
  skipRegions: z.array(z.string()).default([]).describe(
    "Regions never to read, e.g. ones whose endpoints are unreachable from where swamp runs. Their rows in Postgres are left as they are.",
  ),
  databaseUrl: z.string().min(1).meta({ sensitive: true }).describe(
    "Postgres connection URL, including credentials and sslmode. Store it with swamp vault put and wire it with a vault.get(...) expression.",
  ),
  databaseSchema: z.string().default("oci_inventory").describe(
    "Postgres schema for the tables; created if missing.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ScanArgsSchema = z.object({
  concurrency: z.number().int().min(1).max(20).default(4).describe(
    "How many regions to read at once.",
  ),
  callTimeoutSeconds: z.number().int().min(5).max(900).default(120).describe(
    "Time limit for one listing (one region, all pages) and for each tenancy-level call.",
  ),
  onlyRegions: z.array(z.string()).optional().describe(
    "Read only these regions (for testing or a quick look). The scan is then never marked complete.",
  ),
  onlyTypes: z.array(z.string()).optional().describe(
    "Read only these Resource Search types, e.g. instance, vcn, bucket. Removal marking is limited to them, and the scan is never marked complete.",
  ),
  allowEmptyRegions: z.boolean().default(false).describe(
    "Mark rows removed in a region whose listing came back empty. Off by default: an empty listing over live rows is more likely Search not seeing the region than everything in it being deleted, so those rows are held back and reported instead.",
  ),
  includeGlobal: z.boolean().default(true).describe(
    "Read tenancy-wide IAM resources (compartments, users, groups, policies, identity providers, tag namespaces and defaults) into region 'global'.",
  ),
});

type ScanArgs = z.infer<typeof ScanArgsSchema>;

const RegionResultSchema = z.object({
  region: z.string().describe(
    "OCI region, or 'global' for the tenancy-wide IAM listing.",
  ),
  complete: z.boolean().describe(
    "Every page of the region's listing was read; rows not seen are marked removed.",
  ),
  resources: z.number(),
  resourceTypes: z.number().describe("Distinct resource types seen."),
  goneSkipped: z.number().describe(
    "Results left out because they were terminated or deleted; Search keeps them for a while.",
  ),
  error: z.string().nullable(),
  seconds: z.number(),
});

type RegionResult = z.infer<typeof RegionResultSchema>;

const SummarySchema = z.object({
  scanId: z.string(),
  tenancyId: z.string(),
  label: z.string().nullable(),
  homeRegion: z.string().describe(
    "Region the tenancy-level calls and the IAM listing went to.",
  ),
  tenancyHomeRegion: z.string().nullable(),
  databaseSchema: z.string(),
  regions: z.array(RegionResultSchema),
  skippedRegions: z.array(z.string()),
  disabledRegions: z.array(z.string()).describe(
    "Regions not subscribed, or whose subscription is still in progress.",
  ),
  resources: z.number(),
  inserted: z.number(),
  updated: z.number(),
  removed: z.number(),
  heldBackRegions: z.array(z.string()).describe(
    "Regions read completely but empty while Postgres still had live rows there; those rows were not marked removed (see allowEmptyRegions).",
  ),
  complete: z.boolean().describe(
    "Every region (and the IAM listing) was read completely.",
  ),
  startedAt: z.string(),
  finishedAt: z.string(),
});

/**
 * Tenancy-wide IAM types. Search can return them from any region; they are
 * read once, in the home region, and stored under region `global`.
 */
export const GLOBAL_TYPES = [
  "compartment",
  "group",
  "identityprovider",
  "policy",
  "tagdefault",
  "tagnamespace",
  "user",
];

const GLOBAL = new Set(GLOBAL_TYPES);

/** Whether a Search resource type is tenancy-wide. */
export function isGlobalType(type: string): boolean {
  return GLOBAL.has(type.toLowerCase());
}

/** Search keeps deleted resources for a while; they are not inventoried. */
const GONE_STATES = new Set(["TERMINATED", "DELETED"]);

/** Whether a search result is a resource that no longer exists. */
export function isGone(item: { lifecycleState?: string }): boolean {
  return GONE_STATES.has((item.lifecycleState ?? "").toUpperCase());
}

/** A type name as Search's query language accepts it. */
const TYPE_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Compartment OCID -> path from the root compartment (`/`, `/prod`,
 * `/prod/network`). A compartment whose parent chain can't be followed to the
 * tenancy has no entry.
 */
export function compartmentPaths(
  tenancyId: string,
  compartments: SearchItem[],
): Map<string, string> {
  const byId = new Map(
    compartments.map((c) => [c.identifier, c] as const),
  );
  const paths = new Map<string, string>([[tenancyId, "/"]]);
  const resolve = (id: string, depth: number): string | null => {
    const known = paths.get(id);
    if (known !== undefined) return known;
    const c = byId.get(id);
    // Compartments nest at most six deep; anything deeper is a cycle.
    if (!c?.compartmentId || depth > 10) return null;
    const parent = resolve(c.compartmentId, depth + 1);
    if (parent === null) return null;
    const path = `${parent === "/" ? "" : parent}/${
      c.displayName ?? c.identifier
    }`;
    paths.set(id, path);
    return path;
  };
  for (const c of compartments) resolve(c.identifier, 0);
  return paths;
}

function isoOrNull(value: Date | string | undefined): string | null {
  if (value === undefined || value === null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function emptyToNull<T extends object>(value: T | undefined): T | null {
  return value && Object.keys(value).length > 0 ? value : null;
}

/**
 * `value` with NUL characters removed from every string in it: Postgres
 * refuses them in text and jsonb, and one would fail the whole write.
 */
export function withoutNul<T>(value: T): T {
  if (typeof value === "string") {
    return (value.includes("\u0000")
      ? value.replaceAll("\u0000", "")
      : value) as T;
  }
  if (Array.isArray(value)) return value.map(withoutNul) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)]),
    ) as T;
  }
  return value;
}

/** Whether a search result can be stored: it has an OCID and a type. */
function usable(item: SearchItem): boolean {
  return typeof item.identifier === "string" && item.identifier !== "" &&
    typeof item.resourceType === "string" && item.resourceType !== "";
}

/** A row from a Resource Search result. */
export function rowFromSearch(
  item: SearchItem,
  region: string,
  tenancyId: string,
  label: string | null,
  paths: Map<string, string>,
): ResourceRow {
  return withoutNul({
    resourceKey: item.identifier,
    tenancyId,
    label,
    region,
    compartmentId: item.compartmentId ?? null,
    compartmentPath: item.compartmentId
      ? paths.get(item.compartmentId) ?? null
      : null,
    resourceType: item.resourceType,
    displayName: item.displayName || null,
    availabilityDomain: item.availabilityDomain || null,
    lifecycleState: item.lifecycleState || null,
    timeCreated: isoOrNull(item.timeCreated),
    freeformTags: emptyToNull(item.freeformTags),
    definedTags: emptyToNull(item.definedTags),
    systemTags: emptyToNull(item.systemTags),
  });
}

/**
 * `text` with the database URL, and the password in it, replaced: driver
 * errors can quote either.
 */
export function redact(text: string, databaseUrl: string): string {
  const secrets = [databaseUrl];
  const password = /^[a-z0-9+.-]+:\/\/[^:/?#@]*:([^@]*)@/i.exec(databaseUrl)
    ?.[1];
  if (password) {
    secrets.push(password);
    try {
      secrets.push(decodeURIComponent(password));
    } catch {
      // Not percent-encoded.
    }
  }
  let out = text;
  for (const secret of secrets.filter((x) => x.length > 0)) {
    out = out.replaceAll(secret, "***");
  }
  return out;
}

/** A structured query for these types, or every type. */
export function searchQuery(types: string[] | null): string {
  return types ? `query ${types.join(", ")} resources` : "query all resources";
}

interface Context {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  logger?: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** Behavior type that inventories every OCI resource into Postgres. */
export const behavior = {
  type: "@dodgy-cloud/oci-resource-inventory",
  version: "2026.12.13.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    scan: {
      description:
        "Result of the latest scan: per-region coverage and errors, and what changed in Postgres",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    scan: {
      description:
        "Read every resource in every subscribed region with Resource Search and upsert it into Postgres",
      arguments: ScanArgsSchema,
      execute: async (
        // `_oci` and `_store` are for tests only; not in the schema.
        args: ScanArgs & { _oci?: Connection; _store?: InventoryStore },
        context: Context,
      ) => {
        const g = context.globalArgs;
        const log = context.logger;
        const signal = context.signal;
        const startedAt = new Date().toISOString();
        const scanId = crypto.randomUUID();
        const label = g.label ?? null;
        const timeoutSeconds = args.callTimeoutSeconds ?? 120;
        const schema = checkSchemaName(g.databaseSchema ?? "oci_inventory");
        const includeGlobal = args.includeGlobal ?? true;
        const onlyTypes = args.onlyTypes?.length
          ? [...new Set(args.onlyTypes.map((t) => t.trim()).filter(Boolean))]
          : null;
        for (const t of onlyTypes ?? []) {
          // "all" would turn the query into query all resources.
          if (!TYPE_NAME.test(t) || t.toLowerCase() === "all") {
            throw new Error(
              `onlyTypes must be Resource Search type names such as instance or vcn, got ${
                JSON.stringify(t)
              }`,
            );
          }
        }
        if (
          onlyTypes && !includeGlobal && onlyTypes.every((t) => isGlobalType(t))
        ) {
          throw new Error(
            "onlyTypes lists only IAM types, which includeGlobal false leaves out: nothing would be read.",
          );
        }
        const oci = args._oci ?? sdkConnection(g);
        const tenancyId = oci.tenancyId;
        const homeRegion = (g.homeRegion ?? oci.region ?? "").trim()
          .toLowerCase();
        if (!homeRegion) {
          throw new Error(
            "Set homeRegion: the key arguments carry no region, and neither does the config file profile.",
          );
        }

        /** Run `fn` against `region`'s API with a bounded signal. */
        const inRegion = async <T>(
          region: string,
          fn: (api: ReturnType<Connection["api"]>) => Promise<T>,
        ): Promise<T> => {
          const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
          // Aborted once fn settles, so nothing it left running carries on.
          const done = new AbortController();
          const api = oci.api(
            region,
            AbortSignal.any([
              timeout,
              done.signal,
              ...(signal ? [signal] : []),
            ]),
          );
          const b = { timeout };
          try {
            return await fn(api);
          } catch (e) {
            if (signal?.aborted) throw e;
            if (b.timeout.aborted) {
              throw new Error(`Timed out after ${timeoutSeconds}s`);
            }
            throw e;
          } finally {
            done.abort();
            api.close();
          }
        };

        log?.info("Inventorying {label} via {homeRegion}", {
          label: label ?? "(unlabelled tenancy)",
          homeRegion,
        });

        // Tenancy level: failure here means bad credentials or an
        // unreachable region, so the scan fails.
        let regions: Awaited<ReturnType<typeof tenancyRegions>>;
        try {
          regions = await inRegion(
            homeRegion,
            (api) => tenancyRegions(api, tenancyId),
          );
        } catch (e) {
          if (signal?.aborted) throw e;
          throw new Error(
            `Tenancy-level call in ${homeRegion} failed (check the credentials and that ${homeRegion} is reachable): ${
              errorText(e)
            }`,
          );
        }

        const norm = (list?: string[]) =>
          new Set(
            (list ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean),
          );
        const skip = norm(g.skipRegions);
        const only = args.onlyRegions ? norm(args.onlyRegions) : null;
        const known = new Set(regions.map((r) => r.name));
        for (const r of [...skip, ...(only ?? [])]) {
          if (!known.has(r)) {
            log?.warning(
              "Region {region} is not a region in this realm; check the spelling",
              { region: r },
            );
          }
        }
        const ready = (r: { status: string }) => r.status === "READY";
        const disabledRegions = regions.filter((r) => !ready(r)).map((r) =>
          r.name
        );
        // Only a region the tenancy has no subscription to at all is known to
        // be empty; one in progress (or in a state this code doesn't know)
        // is left alone.
        const unsubscribed = regions
          .filter((r) => r.status === "NOT_SUBSCRIBED" && !skip.has(r.name))
          .map((r) => r.name);
        const skippedRegions = regions
          .filter((r) => ready(r) && skip.has(r.name)).map((r) => r.name);
        const targets = regions
          .filter((r) => ready(r) && !skip.has(r.name))
          .filter((r) => !only || only.has(r.name))
          .map((r) => r.name);

        const rows = new Map<string, ResourceRow>();
        const results: RegionResult[] = [];
        const covered: CoveredScope[] = [];

        // ---- IAM, once, in the home region. Compartments are always read
        // (every row's compartment path comes from them), and so are policies:
        // the tenancy's root policies prove the credentials can see it.
        const globalTypes = includeGlobal
          ? GLOBAL_TYPES.filter((t) =>
            !onlyTypes || onlyTypes.some((o) => o.toLowerCase() === t)
          )
          : [];
        let paths: Map<string, string>;
        {
          const started = Date.now();
          const query = searchQuery(
            [...new Set(["compartment", "policy", ...globalTypes])],
          );
          let items: SearchItem[];
          try {
            items = (await inRegion(
              homeRegion,
              (api) => searchAll(api, query),
            )).filter(usable);
          } catch (e) {
            if (signal?.aborted) throw e;
            // Without compartments every stored path would be wiped, and
            // without policies nothing proves the credentials see the
            // tenancy, so carrying on could mark everything removed.
            throw new Error(
              `IAM listing in ${homeRegion} failed, so nothing was written: ${
                errorText(e)
              }`,
            );
          }
          // Every tenancy has policies in its root compartment (the tenant
          // admin policy can't be deleted). Not seeing one means Search can't
          // see the tenancy, and an empty listing would read as "everything
          // was deleted".
          const rootPolicy = items.some((i) =>
            i.resourceType.toLowerCase() === "policy" &&
            i.compartmentId === tenancyId && !isGone(i)
          );
          if (!rootPolicy) {
            throw new Error(
              "Resource Search shows no policy in the root compartment, so these credentials can't see the tenancy; nothing was written. They need at least inspect on the tenancy's resources (see Permissions in the README).",
            );
          }
          // Deleted compartments still name the path of what was in them.
          paths = compartmentPaths(
            tenancyId,
            items.filter((i) => i.resourceType.toLowerCase() === "compartment"),
          );
          if (globalTypes.length > 0) {
            const wanted = new Set(globalTypes);
            const live = items.filter((i) =>
              wanted.has(i.resourceType.toLowerCase())
            );
            const kept = live.filter((i) => !isGone(i));
            for (const item of kept) {
              const row = rowFromSearch(
                item,
                "global",
                tenancyId,
                label,
                paths,
              );
              rows.set(row.resourceKey, row);
            }
            covered.push(
              onlyTypes
                ? { region: "global", types: globalTypes }
                : { region: "global" },
            );
            results.push({
              region: "global",
              complete: true,
              resources: kept.length,
              resourceTypes: new Set(kept.map((i) => i.resourceType)).size,
              goneSkipped: live.length - kept.length,
              error: null,
              seconds: (Date.now() - started) / 1000,
            });
          }
          log?.info(
            "IAM: {compartments} compartments, {rows} tenancy-wide resources kept",
            {
              compartments: paths.size - 1,
              rows: rows.size,
            },
          );
        }

        // ---- Every region, one listing each.
        const regionalTypes = onlyTypes
          ? onlyTypes.filter((t) => !isGlobalType(t))
          : null;
        const regionQuery = searchQuery(regionalTypes);
        const listRegions = regionalTypes?.length === 0 ? [] : targets;
        await mapPool(listRegions, args.concurrency ?? 4, async (region) => {
          const started = Date.now();
          try {
            const items = await inRegion(
              region,
              (api) => searchAll(api, regionQuery),
            );
            // IAM comes from the home region's listing instead.
            const regional = items.filter((i) =>
              usable(i) && !isGlobalType(i.resourceType)
            );
            const kept = regional.filter((i) => !isGone(i));
            for (const item of kept) {
              const row = rowFromSearch(item, region, tenancyId, label, paths);
              rows.set(row.resourceKey, row);
            }
            covered.push(
              regionalTypes ? { region, types: regionalTypes } : { region },
            );
            const result: RegionResult = {
              region,
              complete: true,
              resources: kept.length,
              resourceTypes: new Set(kept.map((i) => i.resourceType)).size,
              goneSkipped: regional.length - kept.length,
              error: null,
              seconds: (Date.now() - started) / 1000,
            };
            results.push(result);
            log?.info(
              "{region}: {count} resources of {types} types in {seconds}s",
              {
                region,
                count: result.resources,
                types: result.resourceTypes,
                seconds: Math.round(result.seconds),
              },
            );
          } catch (e) {
            if (signal?.aborted) throw e;
            const error = errorText(e);
            log?.warning("Region {region} failed: {error}", { region, error });
            results.push({
              region,
              complete: false,
              resources: 0,
              resourceTypes: 0,
              goneSkipped: 0,
              error,
              seconds: (Date.now() - started) / 1000,
            });
          }
        });

        // A region the tenancy isn't subscribed to has nothing in it.
        for (const r of unsubscribed) {
          if (!only || only.has(r)) covered.push({ region: r });
        }

        // Nothing read at all means something is wrong, not an empty tenancy.
        const regionResults = results.filter((r) => r.region !== "global");
        if (
          regionResults.length > 0 &&
          regionResults.every((r) => r.error !== null)
        ) {
          throw new Error(
            `Every region's listing failed; first error: ${
              regionResults[0].error
            }`,
          );
        }

        results.sort((a, b) => a.region.localeCompare(b.region));
        const complete = results.every((r) => r.complete) && !only &&
          !onlyTypes;
        const finishedAt = new Date().toISOString();
        let store: InventoryStore;
        try {
          store = args._store ?? new PgStore(g.databaseUrl, schema);
        } catch {
          // The driver's message can quote the URL, password included.
          throw new Error(
            "Could not set up the Postgres client from databaseUrl: check it is a valid URL (URL-encode special characters in the password) and that any SSL files it names are readable.",
          );
        }
        let written;
        try {
          written = await store.write({
            scanId,
            tenancyId,
            label,
            startedAt,
            finishedAt,
            complete,
            rows: [...rows.values()],
            covered,
            regions: results,
            errors: results.filter((r) => r.error).map((r) => ({
              region: r.region,
              error: r.error,
            })),
            allowEmptyScopes: args.allowEmptyRegions ?? false,
          }, signal);
        } catch (e) {
          if (signal?.aborted) throw e;
          throw new Error(
            `Writing ${rows.size} resources to Postgres failed (nothing was changed): ${
              redact(errorText(e), g.databaseUrl)
            }`,
          );
        } finally {
          await store.close().catch(() => {});
        }

        const handle = await context.writeResource("scan", "summary", {
          scanId,
          tenancyId,
          label,
          homeRegion,
          tenancyHomeRegion: regions.find((r) => r.home)?.name ?? null,
          databaseSchema: schema,
          regions: results,
          skippedRegions,
          disabledRegions,
          resources: rows.size,
          inserted: written.inserted,
          updated: written.updated,
          removed: written.removed,
          heldBackRegions: written.heldBack,
          complete,
          startedAt,
          finishedAt,
        });

        if (written.heldBack.length > 0) {
          log?.warning(
            "Search returned nothing in {regions}, where Postgres still has live rows; they were not marked removed. Check the credentials can see those regions, or rerun with allowEmptyRegions if they really are empty.",
            { regions: written.heldBack.join(", ") },
          );
        }

        log?.info(
          "Tenancy {tenancyId}: {resources} resources ({inserted} new, {removed} removed) across {regions} regions; complete: {complete}",
          {
            tenancyId,
            resources: rows.size,
            inserted: written.inserted,
            removed: written.removed,
            regions: results.filter((r) => r.region !== "global").length,
            complete,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
