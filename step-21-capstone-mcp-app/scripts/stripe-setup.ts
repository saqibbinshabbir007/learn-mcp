// npm run stripe:setup: creates Stockroom's two paid plans in Stripe test mode,
// once, and prints the price IDs to put in wrangler.jsonc (STRIPE_PRICE_TEAM and
// STRIPE_PRICE_BUSINESS, for each environment).
//
// Reads STRIPE_SECRET_KEY from .dev.vars. Refuses a live key. Safe to run twice:
// prices are found by their lookup_key before anything is created.
import { readFileSync } from "node:fs";

const devVars = readFileSync(".dev.vars", "utf8");
const key = /^STRIPE_SECRET_KEY=(.*)$/m.exec(devVars)?.[1]?.trim() ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("stripe:setup: STRIPE_SECRET_KEY in .dev.vars must be a test-mode key (sk_test_...). Nothing was created.");
  process.exit(1);
}

// Prices match the plans table in db/migrations/0017_billing.sql.
const PLANS = [
  { code: "team", name: "Stockroom Team", cents: 1900, units: 10000 },
  { code: "business", name: "Stockroom Business", cents: 7900, units: 100000 },
] as const;

async function stripe(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<Record<string, any>> { // any: Stripe's JSON
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const json = (await response.json()) as Record<string, any>; // any: Stripe's JSON
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${response.status} ${json.error?.message ?? ""}`);
  return json;
}

for (const plan of PLANS) {
  const lookupKey = `stockroom_${plan.code}_monthly`;
  const found = await stripe("GET", `prices?lookup_keys[]=${lookupKey}&active=true`);
  let priceId: string = found.data?.[0]?.id;
  if (!priceId) {
    const product = await stripe("POST", "products", {
      name: plan.name,
      description: `${plan.units.toLocaleString("en-US")} usage units a month for one company`,
    });
    const price = await stripe("POST", "prices", {
      product: product.id,
      currency: "usd",
      unit_amount: String(plan.cents),
      "recurring[interval]": "month",
      lookup_key: lookupKey,
    });
    priceId = price.id;
  }
  console.log(`STRIPE_PRICE_${plan.code.toUpperCase()}=${priceId}`);
}
