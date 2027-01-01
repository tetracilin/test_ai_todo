/** Off by default: only `true` lets a signed-in person who is not an instance admin create a company. */
export function isMemberCompanyCreationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION === "true";
}
