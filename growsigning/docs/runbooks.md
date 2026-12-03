# GrowSigning runbooks: what to do, step by step

For the people who run a server. Written on 21 November 2026 from the code as it was that day.

## What this is not

- Not a promise that these steps are enough for your situation. They say what the software needs; what the law or
  your own rules need on top is for you to find out.
- Not tested on your installation. The backup and restore steps are tested by `tests/selfhost.test.ts` on every
  run of the tests. The key rotation steps rest on `scripts/encrypt-files.mjs` and its tests in
  `tests/encrypt.test.ts`. The steps for a leaked key and for a breach are advice, and nobody has rehearsed them.
- An installation is not certified by following these steps, and no scheme is claimed to be met.

Words used below: the **data folder** is `DATA_DIR` (in the container, the volume at `/data`). The **two keys** are
`APP_SECRET` and `FILE_ENCRYPTION_KEY`. They are settings, never data, and never in a backup made by
`scripts/backup.mjs`. The daily off-site backup is the one exception, and it is sealed to a key only the owner holds:
see "Off-site backups" below for why that is safe.

## Where the two keys must be kept

In a secret store of your own (a password manager for teams, your cloud's secret service, a sealed envelope in a
safe), apart from the server and apart from the backups. A backup with its keys next to it protects nothing; a
backup without its keys anywhere is lost.

If `APP_SECRET` was never set, the server made one and keeps it in the file `secret` in the data folder. Read it
from there now, put it in your secret store, and set `APP_SECRET` to it. `scripts/backup.mjs` leaves that file out
and says so in capital letters every time. A snapshot of the whole disk (the daily snapshots of a
hosting company) does not leave it out: until `APP_SECRET` is set, every such snapshot holds the database and its
secret together. Once `APP_SECRET` holds the same value and the server has restarted, the server removes the file
itself (it says so in the log), and nothing else changes. A production server says at start while the file is in use.

## Making a backup

The server keeps running.

```bash
node scripts/backup.mjs /path/to/backups        # with the server's settings in the environment or in .env
mkdir -p backups && sudo chown 1000:1000 backups # once: the container runs as uid 1000
docker compose run --rm backup                   # the same, with docker-compose.example.yml
```

It writes a folder `backup-<date>T<time>Z` with `sign.db`, `blobs/` and `manifest.json` (the SHA-256 of every
file). The folder only gets that name when the backup is whole. A folder ending in `.partial` is one that was
stopped half way: delete it.

Then, your part: copy the folder somewhere else, encrypt that copy (the database inside is readable to anyone who
has it), and decide how long copies are kept. Say what you decided in `DATA_BACKUPS`, which `/security` prints.

## Restoring a backup

1. Check the backup where it is. Nothing is copied.
   ```bash
   node scripts/restore.mjs --verify /path/to/backups/backup-2026-11-21T02-00-00Z
   ```
   It must end with "is whole". If it does not, it says which file is missing or changed. Use another backup.
2. Stop the server that is to be replaced, if it still runs.
3. Restore into a new, empty folder. The script refuses a folder with anything in it, so it cannot overwrite a
   server's data. Give it the same two keys as the server that made the backup:
   ```bash
   APP_SECRET=... FILE_ENCRYPTION_KEY=... node scripts/restore.mjs /path/to/backups/backup-2026-11-21T02-00-00Z /path/to/new-data
   ```
4. Read what it says. It copies every file, compares each with the manifest, then recomputes every audit trail's
   hash chain and every account's security record chain with the server's own code, opens every stored file with
   the keys you gave and compares it with the SHA-256 it is named by, and compares `APP_SECRET` with a check value
   in the manifest.
   - "Everything checks": go on.
   - Exit code 3: the files are restored, and something must be put right first. The message says what: a key that
     was not given, a different `APP_SECRET`, or a chain that does not check (then the backup holds it as it was on
     the disk it was made from, and the problem is older than the backup).
   - Exit code 1: nothing was restored.
5. Point `DATA_DIR` at the new folder (or mount it as the volume) and start the server with the same two keys.
6. Open `/api/health`. It must answer 200. Then sign in, open a completed document and download it.

What a restore loses: everything that happened after the backup was made. Emails sent in that time point at
envelopes the restored server does not know. Tell the people it concerns.

## Off-site backups

Once a day, at `BACKUP_HOUR` (02:00 UTC unless set), the server makes one copy of everything it stores and sends it
to S3-compatible storage outside the host (on growsigning.com: Backblaze B2, EU Central, in Amsterdam). The code is
`src/server/offsite.ts`. What happens in a run:

1. Every stored file is linked into a work folder, the database is copied with SQLite's own online backup (as
   `scripts/backup.mjs` does), and files stored meanwhile are linked too. So the copy is the server at one moment,
   with every file its database points at.
2. It is sealed on the server to the owner's **backup key** and sent in parts of 16 MB. Memory stays small: a 300 MB
   database adds about 60 MB to the server while it runs (measured by `tests/offsite-backup.test.ts`).
3. Each object is sent with Object Lock in its strictest mode until `BACKUP_RETAIN_DAYS` (30) from now. The storage
   refuses to change or delete it before then, whoever asks: the server, the owner, the storage company's support. That
   holds while the storage account is kept: closing it or not paying ends it. If the bucket refuses the lock, or the
   server's key may not set it, the copy still goes up, and the operator page and `/security` say it is not
   write-once, and why.
4. A small sealed manifest goes next to it: the SHA-256 of every part, how many files, the app and schema version, the
   object's name and the moment it was made. It is signed by the server's own signing key (Ed25519, made once and kept
   sealed in the database). Its public half is written into the owner's key file, so a restore can tell this
   server's copies from copies made by someone who only has the bucket's write key and the public backup key.
5. The run is written to the operator page (Backups). It holds the object's name, its size and how it ended, and
   never a key or anything about a person. Object names are `backups/<day>/<random>.gsb`.

If a run fails, it is tried once more an hour later. If both fail, or no backup succeeded in 26 hours, every
operator is emailed (at most once a day). `/api/health` then says `"backup": "failed"` with the reason. It stays 200
for the host, so a late backup never makes Render restart a working server. Point an uptime monitor at
`/api/health?backup=1`, which answers 503 in that case.

The server never deletes a backup. The bucket's lifecycle rule (step 1 below) hides each copy a day after its lock
ends and removes it a day after that. Without that rule, Backblaze keeps every copy for ever: the server never hides or
replaces a file, and a rule like "keep only the last version" removes only versions that were replaced or hidden.

**The format.** An object is a 99-byte header (`GSBK`, version 1, kind, the owner key id, a new P-256 public key for
this object, a salt, the chunk size) and then chunks of 1 MB: a flag (last or not), the length, the AES-256-GCM
ciphertext and its tag. The key is HKDF-SHA-256 of the ECDH secret between that new key and the owner's key. Each
chunk's nonce is its index; its associated data is the SHA-256 of the header, the index, the flag and the length, so a
chunk cannot be changed, moved, swapped with another object's or dropped, and an object cut short has no last chunk.
The comment at the top of `src/server/offsitecrypt.ts` is the full description.

**Why the copy holds `APP_SECRET` and `FILE_ENCRYPTION_KEY`.** `scripts/backup.mjs` leaves the keys out because a
backup that holds the key to its own lock protects nothing. The off-site copy is locked with the owner's backup key,
and that key is made in the owner's browser and never reaches the server or the storage company. The server keys
inside are behind that lock, like the documents, so whoever could open them could already read every document. And
without them a restore after losing the server fails exactly when it is needed, because the server's settings are
lost with it. With them, the key file and the bucket are all a restore needs.

### Setting it up (once)

For the owner, with whoever helps them:

1. At Backblaze, make a bucket in the EU Central region with **Object Lock switched on** (switch it on when you make
   the bucket). Under Object Lock, set the **default retention** to 30 days (the same as `BACKUP_RETAIN_DAYS`), in the
   mode nobody can shorten, not the governance mode. Then every file is locked even if a lock header were lost on the
   way. Add a **lifecycle
   rule** for the prefix `backups/`, with the `b2` command line tool or the API (the website's ready-made rules do not
   fit):
   ```json
   [{ "fileNamePrefix": "backups/", "daysFromUploadingToHiding": 31, "daysFromHidingToDeleting": 1,
      "daysFromStartingToCancelingUnfinishedLargeFiles": 1 }]
   ```
   31 is `BACKUP_RETAIN_DAYS` + 1. Each copy is hidden a day after its lock ends and removed a day later. A locked
   copy cannot be removed before its date anyway. If you change `BACKUP_RETAIN_DAYS`, change the rule and the default
   retention with it.
2. Make an application key for that bucket only, with the rights **listBuckets**, **listFiles**, **writeFiles** and
   **writeFileRetentions** (without the last one Backblaze refuses to lock what the key writes, and the operator page
   says "the key may not lock"). Not deleteFiles, not readFiles, not bypassGovernance. This key goes to the server.
3. Make a second application key for the same bucket with **listBuckets**, **listFiles**, **readFiles** and
   **readFileRetentions**. This one is for a restore only: keep it with the backup key file, not on the server.
4. On Render, under Environment, set `BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com`,
   `BACKUP_S3_BUCKET`, `BACKUP_S3_KEY_ID` and `BACKUP_S3_SECRET` (from step 2), `BACKUP_PROVIDER_NAME=Backblaze, Inc.`,
   `BACKUP_PROVIDER_COUNTRY=United States` and `BACKUP_REGION_NAME=Amsterdam, Netherlands`. Save. The server restarts.
5. Sign in as an operator (two-step login on) and open the operator page. Under **Backups**, you may first open
   "Protect the file with a passphrase" and type one (at least 12 characters). Then the file alone opens nothing; keep
   the passphrase apart from the file, because without both no backup can be read. Press **Make the backup key**. Your
   browser saves `growsigning-backup-key-<date>.txt`. Move it out of the Downloads folder (it is often copied to a
   cloud service by itself) and put it in two safe places, for example your password manager and a USB stick in a
   drawer. Tick the box, type the code from your authenticator app, and press **Use this key**. Every operator gets
   an email. The file also names the server's signing key (`Server signing key: gsbs1...`); the restore uses it.
6. **Required:** copy the public key the page shows (`gsbk1.` and 87 characters) into `BACKUP_PUBLIC_KEY` on Render.
   Until then the page shows a warning, and anyone who gets into an operator login can try to swap the key for one of
   their own (it waits 48 hours, and every operator is emailed, but do not rely on reading that email in time).
7. Press **Back up now**. After a few minutes the run says **Done** and **locked**.
8. Press **Check my key** and pick the key file. It must say that the file is the right one. Do this again every few
   months, and whenever you move the file.

### Replacing the key

Under Backups, **Replace the key**. Pick the old key file first: a new key is made, and when you press **Use this
key** (with a code from your authenticator app) the page proves with the old file that it is at hand, and the new key
is used from then on. Take the time you need to store the new file: the proof is only asked for at that moment. If the
old file is lost, choose **The old key file is lost**: the new key then **waits 48 hours** before backups use it, every
operator is emailed, and any operator can press **Stop the new key** on the page meanwhile. Either way, backups made
before stay readable only with the old file, so keep it as long as those backups are kept (30 days). The operator's
security record gets a line each time. While `BACKUP_PUBLIC_KEY` is set, the page cannot change the key. To change a
pinned key, take the setting out on Render (the key last made on the page is used again), replace the key here, then
set `BACKUP_PUBLIC_KEY` to the new public key the page shows.

## Restoring an off-site backup

For a new server after the old one is lost, or to check that the backups work. You need the backup key file, the
restore key from step 3 above, and a computer with Node.js 22 or newer and a copy of this repository.

**For the owner, in plain words.** The backup is a locked box at Backblaze. The key file opens it. Whoever helps you
runs one command with the key file; it opens the box on their computer, checks every part of it, and lays out the
server's data and its settings. Nothing in it can be read without your key file, and nobody at GrowSigning or
Backblaze can open it for you. If the server may have been broken into, tell whoever helps you when that could have
started: they restore a copy made before then.

**What the checks prove, and what they do not.** A copy changed on the way or at the storage company is refused. A
copy made by someone who only has the bucket's write key and the public backup key is refused, because its manifest
is not signed by the server named in the key file. A copy put back under another name, a name written twice, and a
copy put in the bucket long after the moment it says it was made are refused. But someone who has taken over the
server itself holds its signing key, and can add copies that pass every check. They cannot change or remove the copies
made before (they are locked), so after a break-in, restore one made before it.

**For whoever helps them:**

1. In the repository folder, set the bucket and the **restore** key (readFiles and listFiles):
   ```bash
   export BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com BACKUP_S3_BUCKET=... BACKUP_S3_KEY_ID=... BACKUP_S3_SECRET=...
   node scripts/restore-offsite.mjs --list --key /path/to/growsigning-backup-key-2026-11-30.txt
   ```
   It lists every backup, newest first by the time the storage took it, with when it was made, the number of files,
   whether it is locked and whether it is signed by this server. A line that says **DO NOT USE** or **WRITTEN 2
   TIMES** was not made by this server as it is: leave it, and tell the owner.
2. Check one without writing anything (do this every few months as a drill):
   ```bash
   node scripts/restore-offsite.mjs --key /path/to/key.txt --check latest
   ```
   It must end with "The backup is whole and opens with this key".
3. Restore it into a new, empty folder:
   ```bash
   node scripts/restore-offsite.mjs --key /path/to/key.txt latest /path/to/new-data
   ```
   Instead of `latest`, give a name from the list, or `latest --before 2026-11-20` for the newest copy put in the
   bucket before that day. Or give the path of a `.gsb` file downloaded by hand from the Backblaze website, with its
   `.manifest.gsb` as `--manifest <file>` (then no bucket settings are needed at all). It reads the manifest first
   and says when the copy was made, whether it is signed by the server named in the key file, and how it is locked.
   Then it downloads the backup as a stream and checks every part before it is used: a changed byte, a part taken
   away or swapped, a file cut short, or the wrong key file is refused, and then nothing is restored. The files go
   into `/path/to/new-data`, and the server's keys into `/path/to/new-data.settings.txt`, next to the folder and not
   in it. If the key file is protected with a passphrase, it asks for it (or set `BACKUP_KEY_PASSPHRASE`). If the
   server was set up again since the key file was made, give its signing key from the operator page with
   `--signer gsbs1...`. Only when you are sure where a copy comes from, `--trust-unsigned` goes on without a manifest
   or signature.
4. Read what it says. Exit code 0 and "Everything checks": it recomputed every audit trail and security record chain
   and opened every stored file with the keys from the backup. Exit code 3: restored, and something must be put right
   first (it says what). Exit code 1: nothing was restored.
5. Put the data folder on the new server's disk (on Render: a new disk, then copy it there with the shell), and copy
   the three values from the settings file into its Environment: `APP_SECRET`, `FILE_ENCRYPTION_KEY` and
   `FILE_ENCRYPTION_KEYS_OLD`. Then delete the settings file: anyone with it can read every document.
6. Start the server, open `/api/health` (it must answer 200), sign in, open a completed document and download it.

What a restore loses: everything after the backup was made, at most a day. Emails sent in that time point at envelopes
the restored server does not know. Tell the people it concerns.

## Rotating FILE_ENCRYPTION_KEY

The server can read files under several keys at once, so this needs no stop of more than a restart.

1. Make a new key: `node scripts/encrypt-files.mjs --new-key`. Put it in your secret store first.
2. Set `FILE_ENCRYPTION_KEY` to the new key and add the old one to `FILE_ENCRYPTION_KEYS_OLD` (a list separated by
   commas). Restart. New files are written with the new key; old ones stay readable.
3. Stop the server and run `node scripts/encrypt-files.mjs` with the same settings. It moves every stored file to
   the new key, one at a time, and cannot lose a file (each is written next to the old one, read back and checked
   before it takes its name). Start the server again. The text kept for search moves to the new key at that start.
4. Run `node scripts/encrypt-files.mjs --check`. Only when it says that no file uses the old key, take the old key
   out of `FILE_ENCRYPTION_KEYS_OLD`.
5. Keep the old key in your secret store for as long as you keep backups made under it. A backup's
   `manifest.json` names the id of each key its files need.

If the server starts with a key missing, it reads what it can, stores no new file, and says so in its log and on
`/api/health` (`file_store` fails). Put the key back; nothing is lost.

## Rotating APP_SECRET

Read this before you do it: there is no way to run with an old and a new `APP_SECRET` side by side. Everything the
old one sealed stops checking the moment it changes. So rotate it only when it has leaked, or when you accept the
list below.

What stops working, from reading the code (`src/server/util.ts` has the function, and every use of it was read):

- Records of click-to-agree terms can no longer be checked against their seal (`src/server/clickwrap.ts`). The
  records stay; the seal on each was made with the old secret. This is the heaviest loss. Before rotating, export
  the records you may need to show to someone.
- Links in emails already sent that carry a signature of the server: the link that stops a subscription, the link
  to a help request. A public form someone was in the middle of filling in starts again.
- One-time codes and access-code cookies in use at that moment. People ask for a new code or type the access code
  again.
- Marks kept as keyed fingerprints no longer match: which addresses got the welcome signatures (so they can be
  given a second time), which addresses bounced or asked for no more mail, which phone numbers asked for no more
  texts, and the "same device" mark of witnesses.

- The security record of every account (Settings, Security) is fingerprinted with it. Set `APP_SECRET_RETIRED` to
  the old value when you rotate, and the lines written before still check. Without it, every account's admins are
  told that a line of their record does not match, until those lines have gone after `SECURITY_LOG_DAYS`. If the
  old secret leaked, whoever has it and can write the database could have rewritten lines made under it: say so
  to the accounts concerned. If `SECURITY_HEADS_DIR` was set and its folder was out of that person's reach, the
  daily notes there still show it: Settings, Security reads as changed for a record whose noted line no longer
  matches.

What keeps working: logins and sessions, API keys, signing links, webhooks (each has its own secret), stored files
(they use `FILE_ENCRYPTION_KEY`), audit trails and their chains, and `/verify`.

Steps: make a new value (`openssl rand -base64 48`), put it in your secret store, set `APP_SECRET`, restart, and
delete the file `secret` from the data folder if there is one. Keep the old value in the secret store, marked as
retired, with the date: it is the only way to check an old click-to-agree seal by hand.

## A leaked key

First find out which one, and since when.

**`FILE_ENCRYPTION_KEY` leaked.** The key alone opens nothing: someone also needs the stored files (the disk, the
volume or a backup). If they may have both, treat it as a breach (below). Either way, rotate it today with the
steps above. Old backups stay readable with the old key for ever: delete the ones you do not need, and guard the
rest.

**`APP_SECRET` leaked.** Someone who has it can forge what it signs: a link that stops someone's subscription, a
click-to-agree seal, an access-code cookie for a signing link they already have. It does not sign people in and
opens no document on its own. Rotate it today with the steps above, and accept the list of what stops.

**An API key, a webhook secret or the password in `SMTP_URL` leaked.** Delete the API key under Settings (it stops
working at once) and make a new one. Delete and make the webhook again. Change the mail password at your mail
provider and in `SMTP_URL`.

**A person's password leaked.** They change it under Settings, which signs every other session out. An admin can
see sign-ins and failed sign-ins in the security record under Settings, Security.

Write down what leaked, when you learned it, and what you did, with times.

## A breach

Someone got at the server, its disk, its settings or a backup, or you think so.

1. **Do not delete anything.** Keep the server log, the data folder and the suspect machine as they are. Take a
   backup now (`scripts/backup.mjs`) and keep it apart, marked as evidence.
2. **Stop the way in.** Take the server off the network or close the hole. If you cannot tell how they got in, stop
   the server.
3. **Find out what was readable.** Whoever has the data folder reads the whole database: names, addresses, phone
   numbers, what people typed, signatures as pictures, audit trails, stored copies of emails. They read the stored
   files only if those were not encrypted or they also have `FILE_ENCRYPTION_KEY`. The README section "Encrypting
   stored files" lists it exactly. Whoever has the settings has both keys.
4. **Find out what was changed.** `node scripts/restore.mjs --verify` on your backups from before and after, and a
   restore into a new folder, recompute every audit chain and security record chain. A chain that does not check
   was changed outside the application. A chain that checks shows that its lines fit each other; someone who can
   write to the database and knows how the chain is made can make one that checks, so compare with an older backup
   too.
5. **Rotate everything the attacker may have:** both keys (above), every API key, webhook secrets, the mail
   password, the payment provider's keys, sign-in client secrets. End all sessions by asking people to change
   their passwords, or delete the rows of the `sessions` table with the server stopped.
6. **Tell the people it concerns.** Who that is, how fast and in which words depends on the law where you and they
   are; many laws set a deadline counted in hours. The software sets none and sends no such notice. This is the
   moment for your lawyer and your data protection officer, not for a script. On growsigning.com the data
   processing agreement promises customers notice without undue delay, and where we can within 72 hours of becoming
   aware: email the owners and admins of the accounts it reaches, even if the first notice is short, and add what you
   learn. The regulator's own 72 hours (GDPR Article 33) run from the same moment.
7. **Start again from a known state:** a fresh machine, the image rebuilt from source (below), the data restored
   from the last backup you trust.
8. **Write it down:** what happened, when, what was reached, what you did. If the weakness is in this software,
   tell its authors through the contact on the project's own page.

## Adding a sub-processor

The data processing agreement (/dpa, section 4) promises customers 30 days' notice before a new company handles the
data in their documents, and a right to object. Annex III is made from the settings, so switching a provider on adds
it at once. Keep the promise in this order:

1. **Announce it first.** Set `SUBPROCESSORS_PLANNED` (see `.env.example`) with the day you mean to switch it on, at
   least 30 days ahead. The timer emails every account owner the new list, and Annex III shows it under Planned.
2. **Read the objections.** Replies go to `SUPPORT_EMAIL`. If an objection is reasonable and you cannot meet it, the
   customer may close their account before the change.
3. **Check its terms.** Its own data processing terms must include the duties of Article 28(3), and, outside the EU
   and the UK, a transfer safeguard (the Standard Contractual Clauses, or the EU-US Data Privacy Framework).
4. **Switch it on** after the day. Then remove its entry from `SUBPROCESSORS_PLANNED`.

A provider that appears in Annex III without step 1 is told to the operators by email and in the server log
(src/server/legalnotice.ts). This covers mail, text messages, off-site backups, the network in front of the host, and
the AI service once it may read documents. Payments and sign-in with Google or Microsoft handle only our own data and
are in the privacy notice instead; a change there needs only the notice update, which the timer sends as well.

## Rebuilding the same image

For source escrow, or to show that an image came from this source.

What fixes the result: `package-lock.json` (every package and its checksum; `npm ci` refuses to install anything
else), the digest of the base image, and `SOURCE_DATE_EPOCH` for the times written into the bill of materials.

```bash
docker buildx imagetools inspect node:24-bookworm-slim       # note the digest it prints
docker build \
  --build-arg NODE_IMAGE=node:24-bookworm-slim@sha256:<that digest> \
  --build-arg SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) \
  -t growsigning:<version> .
docker run --rm growsigning:<version> cat public/security/sbom.json > sbom.json
```

What is the same on every such build: the installed packages, the bill of materials (`tests/selfhost.test.ts`
checks that two runs with the same lockfile and time give the same file), and the fonts. What has not been shown:
that the compiled application under `.next` and the image layers come out byte for byte the same. Nobody has
compared two builds. So an escrow agent can rebuild a working image from the same inputs; this document does not
say the two images have the same digest.

Without Docker: Node 22.13 or newer, `npm ci`, `npm run build`, `npm start`. (`npm run build` switches the framework's usage statistics off; `npx next build` on its own does not, unless `NEXT_TELEMETRY_DISABLED=1` is set.)

## Running with no network

Set `OUTSIDE_CALLS=none`. The server then connects only to the mail relay in `SMTP_URL` and to hosts you list in
`OUTBOUND_ALLOW`; payments, sign-in with Google or Microsoft, text messages, time-stamps and an AI model on another
host are switched off when it starts, and each page shows them as absent. Without `SMTP_URL` no email is
delivered: a sender chooses "I will send the link myself" for a person and passes the link on by their own
means, or a system of yours asks the API for it (`POST /envelopes/{id}/recipient-view`).

The software's own guard is a second line of defence (`src/server/outside.ts` says what it cannot see). Deny
egress in the network as well: `deploy/helm/growsigning/templates/networkpolicy.yaml` does, by default.

`scripts/container-smoke.sh` builds the image, starts it with `--network none`, sends and signs one envelope
through the API and checks the signed PDF with the server's own verify call. Run it where Docker is. The README
says when it was last run and what it showed.
