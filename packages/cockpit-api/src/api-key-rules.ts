// Providers that can be added, the pool-name rule, the cap's bounds, and each provider's terms revision. A key the engine
// layer keeps (custody) is not offered: a node could store it, and no lane could start with it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_NAME } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import type { ApiKeyRules } from "./generated.ts";

export function apiKeyRules(): ApiKeyRules {
  const dir = join(import.meta.dirname, "../../protocol/catalog");
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(join(dir, "vendors.json"), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(join(dir, "key-pools.json"), "utf8")));
  if (!vendors || !pools) throw new Error("the provider catalog could not be read");
  const byVendor = new Map(pools.map(pool => [pool.vendor, pool]));
  const providers = vendors
    .filter(vendor => vendor.custody === "morndo" && vendor.kinds.includes("api-key") && vendor.terms.revision !== "unknown")
    .map(vendor => {
      const pool = byVendor.get(vendor.id);
      return {
        id: vendor.id,
        label: vendor.label,
        pool: pool !== undefined,
        terms: pool?.termsLine ?? vendor.terms.summary,
        termsRevision: pool?.termsRevision ?? vendor.terms.revision,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { providers, poolName: CONNECTION_NAME.source, cap: { greaterThan: 0, finite: true } };
}
