# Meeting scheduler for jimicohen.com/meeting

A self-hosted scheduling app: public booking pages, a dashboard, joint availability across several people's
calendars, Google Calendar events with Meet links, and reminders by email, text and AI phone call.

Live at **https://jimicohen.com/meeting**. The dashboard is at **https://jimicohen.com/meeting/admin**.

## How it is put together

| Part | Where | Notes |
| --- | --- | --- |
| Front end | `src/` | Vite, React, TypeScript. Built to `dist/meeting/`, served under `/meeting/`. |
| API | `server/`, `netlify/functions/api.mts` | One Netlify Function for everything under `/meeting/api/*`. |
| Scheduled work | `netlify/functions/cron.mts` | Runs every 2 minutes: reminders, calendar retries, housekeeping. |
| Storage | Netlify Blobs | Strong consistency, compare-and-swap on the booking index to stop double booking. |
| Shared types | `shared/` | Data model, defaults, theme engine and presets. Short links in `shared/shortLinks.ts`, the built-in brands in `shared/brands.ts`. |
| Short pages | `scripts/shortPages.ts` | A build step that writes `dist/meet/index.html` and `dist/pod/index.html`: the app's page with each link's title, preview and icon. |
| Brand files | `public/brand/`, `public/og/` | The Eco Champions logo, icons, email logo and preview picture, Jimi's photo and the `/meet` preview picture. |

The app is its own Netlify site, `jimicohen-meeting`. The main `jimicohen.com` site proxies `/meeting/*`, `/meet` and
`/pod` to it with these lines in its `_redirects` file:

```
/meeting    https://jimicohen-meeting.netlify.app/meeting/         200!
/meeting/*  https://jimicohen-meeting.netlify.app/meeting/:splat   200!
# Short links into the scheduling app: each opens one booking calendar (see the app's README).
/meet    https://jimicohen-meeting.netlify.app/meet/         200!
/meet/*  https://jimicohen-meeting.netlify.app/meet/:splat   200!
/pod     https://jimicohen-meeting.netlify.app/pod/          200!
/pod/*   https://jimicohen-meeting.netlify.app/pod/:splat    200!
# The same links typed with capitals (these rules match case exactly).
/Meet    /meet   301!
/MEET    /meet   301!
/Pod     /pod    301!
/POD     /pod    301!
```

**Keep these ten lines in the jimicohen.com source** (the comment lines do not count). A deploy of jimicohen.com
without them takes `/meeting`, `/meet` or `/pod` offline until they are back. The short link lines go below the two
`/meeting` lines and above any catch-all rule. `200!` keeps `jimicohen.com/pod` in the address bar; the targets end in
a slash so the app's site does not add a redirect of its own; the capital forms send people to the one lower-case
address, so there is one address to share and to preview. Query strings pass through, so
`jimicohen.com/pod?name=Ann&email=ann@example.com` still fills in the form.

Embeds on other websites load from the app's own address (`https://jimicohen-meeting.netlify.app/meeting`), because
jimicohen.com forbids being framed. The dashboard's Share panel writes the snippets that way: it uses `EMBED_BASE_URL`
when that is set, and otherwise Netlify's own `URL` for the site, which is the same address.

## Environment variables (Netlify site `jimicohen-meeting`)

| Name | Required | Purpose |
| --- | --- | --- |
| `MEETING_SECRET_KEY` | yes | Master secret (base64, 32 bytes). Sessions, sealed keys and manage links derive from it. Changing it signs everyone out and makes saved provider keys unreadable. |
| `MEETING_SETUP_CODE_HASH` | first run, and to reset a forgotten password | SHA-256 (hex) of a setup code. Each code works once: the first one creates the dashboard password, and a new one deployed later replaces a forgotten password (see below). A code that has set a password never works again. It can stay set. |
| `PUBLIC_BASE_URL` | yes | `https://jimicohen.com/meeting`. Every link in emails and texts is built from it. |
| `EMBED_BASE_URL` | no | `https://jimicohen-meeting.netlify.app/meeting`. Used for embed snippets. Without it, Netlify's `URL` for the site is used, which is the same address. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `ANTHROPIC_API_KEY`, `RESEND_API_KEY` | no | Optional. Provider keys are normally pasted in the dashboard under Integrations, where they are stored encrypted. A value set here wins over the dashboard. |
| `TELNYX_API_KEY`, `TELNYX_TEXML_APP_ID`, `TELNYX_FROM_NUMBER`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID` | no | Optional, the same way: Telnyx's API key (secret), TeXML Application ID, number in E.164, public key (base64, not secret) and Messaging Profile ID (see "Texts and reminder calls through Telnyx" below). A value set here wins over the dashboard. When `TELNYX_API_KEY` is set, Telnyx is the service in use for Jimi's account and the switch under Integrations is fixed. Like Twilio's, these are Jimi's account's alone and never lent to another account: other accounts use their dashboard settings. |
| `TELNYX_SMS_ENABLED` | no | Texts through Telnyx are off until this is `true` (any other value, or unset with the dashboard switch off, keeps them off). While off, a reminder text through Telnyx is skipped and its booking says "texts switched off until 10DLC approval"; calls are not affected. Set it once the number's 10DLC registration is approved. Other accounts use the switch on their Integrations card. |
| `ANTHROPIC_API_KEY` (note) | | Netlify's AI Gateway fills `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and `OPENAI_API_KEY` with its own values in every function unless the site sets them (measured on this site: a 366 character value equal to `NETLIFY_AI_GATEWAY_KEY`). The app only takes `ANTHROPIC_API_KEY` from the environment when it is a real Anthropic key (it starts with `sk-ant-`) and is not the gateway's value. Otherwise the key saved under Integrations is used, and the voice assistant always talks to `api.anthropic.com` directly. |
| `MEETING_CLIENT_IP_HEADER` | no | Only when the app is reached through a proxy other than Netlify's: the header that carries the visitor's address. |

No secrets live in this repository.

## Signing in, and a forgotten password

- Sign-in allows 8 tries per 10 minutes per visitor (an IPv6 visitor counts by its /64 network, an IPv4 address
  written as `::ffff:a.b.c.d` as that IPv4 address). Failed sign-ins from everyone together are capped at 300 an
  hour. A browser that signed in before (it keeps a `mtg_device` cookie for about 400 days, also after signing out)
  is not held back by that cap, so strangers cannot lock the owner out of the devices they already use. A brand
  new device can still be told to wait while someone is guessing hard; then sign in from a device you used before,
  wait an hour, or use a new setup code as below (setup codes have no shared cap).
- **Forgot your password?** On the sign-in screen, press **Forgot your password?**. Nothing is asked: a link goes to
  the address on file, which is the address your booking notices go to (Settings, "Send my booking notices to"), or,
  when there is none, the main Google account you connected. It is sent like an owner alert: through Resend whenever
  it is set up, else through the Gmail chosen under Integrations. The page answers the same whatever happens ("If
  email is set up, a link is on its way to the address on file") and never shows the address. The link,
  `https://jimicohen.com/meeting/admin/reset?t=...`, works once, for 30 minutes; asking again, saving a new password
  any other way, or a setup code reset ends it. Only a keyed hash of its token is stored (on the `auth/admin`
  record), and the token is never logged. Opening it shows "Choose a new password"; saving signs that browser in on
  Home and every other browser out. Requests are limited to 8 per 10 minutes per visitor and 40 an hour from
  everyone together (a browser that signed in before is not held back by the second).
- When this site cannot send email (no Resend key and no Gmail, or email switched off under Settings), the page says
  so and shows the setup code way below at once. With email, it is one tap away: "Can't get the email? Use a setup
  code instead".
- **The setup code way.** Choose a new setup code and deploy its hash. The stored dashboard data stays as it is.
  1. Make up a new code, at least 20 random characters, different from every code used before. Work out its hash:
     `printf '%s' 'the-new-code' | shasum -a 256` on a Mac, `printf '%s' 'the-new-code' | sha256sum` on Linux
     (the hash is the 64 characters before the dash).
  2. In Netlify, site `jimicohen-meeting`, Site configuration, Environment variables: set `MEETING_SETUP_CODE_HASH`
     to that hash (or `netlify env:set MEETING_SETUP_CODE_HASH <hash> --site 09d1ead9-b759-4787-98d9-56efba3a2c31`).
  3. Deploy again (see Deploying below). The new value only reaches the functions with a new deploy.
  4. Open `https://jimicohen.com/meeting/admin`, choose **Forgot your password?** (then "Can't get the email? Use a
     setup code instead" when email is set up), enter the new code and a new password. You are signed in, and every other browser is signed out.
  The new code then works once. The dashboard remembers every code that has set a password, so none of them
  works again, also not on an older deploy. "This setup code was already used" means the new hash has not
  reached the functions yet: check the variable and deploy again.
  5. Deploys made before this list was kept (before the final review fixes) do not know about it: on such a deploy
     an older code that was used before still works once more after a reset. After a reset, delete those older
     deploys (`netlify api deleteDeploy --data '{"deploy_id": "<id>"}'`), and never roll back to one of them.
- Do not delete the `auth/admin` record by hand to get back in. The steps above keep everything, remember which
  code was used, and sign every older session out. (Should the record ever be made again anyway, it starts from a
  new random password version, so sessions from before do not open it.)

## Connecting the services

All of this is done in the dashboard under **Integrations**, which has step-by-step instructions on screen.

- **Google Calendar**: create an OAuth client (type "Web application") in Google Cloud, enable the Calendar API
  (and the Gmail API if emails should be sent from Gmail), add the redirect URI
  `https://jimicohen.com/meeting/api/google/callback`, and publish the consent screen to **In production**
  (Google Auth Platform, Audience, Publish app). While it is in "Testing", Google ends the connection after 7 days:
  bookings then stop reaching your calendar and the people who book stop getting an invitation. The app emails you
  two days and one day before a connection Google said would end, and Home says why once it has.
  When you or a co-host (Ian) connect, Google may show **"Google hasn't verified this app"**. That is expected: it is
  your own app in your own Google Cloud project, so Google has not reviewed it. Choose **Advanced**, then **Go to**
  the app's name, and continue.
- **What reaches whose calendar**: with Google connected, every booking is written into the organising host's
  Google Calendar (the owner first) with a Meet link. Google then invites the other hosts and the person who booked,
  and moves or cancels the meeting for them. Whether an invitation shows in a Google user's calendar by itself is
  their own "Add invitations to my calendar" setting: a first invitation from someone they do not know may wait for
  "I know the sender" and Yes, which the confirmation page and email tell them. No scheduler can write into the
  booker's own calendar without them signing in to Google. Each booking records once how the booker is invited
  (`inviteVia` on the booking): `google`, or `file` when our own email carried the invitation because Google was not
  connected yet. A `file` booking keeps getting our own updates and its Google event holds the hosts only, so nobody
  ever has two copies. Bookings made before Google was connected are written to the hosts' calendars by housekeeping
  (within about two minutes of connecting); a booker nothing reached yet then gets Google's invitation, which says
  that a copy they added by hand from the booking page can be deleted (with no email and no Google, the booking page
  told them to add it that way). Without Google nothing reaches any calendar, and Home says so in red.
  Press **Connect** on the public address, `https://jimicohen.com/meeting/admin` (a co-host's private link already
  uses it). The connection is checked with a cookie set on that address, and Google always sends you back there, so a
  Connect pressed on the `jimicohen-meeting.netlify.app` address is turned away with a note asking you to press it
  again on the page it opens.
- **More than one Google account**: anyone on the team can connect up to 20 Google accounts, with **Add another
  Google account** (Integrations for you, a co-host's own private page for them; Team lets you remove a co-host's
  accounts, but adding and reconnecting stay on their private page). Busy times
  in every one of them keep those times off the booking page. The first account stays the main one: new meetings,
  your Gmail and "Follow Google Calendar" use it, and "Use a different Google account" still replaces it. An account
  that cannot be read closes that person's times, as one calendar always did, and every warning and alert names it.
  While the consent screen is in "Testing", every Google account you add must be listed there as a test user, and an
  app Google has not verified can be used by at most 100 Google accounts in all, each added account counting.
  Every account a co-host adds on their private page, and every change of their main account there, is emailed to
  them and to you. Changes you make to your own accounts from the dashboard send no email.
- **Rolling back with more than one account**: an older deploy only knows the main account. While it serves (a
  rollback, or the permanent link of an older deploy), times that only another account blocks are offered again,
  and meetings still go to the main account; the accounts are all read again as soon as the current deploy is back.
  The same release brings the Eco Champions brand, which older deploys do not know either, so do not roll back past
  it (see "Older deploys after this release" below). Take a copy of the `hosts` blob before deploying this change,
  for example with `netlify blobs:get meeting hosts`.
- **Email**: a Resend API key with a verified sender, or "send from my Gmail". It also carries the link of
  "Forgot your password?".
- **Your time zone** follows the device you open the dashboard on (a co-host's, the device they open their page on),
  also after Google Calendar is connected. "Follow Google Calendar" and "Keep it fixed" stay as choices under
  Availability (and on a co-host's page). Until 2026-11-29 the first Google connection moved a host to "Follow Google
  Calendar"; the scheduled function moves every host still in that mode back to the device once (marker
  `migrations/zone-follows-device-v1`). Their zone stays as it was until their next visit reports the device's zone.
  People who book always see times in their own zone.
- **Texts and reminder calls**: connect a phone line (Twilio or Telnyx). The card "Texts and reminder calls" under
  Integrations has a switch for the service in use: only one is used at a time, and the other keeps its saved details,
  so switching back needs nothing typed again. Each has its own test text and test call. Twilio: a paid Twilio
  account (a trial account only calls and texts numbers you verified, and
  plays a trial message first). Fill in the Trust Hub business profile, then buy one number that does both voice and
  SMS. Toll-free has the lower fixed cost: its verification for texting US numbers is free and takes about 3 to 5
  business days. A local number is $1.15 a month plus A2P 10DLC registration. Paste the Account SID, Auth Token and
  number under Integrations. For replies by text, set the number's incoming message webhook to
  `https://jimicohen.com/meeting/api/twilio/sms` (POST). In Twilio's Voice Geo Permissions, switch on only the
  countries you mean to call: a minute to Kenya costs about $0.39, to Ethiopia about $0.49.
- **Texts and reminder calls through Telnyx** (for example the Telnyx account CallGROW uses). In the Telnyx portal:
  1. **API key**: Account, API Keys, create one for this site.
  2. **Number**: one that does both voice and SMS. Texting US numbers needs A2P 10DLC registration (local number) or
     toll-free verification, as with Twilio.
  3. **Messaging Profile**: Messaging, create a profile, set its inbound webhook to
     `https://jimicohen.com/meeting/api/telnyx/sms` (POST), and assign the number to it. Telnyx's own opt-out handling
     can stay on: the app still records STOP, STOPALL, UNSUBSCRIBE, CANCEL, END and QUIT (no more texts or calls),
     START, UNSTOP and YES (texts again), and answers HELP and INFO with "Treely: appointment reminder texts for
     meetings booked with ... Msg & data rates may apply. Reply STOP to opt out." When Telnyx has already answered a
     keyword itself (it marks the text), the app does not answer a second time. Each text the app
     sends names its own delivery report address (`https://jimicohen.com/meeting/api/telnyx/sms/status`), so nothing
     else is needed for delivery reports.
  4. **Outbound Voice Profile**: Voice, Outbound Voice Profiles, one that allows the countries you call (as with
     Twilio's Geo Permissions, allow only those).
  5. **TeXML Application**: Voice, Programmable Voice, TeXML Applications, create one with:
     - Voice method **POST**, Webhook URL `https://jimicohen.com/meeting/api/telnyx/voice/inbound`
     - Status callback `https://jimicohen.com/meeting/api/telnyx/voice/status`, method POST
     - Outbound: the Outbound Voice Profile from step 4
     Then assign the number to this application (Numbers, the number, Voice: this TeXML Application).
  6. **Public key**: Keys and Credentials, Public Key (44 characters ending in `=`). It is not a secret; it proves
     that a webhook really comes from Telnyx.
  7. Under Integrations, choose **Telnyx** on the switch, paste the API key, the number, the TeXML Application ID and
     the public key, and the Messaging Profile ID if texts should go out with it. The Account ID can stay empty: it is
     looked up from the API key (`GET /v2/user_profile`). Then send a test call. Texts stay switched off until the
     10DLC registration is approved: then switch on **Send texts through Telnyx** on the card (for Jimi's account,
     set `TELNYX_SMS_ENABLED=true`) and send a test text.

  For Jimi's account the same values can come from the environment instead: `TELNYX_API_KEY`, `TELNYX_TEXML_APP_ID`,
  `TELNYX_FROM_NUMBER`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID` and `TELNYX_SMS_ENABLED`. With
  `TELNYX_API_KEY` set, Telnyx is in use. The three addresses to enter in the Telnyx portal are:
  - TeXML Application, Webhook URL (POST): `https://jimicohen.com/meeting/api/telnyx/voice/inbound`
  - TeXML Application, Status callback (POST): `https://jimicohen.com/meeting/api/telnyx/voice/status`
  - Messaging Profile, inbound webhook (POST): `https://jimicohen.com/meeting/api/telnyx/sms`

  The inbound address answers people who call the number (a short message and the callback number, then the call
  ends). If one of our own reminder calls is answered there instead of at the address it was placed with, it gets
  the live reminder conversation. The status address logs each status and updates the call it names, found by our
  id, Telnyx's call id or the number called.

  Telnyx calls and texts go only to numbers in the US and Canada (+1 with a US or Canadian area code; 900 and 976
  premium numbers are refused). Anything else is skipped and the booking says why.

  Another account uses the same paths with its name: `https://treely.si/meeting/api/a/<name>/telnyx/voice/inbound`,
  `.../a/<name>/telnyx/voice/status` and `.../a/<name>/telnyx/sms` (the card shows the exact addresses). Every
  Telnyx webhook is checked against the account's public key (Ed25519 over the timestamp and the body, at most 5
  minutes old) and refused with 403 otherwise. Telnyx's signature does not cover the address, so the app also checks
  that a text or call names the account's own number, and that a call's webhooks name that call: one Telnyx account
  can serve several of ours without one ever acting for another.

  What differs from Twilio, all inside `server/lib/callLine.ts` and `server/lib/telnyx.ts` (the conversation in
  `voice.ts` is the same code for both): calls are placed with `POST /v2/texml/Accounts/{account_id}/Calls`; a live
  call is hung up or switched to the voicemail with `POST /v2/texml/Accounts/{account_id}/Calls/{call_id}`; `<Gather>`
  carries no `method` or `actionOnEmptyResult` (Telnyx uses the application's method, so it must be POST) and waits
  2 seconds after speech instead of "auto"; the default voice (Polly Joanna, Neural) and the other Polly Neural voices
  are spoken by the same name; Telnyx has no Google voices, so a Google voice is spoken as Polly Joanna, Neural, and a
  Polly "Generative" voice as the same voice, Neural. Replies to texts go out as new
  messages, because Telnyx's messaging webhooks take no reply. Someone who calls the Telnyx number hears that it only
  places automated reminders and the callback number, and the call ends.
- **Agreeing to texts on the booking form** (both services): the text reminder checkbox reads, word for word, "I agree
  to receive appointment reminder texts from Treely. Msg & data rates may apply. Reply STOP to opt out." It always
  starts unticked, also once a number is typed in, and only people who tick it are texted. The reminder call is a separate switch with the site's
  consent wording under it (Settings, Booking form); that switch still follows "Reminders on by default". The booking
  keeps the words agreed to and the time (`consent.text`, `consent.at`).
- **Reminder times.** New meeting types start with an email and a text 24 hours and 1 hour before, and the reminder
  call 5 minutes before. The texts go through whichever phone service is in use (Telnyx for Jimi's account once
  `TELNYX_API_KEY` is set) under the same rules as always: per meeting type, STOP lists and daily limits. A one-time
  move (`migrations/telnyx-text-times-v1`, run by the deploy's scheduled run for Jimi's account only) gives every
  meeting type whose only text to the guest was the old default (15 minutes before) the two new texts instead;
  meeting types with texts set up any other way keep them.
- **Callback number** (Settings, AI assistant): every reminder call names who it is for in its first sentence and
  ends with "To reach Jimi, call ...", the voicemail too, as the US rules for artificial voice calls require
  (47 CFR 64.1200(b)). It cannot be the number placing the calls (Twilio's or Telnyx's). Without one no reminder call is placed, and Home and
  Integrations say so; texts and emails carry on. Eco Champions calls give the same number.
- **Voice assistant**: an Anthropic API key. The default model is Claude Haiku 5.5 with thinking off: the quickest
  replies and the lowest cost. Claude Sonnet 5.5 words things more naturally and is a little slower and pricier;
  Claude Opus 5.5 is the slowest on a phone line. A reply slower than about 5 seconds gives way to the scripted one.
  Without a key the call uses a simpler scripted menu. The scheduled function moves a site still on
  `claude-opus-5-5` with no key ever saved to the new default, once (marker `migrations/assistant-model-v1`). The
  "most natural (premium)" generative voice costs about four times as much per spoken character.

## Short links and the Eco Champions brand

- **`jimicohen.com/meet`** opens one meeting with Jimi alone ("Meeting with Jimi"), in Jimi's own look. Its link
  preview says "Meet with Jimi".
  **`jimicohen.com/pod`** opens the Eco Champions conversation: Jimi and his co-hosts, only the times when they are
  all free, written into every host's calendar. `/meeting` keeps working as before, with the list of every meeting.
- What each link opens is chosen on the dashboard, under Event types, **Short links** (Home lists both under "Your
  links"). Set to "Nothing for now", a link says it is not open right now.
- **The brand.** A meeting's Basics tab has a Look section: Jimi's own look, or Eco Champions. A meeting in the Eco
  Champions look shows its name, logo, colours and fonts on its pages, and its emails, texts, reminder calls, Google
  Calendar event and calendar file speak for Eco Champions. Each booking remembers the look it was made in, so
  changing a meeting's look later never changes bookings already made. The Eco Champions look, logo and sender name
  are edited in Design ("Look for: Eco Champions"); replies to its emails still go to the site's reply-to address, and
  the consent wording is the site's own. Jimi's dashboard, his own pages and a co-host's private page stay in Jimi's
  look. The built-in logo files are never deleted; "Use the built-in logo" brings them back after an upload.
- **The one-time setup.** After the deploy that brings short links, the scheduled function (`cron.mts`) runs a setup
  once, within about two minutes: "Meeting" becomes "Meeting with Jimi" and `/meet` opens it (or the first active
  meeting with Jimi alone), and `/pod` opens a joint meeting whose name says Eco Champions or podcast, else a new
  unlisted "Eco Champions conversation" with Jimi and every co-host, 30 or 60 minutes. It only fills in what is
  missing, never edits the profile, the welcome text, the theme or a choice made since, and leaves a marker
  (`migrations/short-links-v1`) so it never runs again. Nothing a visitor or the dashboard does can start it. Locally,
  `POST /meeting/api/dev/one-time-moves` runs it, with the assistant model, open hours and time zone moves (the dev
  server only; production answers 404). Home says "Your short
  links are being set up" until it has run; if that stays longer than a few minutes, read the scheduled function's log
  for "the short link setup".
- **Link previews.** The title, description and picture of each link are part of its static page, so they change
  only with a deploy. `/pod` always previews as Eco Champions and `/meet` as Jimi, whatever meeting they open. The
  pictures are `public/brand/eco-champions/og.png` and `public/og/meet.png`; replacing one means a new file and a
  deploy. LinkedIn keeps a preview for about a week: after a change, run the link through LinkedIn's Post Inspector to
  refresh it. Slack refreshes by itself within about half an hour; iMessage keeps its own copy on each device.
- **Adding a short link name takes four edits**: `SHORT_LINK_NAMES` and `SHORT_LINKS` in `shared/shortLinks.ts`, the
  two blocks per name in `netlify.toml` (the redirect and the headers), and the jimicohen.com `_redirects` lines. A
  unit test ties the first three together; the fourth is on the jimicohen.com site. Names are lower case letters,
  digits and dashes, and the app's own paths (`meeting`, `brand`, `og`, `meet`, `pod`) cannot be used as a meeting's
  link.
- **The canonical header** that jimicohen.com adds to proxied pages is out of scope here: it names
  `/meeting/index.html` for every `/meeting/<slug>` page today, which is an existing jimicohen.com issue. The short
  pages are real files at their own address, so their header names `jimicohen.com/pod/` and `jimicohen.com/meet/`.
- **Older deploys after this release.** An older deploy does not know about brands: if it serves (a rollback, or an
  old permanent link), it shows and sends Eco Champions bookings in Jimi's look, and its site saves can race the
  current ones. Delete older deploys after this release, and never roll back past it.

## Accounts for everyone (treely.si)

Anyone can sign up at **https://treely.si/signup** and get booking pages of their own at `treely.si/<name>`. With the
code **TREEGEN** (any capitals) the page is free for good. Otherwise the plan is **$9 a month**, paid through Stripe.

**One tree for every meeting that is attended**, credited to the person who booked it. The point is to give guests a
reason to show up. This holds for every account, paid or free, and for Jimi's own. Jimi plants the trees through
Treegens himself, in batches; the app only counts them (see "Trees" below).

### How it is put together

| What | Where |
| --- | --- |
| The registry | `server/lib/accounts.ts`. In the root of the store: `accounts/<id>`, `slugs/<name>` and `emails/<sha256 of the lower case email>` point at an account, `platform/settings` (the free code, sign-ups on or off), `platform/secrets` (the Stripe keys, sealed), `stripe-customers/<id>` and `stripe-events/<id>`. |
| An account's own data | Everything under `t/<id>/` (`site`, `hosts`, `bookings/...`, exactly the keys of one site). The existing modules run unchanged per account through `prefixKV` (`server/lib/store.ts`), which can only ever name keys under that prefix. |
| Jimi's account | The default account: id `default`, name `jimi`, its data where it always was, unprefixed. Nothing moved. Its view of the store (`guardKV`) cannot read, write or list the registry or anyone's `t/` keys. |
| Which account a request is for | `server/api.ts`. The app sends `X-Meeting-Account: <name>` with every API call from an account's pages. No header means Jimi's account (jimicohen.com/meeting, /meet, /pod). Addresses that cannot carry a header (images, the calendar file, the CSV export, Google's connect page, Twilio's and Telnyx's webhooks) name the account in the path: `/meeting/api/a/<name>/...`. Twilio's and Telnyx's webhooks never go by a header, Google's callback goes by its signed state (it starts with `<name>~`), Stripe's events by Stripe's own data. An unknown name answers 404. |
| Per account | Links in emails, texts and invitations are built from `https://treely.si/<name>`. Keys for signing and sealing are derived per account (`server/lib/crypto.ts`), so a session, a manage link or a sealed key of one account is worthless for another. Each account has its own session cookie (`mtg_session_<id>`), so one browser can be signed in to several. |
| The front end | One app. `/` is the platform's front page (`src/platform/`: the deal, the reminder call, the price; no counter), `/signup`, `/signup/verify`, `/login`, and `/<name>/...` an account's pages, dashboard (`/<name>/admin`) and co-host links. `src/lib/mount.ts` reads which one from the address. The app's files stay under `/meeting/`. |
| Netlify | The last rule of `netlify.toml` serves the app's page for any other address (not forced, so files, the short pages and the API win), and `https://treely.si/` gets the front page. The alias rules for `/jimi` and `/ecochampions` stay in the generated `_redirects`. Pages outside `/meeting` get the same Content Security Policy from a meta tag in `index.html`; an account's dashboard refuses to show inside a frame itself. |
| Scheduled work | `runPlatformScheduled` (`server/cron.ts`): Jimi's account first (with the one-time moves, his alone), then the other accounts in turns within the same 25 seconds. A stored cursor (`platform/cron-cursor`) makes the accounts a run did not reach go first next time. Switched off accounts, and accounts that have not proven their email, are skipped, and so are accounts Jimi has not approved. |

**Signing up** asks for a name, an email, a password, the page's name (3 to 30 lower case letters, numbers and
hyphens, checked live; reserved names such as `meeting`, `meet`, `pod`, `jimi`, `jimicohen`, `default`, `ecochampions`, `admin`, `api`,
`signup`, `login` and the site's own folders can never be taken) and an optional code. The account starts from the
same starter data Jimi's did, with the owner's name, email and the device's time zone. The browser is signed in at
once, and a link goes to the email; the account's public pages open only after that link is opened (it works once,
for 48 hours, and only a keyed hash of it is stored). A sign-up that has not proven its email after 7 days (and never
had billing) gives up its name and its email to the next person who signs up with either; its record and data are
removed then. Sign-ups are limited to 5 an hour per visitor and 100 an hour in all. The platform's own email (the
sign-up link) goes out only through Jimi's Resend, never through his Gmail: without a Resend key and a verified sender
on Jimi's account the page says that sign-ups open soon, and nothing is created.

**Jimi approves every free account.** TREEGEN is public, so a free account could otherwise use bookings on its page
to have Jimi's sender email anyone with text it wrote. Each account has an approval: `pending`, `approved` or
`rejected` (an account record without one counts as pending unless its plan is active). A new free account starts
pending: its public pages show "This page is waiting for approval", it borrows nothing from the platform (no Resend
sender, no Google app), and the scheduled run skips it. Its dashboard works, with the banner "Your account is waiting
for approval. We'll email you when it's live." Once it proves its email, Jimi gets one email at his notices address
("New Treely sign-up waiting: <name> (treely.si/<name>)", with a link to the Platform page). A paid plan approves
itself when Stripe says it is paid; those owners never see the banner and Jimi is not asked. Jimi's own account is
always approved. On the Platform page, **Waiting for approval** at the top lists each free sign-up with a preview of
what it put on its page, and **Approve** and **Reject**. Approve opens the page and emails the owner once ("Your Treely
page is live"); Reject closes the account like switching it off, and a later payment never undoes it. The accounts list
shows each approval with a way to change it. Only Jimi's session can change an approval. Mail about approvals goes
out through Jimi's Resend only, at most 30 an hour of each kind.

**Plans.** `free_code`, `pending` (signed up, not paid yet), `active`, `past_due` and `canceled`. A paid month
(Stripe's `invoice.paid`) keeps the plan running and adds no trees. A failed payment keeps the
pages open for 7 days. A `pending` or `canceled` plan, a payment more than 7 days late, an unconfirmed email or an
account switched off closes the public pages with a plain sentence; the dashboard stays open so the owner can put it
right (its Plan page has "Start my plan" and "Manage billing"). Jimi's account is never billed. "Start my plan"
pressed twice on one day opens the same Checkout (a Stripe idempotency key), and a plan whose payment failed is put
right under "Manage billing", never with a second Checkout.

**Email for accounts** goes out through Jimi's Resend, from his verified sender address, with the account owner's
name as the sender name and their email as the reply-to, unless the account connects its own Gmail. Only an account
that has proven its email, is approved and is not switched off borrows Jimi's Resend and Google app; the dashboard's test email
then goes only to the address the account signed up with. The accounts also
use Jimi's Google app (one OAuth client for everyone). Twilio, Telnyx and Anthropic keys are each account's own: the
environment's keys are never lent to an account.

### Trees

`server/lib/trees.ts`. The wording people read is in `shared/trees.ts`.

- **The rule.** A booking counts as attended when it is confirmed (not cancelled), its end is at least 24 hours ago,
  and the host has not marked it a no-show (Bookings, open one, **Mark as a no-show**). So the host has a day to say
  that the guest did not come. Marking a no-show later takes the tree back; clearing one later gives it.
- **Once per booking.** The booking carries the marker (`booking.tree`), written with compare-and-swap. The account's
  tally is `trees/state` in the account's own part of the store: the total, a count per calendar month, and the last
  few hundred change ids, so a change applied twice counts once. A change that is interrupted half way is finished by
  the next scheduled run.
- **The scheduled run** does the counting (every 2 minutes, `countAttendedTrees`). It reads one small record per
  account, and the booking index only when a meeting can be due.
- **No back-counting.** The first scheduled run after this went live stores a start marker (`startAt` in
  `trees/state`). Meetings that ended before it never count. An account that signs up later starts at its first run.
- **Where it shows.** The guest: a line on the confirmation page, in the confirmation email, in reminder emails, in
  reminder texts when the text has room for it ("Show up, plant a tree."), and at the start of the reminder call; once the tree is counted, the booking's own page says "A tree was
  planted for this meeting. Thank you for showing up." The host: Home and the Plan page, and two timeline lines on the
  booking. Jimi: the Platform page, with the total to plant and a column per account.
- **The old plan** added 90 trees to an account for every paid invoice. That stopped. What it had pledged stays on the
  account record (`trees`, `treeMonths`, `paidInvoices`), is never added to, and the Platform page names it apart
  ("Before this, paid months pledged ...") while it is above zero.

### The reminder call

A new meeting type (and a new account's starter meetings) starts with these reminders: an email 24 hours and 1 hour
before, a text 15 minutes before, and **the AI assistant's call 5 minutes before** (`defaultReminders` in
`shared/defaults.ts`). Meeting types that were saved before keep the rules they have. The call is due exactly 5
minutes before the start and is placed by the first scheduled run after that, so the phone rings between 5 and 3
minutes before; a job that comes up once the meeting has begun is dropped. It only rings for a guest who gave a number
and agreed to the call, inside calling hours on the guest's clock (outside them it moves to when they open, or to the
last calling hour before), and only when the account has connected a phone line (Twilio or Telnyx) and has a callback number.

### The Platform page

Only on Jimi's dashboard: **Platform**, at `https://jimicohen.com/meeting/admin/platform`. It holds the Stripe secret
key, the webhook signing secret and an optional price id (stored encrypted like the other keys, never shown again),
the free code (on or off, and its text), whether sign-ups are open, the trees to plant (the total of every account and
Jimi's own, and this month's), and every account (name,
address, email, plan, created, trees) with **Switch off** and **Switch on**. It also shows the webhook address to
give Stripe.

### Setting up Stripe (Jimi)

1. Create a Stripe account. Start in test mode if you like (keys `sk_test_...`), then repeat with live keys.
2. The price: either do nothing (plans are then $9.00 USD a month, made by the app), or create a product with a
   recurring monthly price of $9 and copy its price id (`price_...`).
3. In Stripe, Developers, Webhooks, **Add endpoint**:
   `https://jimicohen-meeting.netlify.app/meeting/api/stripe/webhook`
   (the app's own address, which works whatever the domains do; the Platform page shows it too), with these five
   events: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`,
   `invoice.paid`, `invoice.payment_failed`. Copy its signing secret (`whsec_...`).
4. In Stripe, Settings, Billing, **Customer portal**: switch it on, and allow updating the card and cancelling.
5. On the Platform page, paste the secret key, the signing secret and (if you made one) the price id, and save.
   Never put them in chat or in this repository. `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PRICE_ID`
   in the environment would win over the page, but are not needed.

### Google for accounts

- Add a second redirect URI to the Google OAuth client: `https://treely.si/meeting/api/google/callback`. Every account
  comes back there (the account is in the state), next to Jimi's own `https://jimicohen.com/meeting/api/google/callback`.
- **Before strangers connect calendars, Google must verify the consent screen** (Google Auth Platform, Verification
  centre). Until then everyone sees "Google hasn't verified this app", and the app can be used by at most 100 Google
  accounts in all, every connected account counting, Jimi's and his co-hosts' included.
- **Gmail sending is a restricted scope**: allowing it for strangers needs Google's security assessment. Accounts
  should rely on the platform's email (above), which needs nothing from them.

### Environment

| Name | Purpose |
| --- | --- |
| `PLATFORM_BASE_URL` | Where accounts' pages live. Default `https://treely.si`. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID` | Optional; normally pasted on the Platform page. |

### Locally

The dev server plays treely.si on its own address: `http://localhost:8788/` is the front page and
`http://localhost:8788/<name>` an account. Stripe is a local stand-in: Checkout and the customer portal are pages of
the dev server (`/__stripe/checkout/<id>`, `/__stripe/portal/<id>`), and paying or cancelling there posts the events
Stripe would send, signed with the webhook secret saved on the Platform page, to the real webhook route.
`POST /__stripe/renew { "customer": "cus_...", "failed": false }` plays a month going by.

## Working on it locally

```bash
npm install
npm run build         # front end into dist/meeting
npm run dev           # http://localhost:8788/meeting with mocked providers and file storage in .data/
npm run typecheck
npm test              # unit tests (vitest)
npm run test:e2e      # browser tests against the local server (needs Playwright with Chromium)
```

The local server uses in-process stand-ins for Google, Twilio, Telnyx, Resend and Anthropic and records everything they
would have sent. The first-run setup code locally is `dev-setup-code`.

## Deploying

```bash
npm run build
netlify deploy --prod --no-build --dir dist --functions netlify/functions --site 09d1ead9-b759-4787-98d9-56efba3a2c31
```

After a deploy, `GET https://jimicohen.com/meeting/api/health` should answer `{"ok":true,"storage":"ok"}`.

`--dir dist` publishes the short pages too (`dist/meet/`, `dist/pod/`). The first time short links go live, check in
this order:

1. `npm run build`: `dist/meet/index.html` and `dist/pod/index.html` exist. Take the copy of the `hosts` blob (see
   "Rolling back with more than one account" above), then deploy with the command above.
2. Within about two minutes the dashboard's Home shows both links under "Your links" (the one-time setup ran).
3. On the app's own address: `curl -sI https://jimicohen-meeting.netlify.app/pod/` answers 200 with
   `frame-ancestors 'none'` and `X-Frame-Options: DENY`; `curl -s https://jimicohen-meeting.netlify.app/pod/ | grep -E 'og:|<title>'`
   shows the Eco Champions preview; the same for `/meet/` with Jimi's; `/meeting/brand/eco-champions/og.png` and
   `/meeting/api/assets/builtin_eco_champions_email` answer 200 `image/png`.
4. Add the short link lines to the jimicohen.com `_redirects` file (above) and deploy that site.
5. On jimicohen.com: `/pod` and `/pod/` answer 200 with `X-Frame-Options: DENY`, `/Pod` and `/POD` answer 301 to
   `/pod`, the same for `/meet`, and `curl -s https://jimicohen.com/pod | grep og:` shows the preview.
6. Run both links through LinkedIn's Post Inspector, and paste them into Slack and iMessage.
7. On a phone, book a test meeting on `/pod` with a co-host's calendar connected: the email logo shows in Gmail and
   Apple Mail. Cancel it from the email.
8. `GET https://jimicohen.com/meeting/api/health` as above.

**Every deploy of this site uses the live data.** Netlify Blobs belong to the site, not to a deploy: draft deploys
(`netlify deploy` without `--prod`), deploy previews and the permanent link of every earlier deploy read and write
the same bookings, and send real emails, texts and calls. Try changes with `npm run dev`, never on a draft deploy.
Inside the functions the deploy context cannot tell them apart either (a CLI production deploy reports itself as
`deploy-preview`), so the app does not try to.
