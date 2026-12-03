# GrowSigning security whitepaper

Written on 21 November 2026, from the code as it was that day.

## What this is not

- It is not an audit, a certificate or a test report. Nobody outside the project has checked it. No penetration
  test has been done.
- It is not a description of your installation. It describes the software. Where the data is, who can reach the
  server and how it is run are decided by whoever runs it (the operator).
- It is not a promise that the software keeps any law or standard. It says what the code does and what it does not
  do. Every statement names the file it rests on, so that your own people can read the code and check it.

The control areas, one by one, are in `docs/controls.md`. The steps for backups, keys and a breach are in
`docs/runbooks.md`.

## Architecture

One process does everything: the web pages, the API and a timer (`src/server/cron.ts`). It runs on Node with the
Next.js framework. The API is one catch-all route (`src/app/api/[...path]/route.ts`) into a small router
(`src/server/router.ts`) that checks, for every route, who is calling and at which level (signed in, admin, API key
scope), and hands the caller's account to the handler.

Data lives in one folder, `DATA_DIR`:

- the database, one SQLite file (`src/server/db.ts`), with one writer;
- the stored files: uploaded documents, signed PDFs, attachments, under `blobs/`, each named by the SHA-256 of its
  contents (`src/server/filestore.ts`).

There is no second server, no queue service, no cache service and no separate database server. Because SQLite has
one writer, there is exactly one copy of the process. An update means a short stop. There is no failover.

TLS is not done by the application. It speaks plain http behind a reverse proxy, which the operator runs.

The container image (`Dockerfile`) runs as a user without privileges. The Helm chart
(`deploy/helm/growsigning/templates/deployment.yaml`) gives it a read-only root file system and one writable
volume, and a network policy that denies outgoing traffic by default
(`deploy/helm/growsigning/templates/networkpolicy.yaml`).

## Data flows

```
 Sender's browser ──https──┐                                ┌──> Mail relay (SMTP_URL): every email
 Signer's browser ──https──┤                                ├──> Payment provider, if connected
 API client (key) ──https──┤                                ├──> Google or Microsoft sign-in, if set up
                           v                                ├──> Text message provider, if set up
                  Reverse proxy (TLS, operator's)            ├──> Time-stamp service, if set up (a hash only)
                           │ http                           ├──> AI model for the help chat, if set up
                           v                                ├──> Document converter, if set up
             ┌──────── one Node process ────────┐           ├──> Leaked-password list (a hash prefix only)
             │ pages, API, router, timer        │ ──────────┤
             └───────┬──────────────────┬───────┘           └──> Webhooks an account admin sets up
                     v                  v
             SQLite database      stored files (blobs/)
                     └──── DATA_DIR, one volume ────┘
```

Every outside service is off until its setting is set. The one list of them, with the hosts the settings imply, is
`src/lib/outside.ts`; `/security` prints it from the settings the server runs on. `OUTSIDE_CALLS=listed` or `none`
makes the server refuse any other connection it opens itself, before anything is sent (`src/server/outside.ts`).
This is a second line of defence, not a firewall: a program the server starts (LibreOffice) is outside it.

## Data inventory

What is stored, and where. The full list of what the database holds is in the README section "Encrypting stored
files", under "What is not protected", and on `/security/processing` (`src/lib/dataplace.ts`,
`src/lib/storedfiles.ts`).

| What | Where | Encrypted by the application |
| --- | --- | --- |
| Uploaded documents, signed PDFs, signer attachments, PDFs waiting to be emailed | `DATA_DIR/blobs` (`src/server/filestore.ts`) | Yes, when `FILE_ENCRYPTION_KEY` is set (`src/server/filecrypt.ts`) |
| Text read from uploaded PDFs, for search | database (`src/server/searchtext.ts`) | Yes, when `FILE_ENCRYPTION_KEY` is set |
| Names and email addresses of the people on a document, subjects, names of documents | database (`src/server/db.ts`) | No |
| What people typed into fields, signatures as pictures, comments, cover messages, private notes, reasons for voiding and declining, signers' phone numbers, the phone number of a login | database (`src/server/colcrypt.ts`, `SEALED_COLUMNS`) | Yes, when `FILE_ENCRYPTION_KEY` is set: AES-256-GCM per column |
| Signing links, team invitations, email confirmation links, retired links, access codes | database (`LINK_COLUMNS` and `AUTO_SEALED` in `src/server/colcrypt.ts`) | Yes, when `FILE_ENCRYPTION_KEY` is set. Each link is found by its SHA-256 fingerprint, so a copy of the database holds no link that opens anything. Without the key the links are readable |
| Audit trail of every envelope: each step, its time, the internet address and the browser | database (`src/server/envelopes.ts`) | No. Hash chained |
| Security record of every account: sign-ins, failed sign-ins, changes to logins, team and keys | database (`src/server/seclog.ts`) | No. Chained with a keyed hash |
| Copies of every email, text and WhatsApp message sent, with their links | database (`src/server/mail.ts`, `src/server/sms.ts`, `src/server/whatsapp.ts`) | Yes, when `FILE_ENCRYPTION_KEY` is set. The address and subject of each email stay readable |
| Password hashes, session fingerprints, API key fingerprints | database (`src/server/auth.ts`) | Stored as hashes, never as written |
| Two-step login secrets, the list of recovery code fingerprints, webhook and click-to-agree signing secrets | database (`src/server/twostep.ts`, `src/server/colcrypt.ts`) | Yes, when `FILE_ENCRYPTION_KEY` is set |
| Payments: what was paid and the provider's reference, never a card number | database (`src/server/routes-billing.ts`) | No |
| Help chat: not the conversation (nothing asked or answered is stored), only a count of questions under a keyed fingerprint, for up to two days | database (`src/server/chat.ts`) | Fingerprints only |
| Help requests written to a person | database (`src/server/routes-support.ts`) | No |

Encrypt the disk as well. Whoever has the disk or a backup reads everything in the database that this table does not mark as encrypted, and, without `FILE_ENCRYPTION_KEY`, all of it. What is deleted is overwritten in the database file (`PRAGMA secure_delete`, `src/server/db.ts`), so it cannot be read back from the file's free space; a disk snapshot made before the deletion still holds it until that snapshot is gone.

## Crypto inventory

All cryptography on the server is Node's own `node:crypto` (OpenSSL underneath). No hardware security module is
used, and no validated cryptographic module is claimed. One use runs in the visitor's browser instead: `/verify`
works out the SHA-256 of a file with the browser's own WebCrypto, so the file does not leave the device
(`src/app/verify/ById.tsx`); a browser without it sends the file to the server, which hashes it the same way. A test (`tests/gov-g03.test.ts`) reads every call below in `src/server`
and `scripts` and fails when one is used in a file this table does not name, so a new use has to be written here
first.

| Call in the code | What it is used for | Files |
| --- | --- | --- |
| `crypto.scrypt` | Password hashes: scrypt with N=2^15, r=8, p=3 (one of the OWASP settings equal to N=2^17, r=8, p=1), a random 16-byte salt and a 64-byte result, run on Node's thread pool. The settings are stored with each hash; a hash made with the older settings (N=2^14, r=8, p=1) is replaced at the next sign-in. | `src/server/auth.ts` |
| `crypto.createCipheriv` | AES-256-GCM: stored files, and the text read from PDFs, under a key per file; values in the encrypted database columns under a key per column. The daily off-site backup: AES-256-GCM in chunks of 1 MB under a key made by ECDH on P-256 (`crypto.createECDH`) between a new key pair for every object and the owner's public key, with the chunk index and the last-chunk mark in each tag. | `src/server/filecrypt.ts`, `src/server/searchtext.ts`, `src/server/colcrypt.ts`, `src/server/offsitecrypt.ts` |
| `crypto.createDecipheriv` | Reading those back; the GCM tag refuses one changed byte. Also opening a seal key in a PKCS#12 file (AES-CBC or 3DES, as the file says). Opening an off-site backup with the owner's key file, at a restore; a changed, moved, swapped or missing chunk is refused. | `src/server/filecrypt.ts`, `src/server/searchtext.ts`, `src/server/p12.ts`, `src/server/colcrypt.ts`, `src/server/offsitecrypt.ts` |
| `crypto.hkdfSync` | HKDF-SHA256: the key per file or per text from `FILE_ENCRYPTION_KEY`, a random salt and the file's name; the key per database column from the same key and the table and column. HKDF-SHA256 from the ECDH secret and a random salt to the key of one off-site backup object. | `src/server/filecrypt.ts`, `src/server/searchtext.ts`, `src/server/colcrypt.ts`, `src/server/offsitecrypt.ts` |
| `crypto.pbkdf2Sync` | Opening a PKCS#12 seal key file with its password. Opening an off-site backup key file that the owner protected with a passphrase (PBKDF2-SHA-256, 600,000 rounds, made in the browser with WebCrypto). | `src/server/p12.ts`, `src/server/offsitecrypt.ts` |
| `crypto.createHmac` | HMAC-SHA256 with `APP_SECRET`: signing links, one-time codes kept as keyed hashes, the security record chain, click-to-agree seals, the key id of `FILE_ENCRYPTION_KEY`, a check in a backup that `APP_SECRET` is the same. HMAC-SHA1 for two-step login codes (TOTP, as authenticator apps expect). The PKCS#12 integrity check. Checking the signature on replies and delivery reports from WhatsApp (HMAC-SHA256 with `WHATSAPP_APP_SECRET`, HMAC-SHA1 with `TWILIO_AUTH_TOKEN`, as those providers sign). Checking the signature on payment messages from Stripe Connect (HMAC-SHA256 with `STRIPE_CONNECT_WEBHOOK_SECRET`). HMAC-SHA1 for the one-time code of a cloud seal certificate that asks for one (TOTP, `SEAL_CSC_TOTP_SECRET`). AWS Signature Version 4 for the off-site backup storage (HMAC-SHA256 with its key), and the same `APP_SECRET` check value in an off-site backup's manifest. | `src/server/util.ts`, `src/server/clickwrap.ts`, `src/server/filecrypt.ts`, `src/server/twostep.ts`, `src/server/p12.ts`, `src/server/whatsapp.ts`, `src/server/collect.ts`, `scripts/backup.mjs`, `src/server/sealcsc.ts`, `src/server/offsite.ts`, `src/server/s3.ts`, `scripts/restore-offsite.mjs` |
| `crypto.createHash` | SHA-256: file names by contents, the audit trail chain, session and API key fingerprints, the fingerprints signing links and invitations are found by, the digest a seal signs, certificate fingerprints, the PKCE challenge of a sign-in, backup manifests, checking a time stamp over the audit trail's chain head. SHA-1 only for the first five characters sent to the leaked-password list and for the certificate ids that OCSP asks for (long-term validation of a seal). SHA-256 of every part and entry of an off-site backup and of each request body to the storage; the key id of the owner's backup key; MD5 only as the Content-MD5 that S3 asks for with Object Lock (a check of the transfer, not of security). | `src/server/util.ts`, `src/server/filecrypt.ts`, `src/server/colcrypt.ts`, `src/server/credits.ts`, `src/server/auditstamp.ts`, `src/server/ltv.ts`, `src/server/oidc.ts`, `src/server/p12.ts`, `src/server/pwned.ts`, `src/server/seal.ts`, `src/server/sealcms.ts`, `src/server/sealkey.ts`, `src/server/sealpdf.ts`, `src/server/tsa.ts`, `src/server/x509.ts`, `scripts/backup.mjs`, `scripts/restore.mjs`, `scripts/sbom.mjs`, `src/server/sealcsc.ts`, `src/server/offsite.ts`, `src/server/offsitecrypt.ts`, `src/server/s3.ts`, `scripts/restore-offsite.mjs` |
| `crypto.sign` | The digital seal of a completed PDF, when `SEAL_KEY_PEM` is set: RSA-PSS with SHA-256 (2048 bits or more) or ECDSA on P-256. Ed25519 over each off-site backup's manifest, with the server's own signing key; the restore checks it (`crypto.verify`) against the signing key written in the owner's key file. | `src/server/sealkey.ts`, `src/server/offsitecrypt.ts` |
| `crypto.verify` | Checking a seal or a time stamp on a PDF; checking revocation answers (OCSP) for long-term validation of a seal; checking the RS256 signature on a Google or Microsoft ID token; checking the signature a cloud signing service (SSL.com eSigner) sends back before it goes into a seal. Checking the Ed25519 signature on an off-site backup's manifest at a restore. | `src/server/sealcms.ts`, `src/server/ltv.ts`, `src/server/oidc.ts`, `src/server/sealcsc.ts`, `src/server/offsitecrypt.ts` |
| `crypto.randomBytes` | Session tokens, ids, salts and GCM nonces, the server's own secret when `APP_SECRET` is not set, two-step login secrets, time-stamp and OCSP nonces, the document ID of a PDF/A file, the one-time value of a Stripe connect. The salt of each off-site backup object, its random name, and the challenge of "Check my key". | `src/server/util.ts`, `src/server/auth.ts`, `src/server/db.ts`, `src/server/filecrypt.ts`, `src/server/searchtext.ts`, `src/server/routes-twostep.ts`, `src/server/tsa.ts`, `src/server/ltv.ts`, `src/server/pdfa.ts`, `src/server/collect.ts`, `scripts/encrypt-files.mjs`, `src/server/colcrypt.ts`, `scripts/encrypt-columns.mjs`, `scripts/setup.mjs`, `src/server/offsite.ts`, `src/server/offsitecrypt.ts` |
| `crypto.randomInt` | Six-digit codes (address confirmation, signer codes, the code that lets a person ask for emails again, the code sent by text message to check the phone number of a login), two-step recovery codes, a random look for a stamp, the code that connects a person's own screen at a service counter. | `src/server/confirmcode.ts`, `src/server/signercode.ts`, `src/server/routes-bounces.ts`, `src/server/twostep.ts`, `src/server/stamps.ts`, `src/server/counter.ts`, `src/server/routes-signuprules.ts` |
| `crypto.timingSafeEqual` | Comparing a password hash and a signed value without leaking time. Comparing the answer to the "Check my key" challenge. | `src/server/auth.ts`, `src/server/util.ts`, `src/server/offsite.ts` |

TLS is left to the reverse proxy. Mail goes to the relay with the TLS settings of `SMTP_URL` (`src/server/mail.ts`).

## Sessions and sign-in

- A session is a random token in a cookie marked HttpOnly and SameSite=Lax, and Secure when the request came over
  https. Over https its name is `__Host-ts_session`, which a browser accepts only from this very host, so another
  host under the same domain cannot plant a session; the old name `ts_session` is still read until 2027-03-01 so
  nobody was signed out by the change. The database keeps only its SHA-256 (`src/server/auth.ts`).
- A session that is used moves its end forward, but ends 90 days after sign-in at the latest; one that is not used
  ends 30 days after its last use (`SESSION_DAYS` and `SESSION_MAX_DAYS` in `src/lib/policy.ts`). A person can see
  and end their other sessions. Changing the password signs every other session out.
- Two-step login with an authenticator app, and recovery codes, is optional for each person; an owner can require
  it for the account (`src/server/twostep.ts`).
- Sign-in with Google or Microsoft is optional and off until set up (`src/server/oidc.ts`). An organisation can
  have its people sign in through its own OpenID Connect or SAML 2.0 service once it proves its email domain
  (`src/server/orgsso.ts`; SAML signatures are checked by the `@node-saml/node-saml` library, `src/server/saml.ts`),
  and its directory can add and remove members by SCIM 2.0 with a token kept only as its SHA-256
  (`src/server/scim.ts`). There is no SAML single logout.
- A new password is looked up in a list of leaked passwords, sending only the first five characters of its SHA-1
  (`src/server/pwned.ts`). `PWNED_CHECK=0` switches that off.
- API keys are kept as fingerprints and carry at most their maker's role (`src/server/auth.ts`).
- The people who run the server (`OPERATOR_EMAILS`) and the admins of an organisation above accounts reach their
  pages only signed in to the app with two-step login switched on; a password alone, or an API key, opens none of
  them (`isOperator` in `src/server/routes-trust.ts`, `orgAdmin` in `src/server/routes-orgs.ts`). When an operator
  moves an account under an organisation or out of it, and when an organisation names an owner or admin of an
  account, its current owners and admins are emailed at once; emergency access to a document emails them too. The
  move does not wait for the owner's consent.

## Rate limits

Sign-in, codes, access codes, public forms and other public routes are limited per caller address and per target
(`rateLimit` in `src/server/util.ts`, used across `src/server`). The counters live in the memory of the one process,
so a restart sets them back to zero. The caller's address is read behind `TRUSTED_PROXY_HOPS` proxies; set it
wrong and the limits count the proxy.

Sign-in counts wrong passwords, not tries: per address and connection, and per address. A browser that signed in to
the login before carries a cookie that lets it past the count per address, so wrong passwords sent from elsewhere do
not keep the owner out. An address with no login is answered in the same time as one with a login. Sign-up still
answers that an address already has a login.

## Reading what others send

- A request body is read only up to a limit, whatever it says its length is: 8 MB of JSON on a route that needs no
  sign-in, 40 MB signed in, a file upload 27 MB (`src/server/router.ts`).
- Every PDF from outside (a sender's upload, a signer's attachment, a paper scan, an import, a converter's output, a
  file dropped on `/verify`) is opened first in a worker thread with a memory limit (512 MB) and a time limit (30
  seconds), by pdf-lib as the server later opens it, so an indirect `/Filter`, a name with `#` escapes or a long
  dictionary is read the way the server reads it. pdf-lib's own decoders are capped while it does, every stream it
  parsed is then unpacked again under the cap, and pdf.js reads the words. It is refused when a part of it unpacks to
  more than 8 MB, its parts together to more than 64 MB, it holds more than 75,000 objects or 500,000 values
  (a page list of millions of references parses slowly without unpacking anything), pdf-lib takes more than 1.5
  seconds to parse it and walk its pages, pdf.js takes more than 1.5 seconds to open it or to read one page, or the
  worker runs out of memory or time or fails (`src/server/pdfprobe.ts`). Pictures inside a PDF are not counted, since
  nothing here unpacks them. One account, or one connection on routes without sign-in, has at most 2 readings
  running or waiting, one at a time; more is answered 429. This limits what one crafted file can do; it does not
  rule out a slowdown: a file under the limits is still read on the main thread, for up to about
  the same 1.5 seconds, and many senders together can
  fill the queue of 20, which answers 503.
- A signer can upload a file only when the document has an attachment field for them, and an envelope takes at most
  250 MB of such files.
- Every page is sent with Strict-Transport-Security (two years, with subdomains, not preloaded), a Permissions-Policy,
  Cross-Origin-Opener-Policy `same-origin` and a Content-Security-Policy with `object-src 'none'`, `base-uri 'self'`,
  the frame rules, `script-src 'self' 'unsafe-inline' 'unsafe-eval'`, `connect-src 'self' blob: data:` and
  `worker-src 'self' blob:` (`next.config.mjs`, `src/proxy.ts`). So a script from another host does not run and a
  page's scripts cannot send requests to another host by fetch, XHR, WebSocket or beacon. There is no `default-src`,
  `img-src`, `style-src`, `font-src`, `frame-src` or `form-action`, so pictures, styles, fonts and frames can still
  be loaded from other hosts and a form can still be sent to one. Inline scripts and eval are still allowed, so the policy does not stop a
  script injected into a page itself: that needs a nonce, which is not done yet. Answers under `/api/` (except
  `/api/public/`) carry Cross-Origin-Resource-Policy `same-origin`, and private pages (signing links, forms, the app,
  the API) carry `X-Robots-Tag: noindex, nofollow, noarchive` besides `robots.txt`.

## Logging and alerts

- The audit trail of every envelope is hash chained, so a line changed or removed in the middle shows when the chain
  is checked (`src/server/envelopes.ts`). The chain has no key: whoever can write the database can remove the last
  lines or recompute the whole chain, and the check then passes. What shows such a rewrite is the chain head on the
  certificate each person was emailed and, with `TSA_URL` set, the time stamp over the head at completion, which
  `/verify` now shows beside the chain, and says when it is missing.
- The security record of every account cannot be changed through the application: triggers in the database refuse
  an update and an early delete, and each line is chained with a keyed hash (`src/server/seclog.ts`,
  `src/server/db.ts`). Admins read it under Settings, Security, and can pull it through the API or a webhook
  (`src/server/routes-seclog.ts`). Five alerts email the admins: many failed sign-ins, a new API key, the account
  handed to a new owner, everything exported, many documents deleted (`src/lib/seclog.ts`).
- A stored file that fails its check is refused and the operator is alerted in the operator queue and by email when
  `SUPPORT_EMAIL` or `OPERATOR_EMAILS` is set (`src/server/filestore.ts`).
- The server log goes to standard output only. The software keeps no log of its own beyond the records above, and
  does not ship the log anywhere.
- `GET /api/health` answers 503 and says why when the database does not open, the disk is full, storing files is
  stopped or the timer has not run (`src/server/selfhost.ts`). With off-site backups set up, it also says whether one
  succeeded in the last 26 hours, and answers 503 for that only when asked with `?backup=1`.

## Backups

`scripts/backup.mjs` makes a consistent copy while the server runs, with a manifest of SHA-256 sums.
`scripts/restore.mjs` refuses a backup that is not whole and checks every chain and every stored file after
copying. Neither holds a key. Running them on a schedule, keeping copies elsewhere and encrypting them is the
operator's job. See `docs/runbooks.md`.

Daily off-site backups, when the `BACKUP_S3_` settings are set (`src/server/offsite.ts`, added on 30 November 2026):

- once a day the server makes one consistent copy of the database (SQLite's online backup) and every stored file,
  and sends it to S3-compatible storage outside the host (growsigning.com: Backblaze B2, Amsterdam);
- it is encrypted on the server before it leaves, to the owner's key: ECDH on P-256 with a new key pair for every
  object, HKDF-SHA-256 to an AES-256-GCM key, in chunks of 1 MB whose index and last-chunk mark are bound into each
  tag, so a chunk cannot be changed, moved, swapped or dropped and a copy cut short is refused
  (`src/server/offsitecrypt.ts`). The owner's private key is made in their browser with WebCrypto
  (`src/lib/backupkey.ts`) and never reaches the server or the storage company; the server holds only the public half;
- the copy holds `APP_SECRET` and `FILE_ENCRYPTION_KEY`, behind that key, so a restore needs only the key file and
  the bucket (`docs/runbooks.md` says why this is safe);
- every object is sent with Object Lock in its strictest mode for `BACKUP_RETAIN_DAYS` (30). If the bucket refuses the
  lock, or the key may not set it, the copy goes up without it and `/security` and the operator page say it is not
  write-once, and why. The server's storage key is meant to write, list and set locks only; the code has no way to
  delete (`src/server/s3.ts`). The bucket's lifecycle rule hides each copy a day after its lock ends and removes it a
  day later, so copies are not kept for longer than about `BACKUP_RETAIN_DAYS` + 2 days;
- each manifest is signed (Ed25519) by the server's own signing key, whose public half is in the owner's key file.
  The restore reads every version of every name, refuses a name written twice, a manifest that is not signed by that
  key, a copy put back under another name or put in the bucket long after the moment it says it was made, and prints
  each copy's lock;
- changing the backup key needs a current two-step code. A key replaced without the old key file waits 48 hours
  before backups use it, and every operator is emailed and can stop it. `BACKUP_PUBLIC_KEY` pins the key;
- a failed run is tried again after an hour; the operators are emailed after two failures in a row or 26 hours
  without a good copy, and `/api/health?backup=1` answers 503 then;
- `scripts/restore-offsite.mjs` restores one with the key file and checks every chain and stored file, as
  `scripts/restore.mjs` does.

The pages describe it from the same settings the backup code reads (`src/lib/offsite.ts`): the storage company
(`BACKUP_PROVIDER_NAME`, `BACKUP_PROVIDER_COUNTRY`), where it keeps the copies (`BACKUP_REGION_NAME`) and the days
(`BACKUP_RETAIN_DAYS`) are listed among the sub-processors on `/security`, `/security/processing`, `/privacy` and in
Annex III of `/dpa`, each in the same words: one copy a day, kept for 30 days, encrypted on this server before it
leaves, to a key that only the owner of this server holds, so the storage company cannot read it.

What it does not cover: a backup is at most a day old, so up to a day of work can be lost; the owner's key file is a
single point of failure (lost, no backup can be read; stolen together with read access to the bucket, everything in
the backups can be read; the owner can protect it with a passphrase); the server's own key can still write new
objects, so someone in control of the server can stop new backups, fill the bucket, or add copies of their own that
pass every check of the restore (they hold the signing key too), but cannot change or delete the locked ones: after
a break-in, restore a copy made before it (`--before`). Object Lock holds only while the storage account is kept and
paid for.

## Encryption at rest, and its limits

With `FILE_ENCRYPTION_KEY` set, stored files and the text read from PDFs are encrypted by the application
(`src/server/filecrypt.ts`, `src/server/searchtext.ts`). Without it, nothing is. Either way:

- the database is encrypted only in part, column by column (the table above): names, email addresses, subjects, audit trails and the security record stay readable, because search and the chained records need them;
- a production server whose database was written with the key refuses to write those columns readable when the key goes missing (`refuseWithoutKey` in `src/server/colcrypt.ts`), as the file store refuses to store files;
- the key is in the server's settings, so this protects a stolen disk or a leaked backup taken without those
  settings, not a break-in to the running server;
- a stored file is still named by the SHA-256 of its readable contents, so someone with the disk sees which files
  are the same and roughly how large each is.

## Separation between customers

Every row belongs to an account. The router hands each handler the caller's account (`src/server/router.ts`), and
each handler filters its own queries by it: the router does not do that filtering itself, so every new route has to.
All
accounts share one database and one process. A body that must not share a database with anyone runs its own copy.

## What is not done

- No audit, no certificate of any kind, no penetration test, no outside code review.
- No encryption of the whole database by the application (only the columns listed above), no hardware security module, no keys held by the customer.
- No malware scan of uploads.
- No SAML single logout, no SAML sign-ins started from the identity provider's portal, no directory groups (SCIM Users only). No real identity provider or directory has been tried end to end yet, only stand-ins in the tests.
- No high availability, no second site.
- No log shipping, no intrusion detection, no alerting to an on-call person.
- No promise from the authors of how fast a weakness is fixed.
