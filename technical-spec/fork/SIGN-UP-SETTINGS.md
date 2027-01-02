# Sign-up settings

This page is for the operator of an instance in `authenticated` mode. It tells you how to control
who can create an account and what a new person can do. All settings are environment variables.
The server reads them at start, so restart it after a change. All values below are placeholders.

| Setting | Example | Default | Effect |
| --- | --- | --- | --- |
| `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | `true` | `false` | Nobody can create an account. |
| `PAPERCLIP_AUTH_SIGN_UP_EMAIL_DOMAINS` | `example.com,example.org` | no limit | A new account needs an address in one of these domains. |
| `PAPERCLIP_AUTH_SIGN_UP_CODE_FILE` | `/run/secrets/sign_up_code` | no code | A new account needs the shared code in this file. |
| `PAPERCLIP_AUTH_EMAIL_PROOF_SINCE` | `2027-01-02T08:00:00Z` | off | An account made at or after this time works only after proof of its email address. |
| `PAPERCLIP_SMTP_HOST` | `smtp.example.com` | none | Mail server. Necessary for the email proof. |
| `PAPERCLIP_SMTP_PORT` | `587` | `587` | `465` uses TLS from the start. All other ports use STARTTLS. |
| `PAPERCLIP_SMTP_USER` | `no-reply@example.com` | none | Login name at the mail server. Necessary for the email proof. |
| `PAPERCLIP_SMTP_PASSWORD_FILE` | `/run/secrets/smtp_password` | none | File with the password. Necessary for the email proof. |
| `PAPERCLIP_SMTP_FROM` | `Paperclip <no-reply@example.com>` | none | Sender address. Necessary for the email proof. |
| `PAPERCLIP_ALLOW_MEMBER_COMPANY_CREATION` | `true` | off | A signed-in person can create a company and becomes its owner. |

The rules apply together. They apply to **new** accounts only. Sign-in of an existing account never
needs a code or an allowed domain.

## Email domains

The match is exact after the last `@`. With `example.com` in the list, `evil-example.com` and
`sub.example.com` are refused. The server does not start when an entry is not a domain.

This rule checks the text of the address. It does not prove that the person owns the mailbox. The
email proof below does that.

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

## Email proof

`PAPERCLIP_AUTH_EMAIL_PROOF_SINCE` is the switch and the start date in one setting. Set it one time
to the moment when you switch the proof on, in UTC.

- An account made **before** this time works without proof, also when its `email_verified` value is
  false. No database change is necessary.
- An account made **at or after** this time gets no session before the person enters the code from
  the email. The database keeps the time when the server made the account. No request can change it.
- At start, the server ends every sign-in and every board API key of the accounts that wait for
  their proof. It does this again when the password of such an account is replaced and when the person
  proves the address. Only the browser that entered the code stays signed in.
- A company or an agent key that was made with such an account stays. When you set a date in the past,
  look at the accounts made between this date and the restart.
- The proof needs the shared sign-up code (`PAPERCLIP_AUTH_SIGN_UP_CODE_FILE`). Without it, a stranger
  could use up the mails or take the place of a person who waits for a code.
- Run **one server process** for one database, and stop the old one before the new one starts. The
  lock that keeps two sign-ups for one address apart is in the memory of the process.
- **Do not move the date forward later.** All accounts made before the new date would then work
  without proof. The server refuses a date in the future for the same reason.
- The server does not start when the date is not valid, when the sign-up code or a mail setting is
  missing, or when the password file is missing or empty.

What a new person sees: after "Create Account", the page asks for the 6-digit code from the email.
The code is valid for 10 minutes and for 5 attempts. "Send a new code" makes the old code invalid. A
person who closes the page signs in with the same password and gets a new code.

Limits: 5 mails for each address in one hour, and 100 mails for the whole server in one hour. The
limits are in memory and do not depend on `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED`. At the limit the server
makes no new account, and the log has the line `New accounts are paused: too many account mails in one
hour`. People with a proved or older account can still sign in.

Mail is always encrypted on the way to the mail server. The server does not use a mail server that
offers no TLS. When a mail cannot be sent, the page does not show it, because this could tell a
stranger which addresses have an account. Look for the log line `An account mail could not be sent`.

**What a stranger can find out.** The answer of the sign-up page is the same for a new and for a
known address. The owner of a known address gets a mail that says so. One way stays open: a person
who has the sign-up code can sign up with an address and then sign in with the same password. The
sign-in answer is different when the address had an account before. This comes from the sign-in of
Better Auth.

### A person whose domain has no mail server

Such a person cannot get a code. There is no exception for a domain, because anybody could then use
an address of that domain. An administrator must make the account:

1. Make sure, for example by telephone, that the person is the right one.
2. Create the account yourself on the sign-up page, with the address of the person and a long random
   password. The app has no page to change a password. Stop when the page asks for the code.
3. Mark this one address as proved in the database:
   `update "user" set email_verified = true where email = 'person@example.com' and email_verified = false;`
4. Sign in with the password. If this does not work, somebody else signed up with the
   address at the same time. Set `email_verified` back to `false` and start again.
5. Give the address and the password to the person in a safe way.

## Company creation by members

Without this setting, a new person sees "No company access" and needs an invite. With the setting,
the page shows "Create a company", which opens the normal setup. The person becomes the owner of that
company. This gives no rights on the instance or on other companies. API keys and agents cannot
create a company this way.

## Accounts that scripts create

A script that uses `POST /api/auth/sign-up/email` must send the code in the field `signUpCode`, and
its address must be in an allowed domain. With the email proof, it must also set `email_verified` in
the database before the first sign-in, as in step 3 above. This includes the script that makes the
staging tester account after the database was reset (`deploy/scripts/seed-staging-tester.sh`).
