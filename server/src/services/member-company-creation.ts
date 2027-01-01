import { isCloudManagedInstance, type CloudInstanceEnv } from "./cloud-instance.js";

/**
 * Off by default: only `true` lets a signed-in person who is not an instance admin create a
 * company. Always off on a Cloud-managed instance, where the server refuses every new company.
 */
export function isMemberCompanyCreationEnabled(env: CloudInstanceEnv = process.env): boolean {
  return env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION === "true" && !isCloudManagedInstance(env);
}
