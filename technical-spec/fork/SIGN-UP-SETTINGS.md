# Sign-up settings

This page is for the operator of an instance in `authenticated` mode. It tells you how to control
who can create an account and what a new person can do. All settings are environment variables.
The server reads them at start, so restart it after a change. All values below are placeholders.

| Setting | Example | Default | Effect |
| --- | --- | --- | --- |
| `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | `true` | `false` | Nobody can create an account. |
| `PAPERCLIP_AUTH_SIGN_UP_EMAIL_DOMAINS` | `example.com,example.org` | no limit | A new account needs an address in one of these domains. |
| `PAPERCLIP_AUTH_SIGN_UP_CODE_FILE` | `/run/secrets/sign_up_code` | no code | A new account needs the shared code in this file. |
| `PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION` | `true` | off | A signed-in person can create a company and becomes its owner. |

The rules apply together. They apply to **new** accounts only. Sign-in of an existing account never
needs a code or an allowed domain.

## Email domains

The match is exact after the last `@`. With `example.com` in the list, `evil-example.com` and
`sub.example.com` are refused. The server does not start when an entry is not a domain.

This rule checks the text of the address. It does not prove that the person owns the mailbox.

## Shared sign-up code

- Put the code in a file. The user that runs the server must be able to read the file. Do not put
  the code in an environment variable, in the repository or in a log.
- Use at least 12 random characters, for example the output of `openssl rand -base64 18`.
- The server does not start when the file is missing, not readable, empty or too short, or when the
  code starts or ends with a space. It never opens sign-up because of a wrong file.
- An empty setting means "no code". After a deployment, make sure that `GET /api/health` contains
  `"signUpCodeRequired": true`. The server shows only this fact, never the code.
- The sign-up page and the invite page then show the field "Sign-up code". A person with an invite
  link needs the code too, if that person has no account.
- To change the code, replace the file and restart the server. Existing accounts do not change.

**Wrong codes.** After 30 wrong codes in 15 minutes, sign-up pauses for everybody until the
15 minutes end, also with the right code. Sign-in continues. The server counts for the whole
instance and not per address, because all people can have the same address behind a web proxy and an
address in a header can be false. This count also works when `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED` is
`false`. The server keeps the count in memory, so a restart sets it to zero. The disadvantage: a
person without the code can pause sign-up. The log then has the line `Sign-up is paused: too many
wrong sign-up codes`.

## Company creation by members

Without this setting, a new person sees "No company access" and needs an invite. With the setting,
the page shows "Create a company", which opens the normal setup. The person becomes the owner of that
company. This gives no rights on the instance or on other companies. API keys and agents cannot
create a company this way.

## Accounts that scripts create

A script that uses `POST /api/auth/sign-up/email` must send the code in the field `signUpCode`, and
its address must be in an allowed domain. This includes the script that makes the staging tester
account after the database was reset (`deploy/scripts/seed-staging-tester.sh`).
