// Fail closed: keep censoring usernames until the settings query explicitly says false.
export function resolveCensorUsernameInLogs(settings: unknown): boolean {
  return (settings as { censorUsernameInLogs?: unknown } | null | undefined)?.censorUsernameInLogs !== false;
}
