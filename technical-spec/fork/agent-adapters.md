---
title: Agent Adapters
summary: Which adapters can create agents, what each needs on the host, and how to connect a Hermes Gateway securely
---

## Which adapters an operator can pick

`GET /api/adapters` returns every registered adapter. Each entry has a `selectable` flag. The onboarding
wizard, the New Agent dialog and the New Agent page show only adapters where `selectable` is true.
The server rejects any other adapter with `422 Adapter "<type>" is not available on this instance`.

`selectable` comes from `PAPERCLIP_SELECTABLE_ADAPTER_TYPES`. The default is `hermes_gateway,claude_local,hermes_local`.
The deploy files (`deploy/compose.yaml`, `t3-nightly.yml`, `t3-release.yml`) use the same default.

| Adapter | Needs on the host | Sign-in |
|---|---|---|
| `claude_local` | `claude` CLI (`@anthropic-ai/claude-code`) on `PATH` | One-time interactive browser login per agent or stored session |
| `codex_local` | `codex` CLI (`@openai/codex`) on `PATH` | One-time device-code login |
| `hermes_local` | `hermes` CLI (`pip install hermes-agent`, Python 3.11 or newer) on `PATH` | A model provider key, in the Hermes home `.env` or in the agent's env |
| `hermes_gateway` | A reachable Hermes API server | `apiBaseUrl` and a secret-backed `apiKey` |

The production Docker image already installs the Claude Code, Codex, OpenCode and Kimi CLIs (see the
`Dockerfile`). Installing a CLI does not sign it in. Each agent still needs the login step once.

`hermes_gateway` is hidden from the card pickers. It needs an `apiBaseUrl` and an `apiKey` that the pickers
do not collect. Create it from the agent configuration form or the API.

## Run Hermes on the Paperclip host (`hermes_local`)

`hermes_local` starts the `hermes` CLI as a child process on the machine that runs Paperclip, the same
way `claude_local` starts `claude`. Use it when Paperclip and Hermes share a trusted host.

Hermes keeps its config, provider keys, skills and sessions in one directory (`HERMES_HOME`).
Paperclip finds it in this order:

1. `adapterConfig.env.HERMES_HOME`
2. `adapterConfig.env.HOME`, then `.hermes` inside it
3. the `HERMES_HOME` variable of the Paperclip server
4. `~/.hermes` of the user that runs Paperclip

Model detection, the environment check and the skills list all read the same directory that the
CLI uses. Give each environment its own directory. Do not point it at the home of another Hermes
process, for example a running gateway. Two programs would then write the same `state.db`, and the
gateway home holds its messaging tokens.

Check it: create the agent, press **Test now**, and read the `hermes --version`, Python and API-key checks.

## Connect to a Hermes Gateway securely

The Hermes API server runs agent work with the terminal tool. Its `API_SERVER_KEY` is therefore equal to
remote code execution as the gateway user. Treat it like an SSH key.

1. **Keep the API on loopback.** Hermes binds `127.0.0.1:8642` by default and refuses to start without a
   key of 16 or more characters. Do not bind it to `0.0.0.0`. Do not add TCP forwarders.
2. **Publish it on the tailnet with HTTPS.** Paperclip rejects plain `http://` to any non-loopback host.
   First list the tailnet ports and the local listeners, then choose a free port for the HTTPS proxy:

   ```sh
   tailscale serve status
   ss -ltn
   ```

   The examples below use `8448`; pick another free port if it is already taken, and use the same number
   in every command. Run on the gateway host:

   ```sh
   tailscale serve --bg --https=8448 http://127.0.0.1:8642
   ```

   Use `https://<gateway-host>.<tailnet>.ts.net:8448` as `apiBaseUrl`. Never use `tailscale funnel`.
   Limit access with a tailnet ACL that allows only the Paperclip hosts. If the port is taken, another
   server answers instead: requests return **404** (a web server that has no such route) or **502**
   (a `tailscale serve` entry that points at nothing listening). Check `tailscale serve status` and
   choose a different port.
3. **Use one key per environment.** Generate each with `openssl rand -hex 32`. Store it as a Paperclip
   secret and reference it from `apiKey`. Do not put it in compose files or the repository. Rotate it on a schedule.
4. **Reduce the blast radius.** Set `terminal.backend: docker` in the Hermes config. Run the gateway as a
   non-root user. Use one Hermes profile per environment, because Hermes treats all callers as equally trusted.
5. **Keep the dashboard on loopback.** Start `hermes dashboard` without `--host 0.0.0.0` and reach it with
   `tailscale serve` or an SSH tunnel. A non-loopback bind needs an auth provider, and it widens the attack surface.
6. **Containers on the same host.** A container cannot reach a loopback-only listener through
   `host.docker.internal`. Point `HERMES_API_BASE_URL` at the tailnet HTTPS URL. Do not use the
   `hermes_gateway` insecure-HTTP escape hatch with real credentials.
7. **Know the run key.** With `paperclipApiUrl` set, each run sends a temporary Paperclip key to Hermes. The key
   has the rights of that agent and stops when the run ends. A person with access to the same Hermes terminal
   can read and use it during the run.

### Verify

```sh
# On the gateway host: the API answers on loopback only.
ss -ltn | grep 8642            # expect 127.0.0.1:8642
curl -s http://127.0.0.1:8642/health

# From a Paperclip host: the HTTPS URL answers with a valid certificate.
curl -s https://<gateway-host>.<tailnet>.ts.net:8448/health

# From outside the tailnet: nothing answers.
curl -m 8 http://<public-ip>:8642/health   # expect a timeout
```

`/health` needs no key, so a 200 there only shows that the URL reaches Hermes; it does not prove that
`apiKey` works. Paperclip's **Test now** only calls `/health`, so a pass there does not prove the key
either. Check the key against a protected endpoint and expect 200 (a wrong key returns 401):

```sh
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer <apiKey>" \
  https://<gateway-host>.<tailnet>.ts.net:8448/v1/models
```

The `hermes_gateway` environment check must pass as well, but a 200 on the protected endpoint is what
shows that the key works.

## What each adapter records

Paperclip persists run data for every adapter in the same places (`server/src/services/heartbeat.ts`):
the prompt travels in the run's `adapter.invoke` event (from `ctx.onMeta`), token counts and cost land in
the run's `usageJson`, and the final response and other metadata land in the run's `resultJson`. Tool
calls are read back from the run log by the adapter's stdout parser (`ui/parse-stdout.ts`) or stored in
`resultJson` by the adapter itself. The table describes the default CLI or gateway lane; the optional ACP
lane (`adapterConfig.engine="acp"`) is not verified.

Column meaning:

- **Prompt** — the prompt text sent to the agent is in the run's `adapter.invoke` event.
- **Tool calls** — the run transcript shows `tool_call` entries, or `resultJson` stores them.
- **Final output** — the run's `summary` or `resultJson` holds the final response text.
- **Tokens** — the run's `usageJson` holds input/output token counts from the adapter.
- **Cost** — the run's `usageJson` holds `costUsd` from the adapter.

Values: **yes** means recorded on a normal run; **partly** means recorded only under some conditions
(see the notes); **no** means not recorded; **not verified** means the code does not settle the value.

| Adapter | Prompt | Tool calls | Final output | Tokens | Cost | Proof |
|---|---|---|---|---|---|---|
| `acpx_local` | no | no | no | no | no | `server/src/adapters/registry.ts` |
| `claude_local` | yes | yes | yes | yes | yes | `packages/adapters/claude-local/src/server/execute.ts`, `packages/adapters/claude-local/src/server/parse.ts`, `packages/adapters/claude-local/src/ui/parse-stdout.ts` |
| `codex_local` | yes | yes | yes | yes | no | `packages/adapters/codex-local/src/server/execute.ts`, `packages/adapters/codex-local/src/server/parse.ts`, `packages/adapters/codex-local/src/ui/parse-stdout.ts` |
| `cursor` | yes | yes | yes | yes | yes | `packages/adapters/cursor-local/src/server/execute.ts`, `packages/adapters/cursor-local/src/server/parse.ts`, `packages/adapters/cursor-local/src/ui/parse-stdout.ts` |
| `cursor_cloud` | yes | yes | yes | no | no | `packages/adapters/cursor-cloud/src/server/execute.ts`, `packages/adapters/cursor-cloud/src/ui/parse-stdout.ts` |
| `factory_import` | not verified | yes | yes | yes | yes | `server/src/services/imported-runs.ts`, `server/src/adapters/factory-import/index.ts`, `ui/src/adapters/factory-import/parse-stdout.ts` |
| `grok_local` | yes | no | yes | yes | partly | `packages/adapters/grok-local/src/server/execute.ts`, `packages/adapters/grok-local/src/server/parse.ts`, `packages/adapters/grok-local/src/ui/parse-stdout.ts` |
| `hermes_gateway` | yes | no | yes | yes | yes | `packages/adapters/hermes/src/gateway/server/execute.ts`, `packages/adapters/hermes/src/gateway/ui/parse-stdout.ts` |
| `hermes_local` | no | yes | yes | partly | partly | `packages/adapters/hermes/src/server/execute.ts`, `packages/adapters/hermes/src/ui/parse-stdout.ts` |
| `kimi_local` | yes | yes | yes | no | no | `packages/adapters/kimi-local/src/server/execute.ts`, `packages/adapters/kimi-local/src/server/parse.ts`, `packages/adapters/kimi-local/src/ui/parse-stdout.ts` |
| `openclaw_gateway` | yes | no | yes | yes | partly | `packages/adapters/openclaw-gateway/src/server/execute.ts`, `packages/adapters/openclaw-gateway/src/ui/parse-stdout.ts` |
| `opencode_local` | yes | yes | yes | yes | yes | `packages/adapters/opencode-local/src/server/execute.ts`, `packages/adapters/opencode-local/src/server/parse.ts`, `packages/adapters/opencode-local/src/ui/parse-stdout.ts` |
| `pi_local` | yes | yes | yes | yes | yes | `packages/adapters/pi-local/src/server/execute.ts`, `packages/adapters/pi-local/src/server/parse.ts`, `packages/adapters/pi-local/src/ui/parse-stdout.ts` |
| `process` | no | no | yes | no | no | `server/src/adapters/process/execute.ts` |
| `http` | no | no | no | no | no | `server/src/adapters/http/execute.ts` |

Notes:

- `acpx_local` is a retired tombstone. `execute` logs that message and fails with error code
  `acpx_local_retired`; it never runs a model, so there is no prompt, tool calls, final output, tokens or
  cost to record.
- `hermes_local` never calls `onMeta`, so the prompt it builds is not stored. It parses tokens and cost
  with regular expressions (`TOKEN_USAGE_REGEX`, `COST_REGEX`) over CLI output, so both are **partly**.
  Its tool calls come from the shared Hermes stdout parser.
- `codex_local` and `cursor_cloud` return `costUsd: null`, so cost is absent even when tokens are recorded.
- `grok_local` records cost only when the billing type is `api`; other billing types return `null`.
- `openclaw_gateway` keeps `costUsd` only when it is greater than zero.
- `grok_local`, `hermes_gateway` and `openclaw_gateway` write their raw event lines to the run log, but
  their stdout parsers have no `tool_call` branch, so tool calls do not become transcript entries. Whether
  those runtimes emit readable tool events is not verified.
- `kimi_local` stores `toolCalls` and `toolResults` in `resultJson` (from `parseKimiJsonl`) and does not
  return `usage` or `costUsd`.
- `factory_import` never runs a model. It holds runs posted to `POST /api/agents/:id/imported-runs`: the
  transcript entries become the run log, and `usageJson` holds the tokens and cost the importer reports.
  Whether a prompt entry is present depends on the importer, so the prompt is not verified.
- `process` stores stdout and stderr in `resultJson` and has no prompt, token or cost fields.
- `http` stores only the summary `HTTP <method> <url>`; the response body is dropped.
- The ACP lane (`adapterConfig.engine="acp"`) of `claude_local`, `codex_local` and `kimi_local` is not
  verified by this table.

### How to update this table

When you add a builtin adapter (a new entry in `server/src/adapters/builtin-adapter-types.ts`, registered
in `server/src/adapters/registry.ts`):

1. Read the adapter's `server/execute.ts` for the five fields: `onMeta({ … prompt … })` (prompt), the
   returned `usage` (tokens), the returned `costUsd` (cost), `summary` / `resultJson` (final output), and
   any tool-call handling.
2. For tool calls, check the adapter's `ui/parse-stdout.ts` for `tool_call` entries and its
   `server/parse.ts` for tool arrays stored in `resultJson`. A parser with no tool branch means `no`.
3. Add one row with `yes`, `no`, `partly` or `not verified` and name the files that prove each value in
   the Proof column. If the code does not settle a value, write `not verified`; do not guess.
4. Run `pnpm vitest run server/src/__tests__/agent-adapters-records-doc.test.ts --maxWorkers=2`. It fails
   when a builtin type has no row, a cell is not one of the allowed values, or a proof file does not exist.
