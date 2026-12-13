/**
 * OCI calls for the resource inventory: authentication, region discovery and
 * Resource Search. Every call here is read-only.
 *
 * @module
 */
import * as common from "npm:oci-common@2.149.0";
import * as identity from "npm:oci-identity@2.149.0";
import * as resourcesearch from "npm:oci-resourcesearch@2.149.0";

/** A Resource Search hit. */
export interface SearchItem {
  resourceType: string;
  identifier: string;
  compartmentId?: string;
  displayName?: string;
  availabilityDomain?: string;
  lifecycleState?: string;
  /** The SDK types this as a Date; on the wire it is an ISO string. */
  timeCreated?: Date | string;
  freeformTags?: Record<string, string>;
  definedTags?: Record<string, Record<string, unknown>>;
  systemTags?: Record<string, Record<string, unknown>>;
}

/** A region subscription. */
export interface Subscription {
  regionKey?: string;
  regionName?: string;
  status?: string;
  isHomeRegion?: boolean;
}

/** The OCI calls the scan makes in one region. */
export interface OciApi {
  listRegions(): Promise<{ key?: string; name?: string }[]>;
  listRegionSubscriptions(tenancyId: string): Promise<Subscription[]>;
  searchResources(
    query: string,
    page?: string,
  ): Promise<{ items: SearchItem[]; nextPage?: string }>;
  /** Release the clients' connections. */
  close(): void;
}

/** Authenticated access to a tenancy. Tests pass a fake through `_oci`. */
export interface Connection {
  tenancyId: string;
  /** Region of the config file profile, when authenticating from one. */
  region: string | null;
  /** The API in `region`; every call stops when `signal` aborts. */
  api(region: string, signal: AbortSignal): OciApi;
}

/** The credential arguments a behavior takes. */
export interface AuthArgs {
  tenancyId?: string;
  userId?: string;
  fingerprint?: string;
  privateKey?: string;
  passphrase?: string;
  configFile?: string;
  profile?: string;
}

/** Largest page Resource Search returns. */
export const SEARCH_PAGE_SIZE = 1000;

const KEY_ARGS = [
  "tenancyId",
  "userId",
  "fingerprint",
  "privateKey",
  "passphrase",
] as const;

/**
 * API key auth when any key argument is set, otherwise the config file. A key
 * argument that is set but blank (for example a vault value that resolved to
 * "") is an error, never a silent fallback to whatever config file the host
 * has.
 */
function authFrom(g: AuthArgs): {
  provider: common.AuthenticationDetailsProvider;
  tenancyId: string;
  region: string | null;
} {
  const explicit = KEY_ARGS.some((k) => g[k] !== undefined);
  if (!explicit) {
    let provider: common.ConfigFileAuthenticationDetailsProvider;
    try {
      provider = new common.ConfigFileAuthenticationDetailsProvider(
        g.configFile,
        g.profile,
      );
    } catch (e) {
      throw new Error(
        `Could not read the OCI config file ${
          g.configFile ?? "~/.oci/config"
        } (profile ${
          g.profile ?? "DEFAULT"
        }); set the key arguments instead or fix the file: ${errorText(e)}`,
      );
    }
    let region: string | null = null;
    try {
      region = provider.getRegion()?.regionId ?? null;
    } catch {
      // No region in the profile: homeRegion must be set.
    }
    return { provider, tenancyId: provider.getTenantId(), region };
  }
  if (g.configFile !== undefined || g.profile !== undefined) {
    throw new Error(
      "Set either the key arguments (tenancyId, userId, fingerprint, privateKey) or configFile/profile, not both.",
    );
  }
  const { tenancyId, userId, fingerprint, privateKey, passphrase } = g;
  if (
    !tenancyId?.trim() || !userId?.trim() || !fingerprint?.trim() ||
    !privateKey?.trim() || (passphrase !== undefined && !passphrase.trim())
  ) {
    throw new Error(
      "Key arguments are incomplete: set tenancyId, userId, fingerprint and privateKey to non-empty values (passphrase optional, but not empty), or set none of them to use the OCI config file.",
    );
  }
  // A key pasted into a single-line secret often arrives with literal \n.
  const pem = privateKey.includes("\n")
    ? privateKey
    : privateKey.replaceAll("\\n", "\n");
  return {
    provider: new common.SimpleAuthenticationDetailsProvider(
      tenancyId.trim(),
      userId.trim(),
      fingerprint.trim(),
      pem,
      passphrase ?? null,
    ),
    tenancyId: tenancyId.trim(),
    region: null,
  };
}

/** Settle with `p`, or reject as soon as `signal` aborts. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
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

/** The real SDK, authenticated from the behavior's arguments. */
export function sdkConnection(g: AuthArgs): Connection {
  const auth = authFrom(g);
  const params = { authenticationDetailsProvider: auth.provider };
  return {
    tenancyId: auth.tenancyId,
    region: auth.region,
    api(region, signal) {
      // The signal also goes to fetch, so an abandoned call is cancelled.
      const config = { httpOptions: { signal } };
      let idc: identity.IdentityClient | undefined;
      let rsc: resourcesearch.ResourceSearchClient | undefined;
      const id = () => {
        if (!idc) {
          idc = new identity.IdentityClient(params, config);
          idc.regionId = region;
        }
        return idc;
      };
      const rs = () => {
        if (!rsc) {
          rsc = new resourcesearch.ResourceSearchClient(params, config);
          rsc.regionId = region;
        }
        return rsc;
      };
      const run = <T>(p: () => Promise<T>) => abortable(p(), signal);
      return {
        listRegions: () => run(async () => (await id().listRegions({})).items),
        listRegionSubscriptions: (tenancyId) =>
          run(async () =>
            (await id().listRegionSubscriptions({ tenancyId })).items
          ),
        searchResources: (query, page) =>
          run(async () => {
            const res = await rs().searchResources({
              searchDetails: {
                type: "Structured",
                query,
                matchingContextType: resourcesearch.models.SearchDetails
                  .MatchingContextType.None,
              },
              limit: SEARCH_PAGE_SIZE,
              page,
            });
            return {
              items: res.resourceSummaryCollection.items ?? [],
              nextPage: res.opcNextPage,
            };
          }),
        close: () => {
          idc?.close();
          rsc?.close();
        },
      };
    },
  };
}

/** An OCI error as `<status> <code>: <message>`, or the plain message. */
export function errorText(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as {
      statusCode?: number;
      serviceCode?: string;
      message?: string;
    };
    if (err.serviceCode) {
      return `${err.statusCode ?? ""} ${err.serviceCode}: ${err.message ?? ""}`
        .trim();
    }
    if (err.message) return err.message;
  }
  return String(e);
}

/** Every page of a structured search. */
export async function searchAll(
  api: OciApi,
  query: string,
): Promise<SearchItem[]> {
  const items: SearchItem[] = [];
  let page: string | undefined;
  do {
    const res = await api.searchResources(query, page);
    items.push(...res.items);
    page = res.nextPage;
  } while (page);
  return items;
}

/** Every region in the realm, with the tenancy's subscription to it. */
export async function tenancyRegions(
  api: OciApi,
  tenancyId: string,
): Promise<
  { name: string; key: string | null; status: string; home: boolean }[]
> {
  const [all, subs] = await Promise.all([
    api.listRegions(),
    api.listRegionSubscriptions(tenancyId),
  ]);
  const byName = new Map<
    string,
    { name: string; key: string | null; status: string; home: boolean }
  >();
  for (const r of all) {
    if (!r.name) continue;
    byName.set(r.name, {
      name: r.name,
      key: r.key ?? null,
      status: "NOT_SUBSCRIBED",
      home: false,
    });
  }
  for (const s of subs) {
    if (!s.regionName) continue;
    const prev = byName.get(s.regionName);
    byName.set(s.regionName, {
      name: s.regionName,
      key: prev?.key ?? s.regionKey ?? null,
      status: s.status ?? "UNKNOWN",
      home: s.isHomeRegion === true,
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
