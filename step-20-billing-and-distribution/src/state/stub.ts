import { tenantCompanyObjectName, tenantObjectName, type TenantContext } from "../tenant/context";
import type { CompanyUsage } from "./company-usage";
import type { UserState } from "./user-state";

/**
 * The signed-in user's UserState object. The name comes only from the verified
 * company and user in the tenant context (org:<orgId>:user:<userId>), never
 * from tool input: a name from input would let the model, or a prompt
 * injection, reach another user's draft. The company is part of the name, so
 * the same user ID in two companies gets two separate objects.
 */
export function userStateFor(namespace: DurableObjectNamespace<UserState>, ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return namespace.get(namespace.idFromName(tenantObjectName(ctx)));
}

/**
 * The company's CompanyUsage object (step 20), named org:<orgId> from the
 * verified company only. Every user in the company reaches the same object,
 * and no user in another company can.
 */
export function companyUsageFor(namespace: DurableObjectNamespace<CompanyUsage>, ctx: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return namespace.get(namespace.idFromName(tenantCompanyObjectName(ctx)));
}
