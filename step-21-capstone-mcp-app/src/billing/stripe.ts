// The Stripe API, test mode only (step 20). The only file that calls Stripe.
//
// The Worker makes one kind of call: create a Checkout session for a plan.
// Card details are typed on Stripe's own page, never in the chat, a widget or
// this Worker. Stripe tells us the result later, through the signed webhook.
import type { PlanCode } from "./plans";

export type CheckoutSession = { id: string; url: string };

export interface StripeApi {
  createCheckoutSession(input: { plan: PlanCode; price: string; successUrl: string; cancelUrl: string }): Promise<CheckoutSession>;
}

export class StripeNotConfigured extends Error {
  override name = "StripeNotConfigured";
}

/**
 * The real client. Refuses any key that is not a test-mode key, so a live key
 * put here by mistake can never take a real payment from this bootcamp server.
 */
export function stripeApi(secretKey: string | undefined): StripeApi {
  return {
    async createCheckoutSession({ price, successUrl, cancelUrl }) {
      if (!secretKey || !/^(sk|rk)_test_/.test(secretKey)) throw new StripeNotConfigured("STRIPE_SECRET_KEY is missing or not a test-mode key");
      if (!/^price_[A-Za-z0-9]+$/.test(price)) throw new StripeNotConfigured("The plan's Stripe price ID is not set");
      // No company or user ID goes to Stripe: the session is matched to the company by its ID, in our own table.
      const body = new URLSearchParams({
        mode: "subscription",
        "line_items[0][price]": price,
        "line_items[0][quantity]": "1",
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": "2025-09-30.clover" },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Stripe answered ${response.status}`);
      const session = (await response.json()) as { id?: unknown; url?: unknown };
      if (typeof session.id !== "string" || !session.id.startsWith("cs_test_") || typeof session.url !== "string") {
        throw new Error("Stripe returned an unexpected Checkout session");
      }
      return { id: session.id, url: session.url };
    },
  };
}

/** For tests and CI (STRIPE=test): no network, a new test-shaped session each time. */
export const testStripeApi: StripeApi = {
  async createCheckoutSession() {
    const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
  },
};
