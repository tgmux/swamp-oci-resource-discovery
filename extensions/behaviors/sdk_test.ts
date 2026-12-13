/**
 * Tests of the real OCI SDK wiring in _lib/oci.ts, with `fetch` stubbed out:
 * request signing with a generated key, retries, cancellation, and config
 * file authentication. No network calls are made.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import process from "node:process";
import { sdkConnection } from "./_lib/oci.ts";

const TENANCY = "ocid1.tenancy.oc1..aaaatest";
const USER = "ocid1.user.oc1..aaaatest";
const FINGERPRINT = "00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff";

/** A fresh RSA private key as PKCS#8 PEM. */
async function pem(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const b64 = btoa(String.fromCharCode(...der)).match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
}

interface Seen {
  url: string;
  signal?: AbortSignal;
  authorization: string | null;
}

/** Replace fetch for the duration of `fn`. */
async function withFetch(
  respond: (call: number, seen: Seen) => Response | Promise<Response>,
  fn: (seen: Seen[]) => Promise<void>,
) {
  const original = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const signal = init?.signal ?? request?.signal ?? undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const s: Seen = {
      url: String(request?.url ?? input),
      signal: signal ?? undefined,
      authorization: headers.get("authorization"),
    };
    seen.push(s);
    if (signal?.aborted) return Promise.reject(signal.reason);
    return Promise.resolve(respond(seen.length, s));
  }) as typeof fetch;
  try {
    await fn(seen);
  } finally {
    globalThis.fetch = original;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "opc-request-id": "test",
    },
  });
}

const unavailable = () =>
  json(503, { code: "ServiceUnavailable", message: "try later" });

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  name: "signed requests go to the region's endpoint, and 5xx is retried",
  ...opts,
  fn: async () => {
    const oci = sdkConnection({
      tenancyId: TENANCY,
      userId: USER,
      fingerprint: FINGERPRINT,
      // Stored on one line, as a vault value often is.
      privateKey: (await pem()).replaceAll("\n", "\\n"),
    });
    assertEquals(oci.tenancyId, TENANCY);
    await withFetch(
      (call) =>
        call === 1
          ? unavailable()
          : json(200, [{ key: "IAD", name: "us-ashburn-1" }]),
      async (seen) => {
        const api = oci.api("us-phoenix-1", new AbortController().signal);
        try {
          assertEquals(await api.listRegions(), [
            { key: "IAD", name: "us-ashburn-1" },
          ]);
        } finally {
          api.close();
        }
        assertEquals(seen.length, 2);
        assertStringIncludes(seen[0].url, "identity.us-phoenix-1.");
        assertStringIncludes(
          seen[0].authorization ?? "",
          `keyId="${TENANCY}/${USER}/${FINGERPRINT}"`,
        );
        // The signal reaches fetch, so an abandoned call is cancelled.
        assert(seen[0].signal);
      },
    );
  },
});

Deno.test({
  name: "a service error carries its status and code, and 4xx isn't retried",
  ...opts,
  fn: async () => {
    const oci = sdkConnection({
      tenancyId: TENANCY,
      userId: USER,
      fingerprint: FINGERPRINT,
      privateKey: await pem(),
    });
    await withFetch(
      () => json(404, { code: "NotAuthorizedOrNotFound", message: "nope" }),
      async (seen) => {
        const api = oci.api("us-ashburn-1", new AbortController().signal);
        try {
          const e = await assertRejects(() =>
            api.searchResources("query all resources")
          ) as { statusCode?: number; serviceCode?: string };
          assertEquals(e.statusCode, 404);
          assertEquals(e.serviceCode, "NotAuthorizedOrNotFound");
        } finally {
          api.close();
        }
        assertEquals(seen.length, 1);
      },
    );
  },
});

Deno.test({
  name: "aborting a call rejects at once and stops the SDK's retries",
  ...opts,
  fn: async () => {
    const oci = sdkConnection({
      tenancyId: TENANCY,
      userId: USER,
      fingerprint: FINGERPRINT,
      privateKey: await pem(),
    });
    await withFetch(unavailable, async (seen) => {
      const controller = new AbortController();
      const api = oci.api("us-ashburn-1", controller.signal);
      const started = Date.now();
      setTimeout(() => controller.abort(new Error("cancelled")), 100);
      await assertRejects(
        () => api.searchResources("query all resources"),
        Error,
        "cancelled",
      );
      assert(Date.now() - started < 1000);
      const atAbort = seen.length;
      // The backoff in flight (at most about 2 s here) runs out, the next
      // attempt finds the signal aborted, and the retrier gives up.
      await new Promise((r) => setTimeout(r, 3000));
      api.close();
      assert(
        seen.length <= atAbort + 1,
        `${seen.length - atAbort} requests after the abort`,
      );
      // A call made after the abort never reaches fetch.
      const before = seen.length;
      await assertRejects(() => api.listRegions());
      assertEquals(seen.length, before);
    });
  },
});

Deno.test({
  name: "a config file profile without a region takes homeRegion",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(`${dir}/key.pem`, await pem());
      await Deno.writeTextFile(
        `${dir}/config`,
        [
          "[DEFAULT]",
          `user=${USER}`,
          `fingerprint=${FINGERPRINT}`,
          `tenancy=${TENANCY}`,
          `key_file=${dir}/key.pem`,
          "",
        ].join("\n"),
      );
      const before = process.env.OCI_REGION;
      const oci = sdkConnection({
        configFile: `${dir}/config`,
        homeRegion: "us-phoenix-1",
      });
      assertEquals(oci.tenancyId, TENANCY);
      assertEquals(oci.region, "us-phoenix-1");
      // The variable is only lent for the construction.
      assertEquals(process.env.OCI_REGION, before);

      if (before === undefined) {
        assertStringIncludes(
          String(
            (() => {
              try {
                sdkConnection({ configFile: `${dir}/config` });
              } catch (e) {
                return (e as Error).message;
              }
            })(),
          ),
          "Region not specified",
        );
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
