# GrowSigning and DocuSign: security side by side

For a customer or a procurement reviewer. Written 2026-11-30 after an audit of the live service at
growsigning.com (one Render service in Frankfurt, behind Cloudflare). Kept next to the code so that it changes when
the code changes.

How to read it:

- Every GrowSigning line names the code or the test that makes it true. If a line has no such place, it is marked
  as a promise or as a setting on the live server.
- Every DocuSign line is a quote that the auditors took from DocuSign's own public pages, with the page. Nothing else
  about DocuSign is claimed here. Where the auditors found nothing (an uptime percentage, a paid bug bounty), this
  document says so and claims nothing.
- Costs are rough figures from general market knowledge, not quotes. Get quotes.

What the owner asked for is "as secure and private as DocuSign or better". The honest answer today: inside the
application many controls are in place and can be checked line by line. As an organisation GrowSigning is far behind:
one person, no outside audit, no outside test, one region, no one on call. Software cannot close that part.

## 1. As good or better

The audit sourced no DocuSign fact about these controls, so nothing here is claimed to beat DocuSign. What is
claimed is that GrowSigning does each of them and that a reviewer can check it themselves, in the code and by
running the tests, without having to trust a report.

| Control | What GrowSigning does | Where to check it |
| --- | --- | --- |
| A public, exact list of what is and is not done | `/security`, `/security/certifications`, `/security/processing` and `docs/controls.md` say what the code does and, in the same words, what it does not do or what is only a promise. The certification page says no certificate is held. | `src/app/security/`, `src/lib/policy.ts`, `tests/claims-scan.ts` |
| Who can see a document, written down | The list "Who can see your documents" names every party, including the people who run the server and, since this audit, what organisations and emergency access let them do. | `WHO_CAN_SEE` in `src/lib/policy.ts`, `tests/security-audit-live.test.ts` |
| Encryption of stored files and sensitive columns | AES-256-GCM with a key per file and per column value, when `FILE_ENCRYPTION_KEY` is set (it is set on the live server). Names, addresses, subjects and audit trails stay readable in the database. | `src/server/colcrypt.ts`, `src/server/filestore.ts`, `tests/encrypt.test.ts`, `tests/ds-db-encrypt.test.ts` |
| A tamper-evident audit trail and security record | The audit trail of every envelope and the security record of every account are hash chained; the record cannot be edited through the application. | `src/server/envelopes.ts`, `src/server/seclog.ts`, `tests/seclog.test.ts`, `tests/integrity.test.ts` |
| Bill of materials | Every package and version, with its licence, built on every build and served at `/security/sbom.json`. | `scripts/sbom.mjs` |
| Self-hosting for buyers who must hold the data themselves | Dockerfile, Helm chart and procurement documents, so the data can sit in the buyer's own environment. | `Dockerfile`, `deploy/helm/`, `docs/procurement/` |

## 2. The same

| Control | DocuSign (as sourced) | GrowSigning | Where to check it |
| --- | --- | --- | --- |
| Two-factor for privileged access in the application | Production access goes through "a global two-factor authentication process". | The operator pages and the organisation pages open only for a login with two-step login switched on, signed in to the app; an API key never opens them. Fixed in this audit (live-infra-01, live-infra-missed-2). Not the same for access to the hosting account itself: whether the Render login has two-step login is a setting of the owner that the code cannot check (live-infra-15). | `isOperator`, `operatorGate` in `src/server/routes-trust.ts`; `orgAdmin` in `src/server/routes-orgs.ts`; `tests/security-audit-live.test.ts` |
| Account owners told of access from above | Not sourced. | Moving an account under an organisation, naming an owner or admin of it from above, and emergency access to a document each email the account's owners and admins and write a line in its security record. Fixed in this audit (live-infra-missed-1). The move does not wait for the owner's consent. | `src/server/routes-orgs.ts`, `tests/security-audit-live.test.ts` |

## 3. Where DocuSign is ahead

Each item: what DocuSign states, what GrowSigning has, and the smallest real next step with a rough cost.

### Watching the service, alerts and incident response (live-infra-07, live-infra-21)

- DocuSign: intrusion events are logged with "tailored alerts ... sent to our operations and security teams"; it has
  "around-the-clock onsite security" and a "cyber incident response team" (docusign.com/trust/security/esignature).
- GrowSigning: a health check at `/api/health` (`src/server/selfhost.ts`), a security record per account, alerts by
  email to `SUPPORT_EMAIL` and `OPERATOR_EMAILS`. `docs/procurement/incident-response.md` says it plainly: nobody is
  on call and the plan has not been rehearsed. Server logs go to standard output only, so on the live server they
  live in Render's own log window. `SECURITY_HEADS_DIR` (a daily note of each security record, kept outside the
  database) is not set on the live server, so someone holding the database and `APP_SECRET` could rewrite the record
  with nothing outside to compare it with.
- Next steps:
  1. An outside uptime monitor on `/api/health` with phone alerts to two people. 0 to 30 USD a month.
  2. Render log streams to a log service at another provider, kept 90 days. About 0 to 50 USD a month.
  3. Set `SECURITY_HEADS_DIR` to storage that is copied away daily, or send the daily file to the same write-once
     bucket as the backups. A few dollars a month.
  4. Name a deputy, run the breach runbook once as a table exercise, and only then write the 72-hour duty and the
     contact into the customer terms. Half a day, no cost.
  5. Publish a plain sentence such as "watched by two people, not around the clock" once it is true. A managed
     detection service (roughly 1,000 to 5,000 USD a month) makes sense only after the logs are shipped off the server.

### Backups, replication and disaster recovery (live-infra-02, live-infra-05)

- DocuSign: "near real-time secure data replication and encrypted archival" across "geo-dispersed" data centres
  (as quoted by the audit), "replicated, geo-dispersed infrastructure delivers consistent high availability", and
  "Annual Business Continuity Planning (BCP) and Disaster Recovery (DR) testing"
  (docusign.com/trust/security/product-security).
- GrowSigning: one process, one SQLite database, one disk, one region (`/security`, `docs/controls.md`). Backups on
  the live server are Render's daily disk snapshot kept 7 days, at the same provider and in the same region.
  `scripts/backup.mjs` and `scripts/restore.mjs` exist and are tested (`tests/selfhost.test.ts`), but nothing shows
  they run on the live server, and no restore of a snapshot has been recorded. Each deploy is an outage of about a
  minute; the signing page keeps answers in the tab and sends Finish again by itself when the server answers again
  (`src/components/sign/offline.ts`).
- Next steps:
  1. Run `scripts/backup.mjs` nightly and send the result, encrypted, to object storage at a second provider in a
     second EU region with object lock and 30 to 90 days kept. A few dollars a month and half a day of work.
  2. Set `APP_SECRET` as a setting so it is not on the disk and not in every snapshot (the server removes its own
     file when the two match, `src/server/db.ts`). Keep `APP_SECRET` and `FILE_ENCRYPTION_KEY` in a password manager
     or a sealed paper copy outside Render, held by two people. No cost.
  3. One full restore into a fresh service now, then every quarter, with the date on `/security` through
     `DATA_BACKUPS`. Half a day each time.
  4. Deploy only in a fixed quiet window and say so on `/security`. No cost.
  5. Real failover needs the database off one SQLite file (for example streaming replication to a second region with
     a tested switch). That is an engineering project, not a setting.

### Status page and uptime commitment (live-infra-21)

- DocuSign: a status site at health.docusign.com (docusign.com/trust). The auditors found no public uptime
  percentage on the pages they read, so none is quoted.
- GrowSigning: no status page, no measured uptime, no promise.
- Next step: a hosted status page at another provider fed by the outside monitor, 0 to 30 USD a month. Do not publish
  an uptime promise before there is a second copy of the service.

### Vulnerability disclosure (live-infra-06, live-infra-20)

- DocuSign: "all forms of responsible disclosure are welcomed ... You can submit your finding through our
  Vulnerability Disclosure Program" (docusign.com/trust/security/product-security). The auditors found no DocuSign
  page that promises payment, so no paid bounty is claimed.
- GrowSigning: `/security/disclosure` and `/.well-known/security.txt` are built (`src/lib/selfhost.ts`), but on the
  live server `SECURITY_CONTACT` and `SECURITY_REPLY_DAYS` are not set, so security.txt answers 404 and reports go
  to the general help address with no reply time. The page says "No promise about legal action".
- Next steps: create security@growsigning.com reaching two people, set `SECURITY_CONTACT=security@growsigning.com`
  and `SECURITY_REPLY_DAYS=3`. Free. A safe-harbour sentence is a legal promise for the owner to decide. A public
  thank-you list is free; a paid programme on a bounty platform is a few thousand USD a year plus rewards and needs
  someone to triage within days.

### Dependency updates and a pipeline before deploy (live-infra-14)

- DocuSign: "Formal code reviews and vulnerability mitigation by third parties"
  (docusign.com/trust/security/product-security).
- GrowSigning: `npm audit --omit=dev` reported 0 known vulnerabilities on the day of the audit and the bill of
  materials is served, but there is no Dependabot or Renovate configuration and no workflow that runs the type check,
  `npm audit` and the tests before Render deploys.
- Next step: a Dependabot configuration for `/growsigning` (weekly, security updates at once) and one workflow that
  runs `npm ci`, `tsc`, `npm audit --omit=dev` and the tests on every push, with Render deploying only after it
  passes. Free on GitHub's free tier. Both files live at the repository root, outside this folder.

### Content-Security-Policy for scripts (live-infra-04)

- Not a DocuSign fact; listed because it is GrowSigning's own remaining gap in the browser.
- GrowSigning since this audit: scripts only from this site, and a page's scripts send requests (fetch, XHR,
  WebSocket, beacon) only to this site (`connect-src`; `next.config.mjs`, `src/proxy.ts`,
  `tests/security-audit-live.test.ts`). There is no `default-src`, `img-src` or `form-action`, so pictures, styles,
  fonts and frames can still come from other hosts and a form can still be sent to one. Inline scripts and eval are still allowed, so a script
  injected into a page itself is not stopped.
- Next step: a nonce-based policy (`'nonce-...' 'strict-dynamic'`), loading pdf.js without `new Function`, first as
  Report-Only for a week. Engineering work; every page then renders on request, which costs some server time.

## 4. What software cannot match

### SOC 2 Type II and ISO 27001, 27017, 27018 (live-infra-16)

- DocuSign: "ISO 27001:2022, ISO 27017:2015 and 27018:2019 certified" and "SOC 1 Type II and SOC 2 Type II ... annual
  audits" (docusign.com/trust/compliance/certifications).
- GrowSigning: none. `/security/certifications` says so: "GrowSigning does not hold an ISO/IEC 27001 certificate.
  GrowSigning has no SOC 2 report, of Type I or of Type II."
- Smallest step: publish a filled-in CAIQ or SIG Lite self-assessment. Free, a few days; `docs/controls.md` is most
  of it.
- Next: SOC 2 Type I with a compliance tool and a small audit firm, roughly 15,000 to 30,000 USD and 2 to 4 months;
  Type II needs a further 3 to 12 months of evidence and about the same again each year. ISO 27001 is roughly 15,000
  to 40,000 USD in the first year; 27017 and 27018 add a few thousand each. Auditors expect at least two people for
  separation of duties, so this is also a staffing decision.

### Independent penetration test (live-infra-19)

- DocuSign: "Third-party penetration testing" (docusign.com/trust/security/product-security), and external tests "at
  a minimum, on an annual basis" by "external, qualified, credentialed, and industry recognized organizations"
  (docusign.com/legal/terms-and-conditions/security-attachment-docusign-services).
- GrowSigning: no outside test is recorded anywhere. Every review so far has been internal, including this one.
- Smallest step: one web application and API test by a known firm after the fixes of this audit are deployed,
  roughly 5,000 to 15,000 USD for about a week, repeated yearly. Publish the date, the firm and a summary letter on
  `/security`.

### A 24x7 security team (live-infra-21)

- DocuSign: "around-the-clock onsite security", a "cyber incident response team", "operations and security teams"
  (docusign.com/trust/security/esignature).
- GrowSigning: one operator. Detection and response depend on that person's waking hours.
- Smallest step: a second named person who can stop the server and rotate the keys, and phone alerts to both. No
  cost beyond their time. A managed detection service is roughly 1,000 to 5,000 USD a month.

### An uptime SLA

- DocuSign: a status site (health.docusign.com). No uptime percentage was found by the auditors, so none is claimed.
- GrowSigning: none, and none should be promised while there is one copy of the service.
- Smallest step: measure uptime with the outside monitor for three months and publish the measured figure, not a
  promise. 0 to 30 USD a month.

### Replicated data centres

- DocuSign: "geo-dispersed" data centres with "near real-time secure data replication" (as quoted by the audit).
- GrowSigning: one region. Steps and costs are under "Backups, replication and disaster recovery" above.

### PCI DSS (live-infra-17)

- DocuSign: "maintains compliance with version 4.0 of the Payment Card Industry Data Security Standard ... as both a
  service provider and merchant" (docusign.com/trust/compliance/certifications).
- GrowSigning: card payments are not switched on live (no `STRIPE_*` settings). Where switched on they happen on
  Stripe's own page and card details never reach the server.
- Smallest step, once Stripe is on with Stripe-hosted pages only: the PCI self-assessment SAQ A once a year. Free,
  about an hour.

### FedRAMP, GovRAMP, DoD IL4, IRAP, C5 (live-infra-18)

- DocuSign lists FedRAMP Agency authorization, GovRAMP, DoD IL4 provisional authorization, Australian IRAP PROTECTED
  and BSI C5 Type II (docusign.com/trust/compliance/certifications).
- GrowSigning holds none and says so on `/security/certifications`.
- Not realistic at this size: FedRAMP needs a sponsoring agency, a US-based authorised environment and typically
  several hundred thousand to over a million USD plus yearly upkeep. Smallest honest step: keep saying it is not
  authorised, and offer public bodies the self-hosted route so the data sits in their own authorised environment.

## 5. Checks only the owner can run (live-infra-15)

These could not be seen from the audit's network position. From a normal connection:

- SSL Labs test of growsigning.com: expect TLS 1.2 and 1.3 only, grade A.
- `curl -I http://growsigning.com`: expect a 301 to https.
- `dig CAA growsigning.com`, `dig TXT growsigning.com`, `dig TXT _dmarc.growsigning.com`: expect a CAA record naming
  the certificate issuers, SPF and DKIM for Resend, and DMARC `p=reject`. Without DMARC reject anyone can send a fake
  "please sign" email that looks like it comes from growsigning.com.
- Render: two-step login on every member, no shared login, the API key deleted if unused or scoped and rotated, and
  the two keys kept outside Render as well.
- Once every subdomain answers over https, submit growsigning.com at hstspreload.org (the header already covers
  subdomains; `preload` is left out until then).

## 6. Fixed in the code by this audit

Each has a test in `tests/security-audit-live.test.ts`.

- Operator pages need two-step login and a signed-in session (live-infra-01); organisation admins too
  (live-infra-missed-2).
- Owners and admins are emailed when the operator moves their account into or out of an organisation, and when an
  organisation names an owner or admin of it (live-infra-missed-1).
- `/security` says what organisations and emergency access let operators and organisation admins do (live-infra-08).
- Strict-Transport-Security, Permissions-Policy and Cross-Origin-Opener-Policy on every page; script and connect rules
  in the Content-Security-Policy; Cross-Origin-Resource-Policy on API answers; X-Robots-Tag on private pages
  (live-infra-03, 04, 09, 10). These reach the live site with the next deploy.
- The session cookie is `__Host-ts_session` over https; the old name is read until 2027-03-01 (live-infra-11).
