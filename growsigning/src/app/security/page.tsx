import { PHONE_WHY } from '@/lib/signup';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { PublicNav, PublicFooter } from '@/components/Public';
import { publicFacts, abuseFacts } from '@/app/help/facts';
import { CLOSING_REMINDER_DAYS, DELETED_WITH_ACCOUNT, KEPT_AFTER_DELETION, LANGUAGE_NOTE } from '@/lib/policy';
import { WHO_CAN_SEE, WHO_CARRIES, WHO_CARRIES_TEXTS, NO_BAA_TITLE, NO_BAA_TEXT, NO_BAA_FIRST, NO_BAA_AFTER } from '@/lib/policy';
import { signInProviders, PROVIDER_NAMES } from '@/lib/signin';
import { ssoOffered, ssoHours } from '@/lib/orgsso';
import { CHECK_PROVES, CHECK_LIMITS, smsProvider } from '@/lib/checks';
import { CALL_PROVES, voiceProvider, whatsappProvider } from '@/lib/channels';
import { SIGNER_CODE_DIGITS, SIGNER_CODE_MINUTES, SIGNER_CODE_TRIES, SIGNER_CODES_PER_HOUR } from '@/lib/policy';
import { SESSION_DAYS, SESSION_MAX_DAYS, sessionWords, HAND_OVER_TRIES } from '@/lib/policy';
import { TWO_STEP_TRIES, TWO_STEP_PAUSE_MINUTES, TWO_STEP_REMEMBER_DAYS, TWO_STEP_RECOVERY_CODES, TWO_STEP_EMAIL_RESET_DAYS, TWO_STEP_API_KEYS, TWO_STEP_EMAIL_RESET_RISK } from '@/lib/policy';
import { MAIL_COPY_DAYS } from '@/lib/policy';
import { pwnedUrl, PWNED_TIMEOUT_MS, PASSWORD_RULE_MAX, IDLE_MIN_MINUTES, IDLE_MAX_MINUTES } from '@/lib/signinrules';
import { IN_PERSON_LOCK, IN_PERSON_LIMITS } from '@/lib/phone';
import { QR_SHOW_SECONDS } from '@/lib/qrlink';
import { WhereYourDataIs } from './DataPlace';
import { WhatItConnectsTo } from './Outside';
import { BY_SENDER_LINE } from '@/lib/bysender';
import { encryptedFilesPoint, notEncryptedPoint } from '@/lib/storedfiles';
import { DatabaseLists } from './dblists';
import { CHAIN_TRUTH, WHO_WHEN_WHERE } from '@/lib/evidence';
import { sealSet, timeStampSet, cscSettings, SEAL_TRUTH, SEAL_TIME, SEAL_TRUST, SEAL_LIMITS, SEAL_CLOUD, TIME_STAMP_ONLY } from '@/lib/seal';
import { DEVICE_COOKIE_WORDS } from '@/lib/witness';
import { referralOfferOn, REFERRAL_COOKIE_WORDS } from '@/lib/referral';
import { chatPrivacyPoint } from '@/lib/chatprovider';
import { readPossible, READ_SENT, READ_KEPT } from '@/lib/aiassist';
import { mailTlsPoint } from '@/lib/mailtls';
// Every certification a buyer may ask about, and the one sentence about each (src/lib/claims.ts).
import { claimsSummary, noneHeld, CLAIMS_PAGE } from '@/lib/claims';

export const metadata = { title: 'Security and trust', description: 'What GrowSigning does to protect signers, senders and documents, in plain words. And what it does not do.' };

// The daily limits and the number of reports that pause an account are settings. Read them when the page is asked
// for, not when the site is built.
export const dynamic = 'force-dynamic';

// Every statement on this page describes behaviour that exists in the code today. Before adding a line, find the
// code that makes it true. If you cannot, it does not belong here.

const Point = ({ title, children }: { title: string; children: ReactNode }) => (
  <li><b>{title}</b><span>{children}</span></li>
);

const Block = ({ id, title, lead, not, children }: { id: string; title: string; lead?: string; not?: boolean; children: ReactNode }) => (
  <section className={`card pub-trust${not ? ' not' : ''}`} id={id} aria-labelledby={`${id}-h`}>
    <h2 id={`${id}-h`}>{title}</h2>
    {lead && <p className="muted">{lead}</p>}
    <ul className={`pub-points${not ? ' not' : ''}`}>{children}</ul>
  </section>
);

export default function Security() {
  const { closeGraceDays } = publicFacts();
  const abuse = abuseFacts();
  // Google and Microsoft, when the operator of this server has switched them on. Empty when not, and then nothing
  // on this page speaks of them.
  const signIn = signInProviders().map((p) => PROVIDER_NAMES[p]).join(' or ');
  // Whether the operator of this server has switched text messages on. When not, the page says so and offers none.
  const textsOn = !!smsProvider();
  // Whether this server encrypts the files it stores (FILE_ENCRYPTION_KEY). The sentences are in src/lib/storedfiles.ts.
  const encrypted = encryptedFilesPoint();
  const notEncrypted = notEncryptedPoint();
  // Whether the operator of this server has set a seal key (src/server/seal.ts). When not, nothing here speaks of one.
  const sealed = sealSet();
  // Whether the seal is made by a cloud signing service (SEAL_CSC_*, src/server/sealcsc.ts), and whether a completed
  // PDF without a seal still gets a time stamp over the whole file (TSA_URL, src/server/finalpipe.ts).
  const sealCloud = sealed && cscSettings().complete;
  const stampOnly = !sealed && timeStampSet();
  // Whether an email leaves this server only over an encrypted connection (SMTP_REQUIRE_TLS), and what that does not cover.
  const mailTls = mailTlsPoint();
  return (
    <div className="pub">
      <PublicNav />
      <main id="main" className="wrap pub-page">
        <header className="pub-top">
          <h1 className="pub-h1">Security and trust</h1>
          <p className="pub-lead">This page says what the software does today, in plain words. It also says what it does not do. If something is not written here, do not assume it.</p>
          <nav className="pub-toc" aria-label="On this page">
            <a href="#signers">For people who sign</a>
            <a href="#scams">Keeping scams out</a>
            <a href="#proof">Proof you can check</a>
            <a href="#your-documents">Your documents stay yours</a>
            <a href="#who">Who can see your documents</a>
            <a href="#privacy">Privacy and AI</a>
            <a href="#data">Where your data is</a>
            <a href="#outside">What this server connects to</a>
            <a href="#access">Accounts and access</a>
            <a href="#not">What this is not</a>
          </nav>
        </header>

        <Block id="signers" title="For people who sign">
          <Point title="You never need an account or a password.">The link in your email is all you need. Nobody is asked to register, log in or start a trial in order to sign.</Point>
          <Point title="You are never sent marketing.">We email signers only about documents they are part of: the request, reminders, changes and the completed copy. You can switch off reminders for a document with one click.</Point>
          <Point title="Your link does not wear out.">It works for as long as the document is open, however many times you open it. There is no limit on clicks. If a deadline passes, the sender can reopen the document and the same link works again.</Point>
          <Point title="You can check that an email is real.">Signing requests, reminders and completion emails carry a security code. Type it in at <Link href="/check">Check an email</Link> and we tell you which address sent it and under what name. You can report the email there too, without opening the document. The check never hands out the link to the document: you open it from the email itself. The sender is not shown the security code of the people they send to.</Point>
          <Point title="You always know who is asking.">Each request names the sender and their email address, and a reply goes straight to that person.</Point>
          <Point title="You get your copy, also later.">Everyone on a document gets the completed PDF. <Link href="/help#find-documents">Find my documents</Link> sends the link again to the same inbox, for as long as the sender keeps their account. A sender who deletes a completed document only takes it out of their own lists: your link and your copy stay.</Point>
          <Point title="Extra protection when the sender wants it.">A sender can put an access code of at least {abuse.codeMin} characters on a document. They give it to you themselves. It is never in our email. After {abuse.codeTries} wrong tries the code is frozen, so it cannot be guessed, until the sender sets a new one.</Point>
          {/* What a sender can ask for before a document opens, and what each of them shows about the person. The
              sentences come from src/lib/checks.ts, where the server reads its rules too. A code by text message is
              only spoken of as something you can get here when this server's operator has switched text messages on. */}
          <Point title="A one-time code, when the sender asks for one.">Before the document opens we can send a {SIGNER_CODE_DIGITS}-digit code {textsOn ? 'to your email address, or by text message to a mobile number the sender typed for you' : 'to your email address'}, and you type it in. It is sent only when you press the button, works for {SIGNER_CODE_MINUTES} minutes and for {SIGNER_CODE_TRIES} tries, and the screen shows the address or number with most of it hidden. Until the code is typed, the page shows nothing of the document: not its name, not the message, not who else is on it. If the code never comes, or the number is not yours, a button on the same screen tells the sender, who is the only one who can change it.{textsOn ? '' : ' A code by text message exists in the software, but the operator of this server has not switched text messages on, so nobody is offered it here.'}</Point>
          <Point title="What each check proves, and what it does not.">
            {CHECK_PROVES.map((p) => <span key={p.key} className="pub-proof"><b>{p.title}.</b> {p.text} </span>)}
            {/* Only where this server can call (src/server/voice.ts): "Call me with the code" on the code screen. */}
            {!!voiceProvider() && <span className="pub-proof"><b>A one-time code by phone call.</b> {CALL_PROVES} </span>}
            <span className="pub-proof">{CHECK_LIMITS}</span>
          </Point>
          {!!whatsappProvider() && <Point title="The link by WhatsApp, only when the person agreed.">A sender can have us send the signing link by WhatsApp as well as by email, only after ticking that the person agreed to it, which is written to the audit trail. The message names the sender and says how to stop: a reply STOP ends WhatsApp messages to that number from the account whose message it answers, and not from anyone else. The sender sees &ldquo;Sent&rdquo; when WhatsApp took the message and &ldquo;Delivered to the phone&rdquo; when WhatsApp says so. We never show that a message was read, because that proves nothing about who read it. The finished document is never sent by WhatsApp: only a link to it.</Point>}
          {/* A person with no address, whose link the sender passed on (src/lib/bysender.ts): the record says so. */}
          <Point title="A link the sender passed on themselves.">A sender can put someone on a document with a name and no email address, and send them the link by WhatsApp, text message or chat. We never write to that person. The certificate says &quot;{BY_SENDER_LINE}&quot; for them, which shows less than our email does: not how the link travelled, and not who opened it.</Point>
        </Block>

        <Block id="scams" title="Keeping scams out" lead="E-signature services get abused to send fake invoices. These checks are made where a sender starts something that emails a person (a first send, a correction to a document that is out, a reminder, reopening, a bulk send, a public form, a team invitation) and again where the email to the next person in a signing order is written.">
          <Point title="Every account has a phone number, and one mailbox has one account.">{PHONE_WHY} It is asked for when an account is made, kept in international form, and one number belongs to one account. We send no text to check it. Only its owner and the people who run GrowSigning can see it: nobody else on a team, and nobody a document is sent to. It is in its owner&apos;s own export, it is deleted with the account, and where this server encrypts its database it is among the encrypted values. A new account cannot be made with a + in its email address, and addresses that reach the same mailbox count as one. Neither rule touches the people who sign: a document can be sent to any address.</Point>
          <Point title="Senders confirm their email address first.">An account cannot send anything, invite anyone, add a webhook or create an API key until its address is confirmed, with the 6-digit code from our email typed in the browser that signed up, or with the button in that email. A login gets 10 wrong codes in all, and so does an email address within 30 days, however many logins are made with it; after that only the button confirms it. The button works in the browser that signed up. Anywhere else it asks for the password of the login, so the owner of a mailbox cannot confirm a login that someone else made in their name by clicking a link out of habit.</Point>
          <Point title="New accounts have a daily limit.">An account that has not paid for anything can send to {abuse.firstWeekDaily} people a day in its first week and to {abuse.unpaidDaily} a day after that. Everyone a sender newly emails counts, however they are reached. A public form has the same limit of its own, counted for that form alone, so strangers filling in a form never use up what its owner may send. A team can invite {abuse.invitesPerDay} people a day. Paying does not lift the limit at once: it goes when a payment is {abuse.paidTrustDays} days old and was not refunded or disputed. A person on our team can lift it sooner.</Point>
          <Point title="Fake payment notices are stopped.">Until that same day an account cannot send something that reads like a payment notice from a well-known brand with a phone number to call, and cannot send or invite under a name that reads like such a brand. We read what the emails print: the subject, the message, notes to recipients, document names, what the sender wrote on the pages, the reason for voiding, the names the email goes out under and the name of a public form, which its page shows to anyone with the link, also when a brand is glued to another word or spelled with look-alike letters. It is a filter for the common trick, not a guarantee: a scam worded another way passes it, which is what reports are for. A refusal says which words set it off, and a person can clear a genuine sender.</Point>
          <Point title="Every request can be reported.">Each signing email has a report link that needs only its security code, and the signing page has one too. The code still works for a report after the sender has deleted the document. Reports go to a person.</Point>
          <Point title="Enough reports pause the sender.">When {abuse.reportsToPause} different recipients report one account, it is paused until a person has reviewed it. Nothing its senders start is emailed to anyone meanwhile: no new documents, no new or changed recipients, no reminders, no reopening, no invitations and no email about a change, and people further down a signing order are asked only once the pause is lifted. What recipients do themselves still works and is confirmed to them: people who already have a document can sign it, decline it and get their copy. The account keeps access to its own documents. A report from a visitor of a public form reaches a person but does not count towards the pause, because a form takes whatever name and address is typed into it.</Point>
          <Point title="We never ask for money or passwords by email.">Not for a password, not for a card number, not for a payment. An email that does is not from us. <Link href="/help#unexpected">Report it</Link>.</Point>
        </Block>

        <Block id="proof" title="Proof you can check">
          <Point title="What the audit trail records, and what it does not.">Written down, with the time in UTC and the internet address it came from (the browser is kept beside it): sending; what became of each email to a person at the mail server; the first time each person opens the document, and later visits at most once a day for each person; agreeing to sign electronically, with the wording; the time zone each person&apos;s device reports, which decides the date printed for them (the first time, and again at Finish if it changed); signing, approving and declining; corrections, reminders, reassignments, questions, reports and disputes (the line of a dispute carries no internet address or browser: the sender reads it, so those are kept for the people who run GrowSigning only); the completed copy handed to the mail server for each person, and the first time each person opens or downloads it. Not written down: whether an email was opened in the mailbox, how long someone looked at a page, more than one later visit a day, how a signature was made (typed, drawn or uploaded), and anything done with a copy after it was downloaded. The certificate is sealed when everyone has finished, so what happens after that is in the envelope&apos;s live audit trail, not in the PDF.</Point>
          <Point title="The audit trail is hash chained, and what that does not stop.">{CHAIN_TRUTH}</Point>
          <Point title="Completed documents end with a signing record.">A document everyone has finished ends with a signing record, headed Certificate of Completion, with the full audit trail. A voided, declined or expired one has none, and its copies say so on the first page and across every page. On the signing record, read the names, times and places for what they are. {WHO_WHEN_WHERE} <Link href="/security/certificate">How to read a GrowSigning signing record</Link> goes through every line. For every signer it says how they were checked before the document opened: a one-time code with the masked address or number it went to and the time it was typed in, an access code, or &ldquo;Link sent by email only&rdquo; when there was no check, so nobody reads more into it than happened.</Point>
          <Point title="Anyone can verify a signed PDF.">Drop the file on <Link href="/verify">Verify a document</Link>. We compare its SHA-256 fingerprint with the one recorded when signing finished. One changed byte and it no longer matches. A match shows that the file is unchanged since then, not who was behind each signature. No account is needed, and the file is not kept. When a sender deletes their account, the fingerprint of each completed document is kept for one more year with its envelope ID and its day, so the check can still say that the file was completed here and has been deleted since. A printed copy can be looked up by the envelope ID at the foot of each page.</Point>
          {sealed && <Point title="A digital seal inside each completed PDF.">{SEAL_TRUTH} {sealCloud && <>{SEAL_CLOUD} </>}{SEAL_TIME} {SEAL_TRUST} {SEAL_LIMITS} <Link href="/verify">Verify a document</Link> checks the seal of a file too, and <Link href="/security/certificate#seal">How to read a GrowSigning signing record</Link> says what its line on the certificate means.</Point>}
          {stampOnly && <Point title="A time stamp over each completed PDF.">{TIME_STAMP_ONLY}</Point>}
        </Block>

        <Block id="your-documents" title="Your documents stay yours">
          <Point title="Export everything, free, at any time.">For owners and admins, under Settings, Records and data: one ZIP file with every signed PDF and its full record for disputes, every document and the full history of each, templates, contacts, groups and settings, in an open, published format. It is free on every plan and keeps working after you cancel.</Point>
          <Point title="Stopping payment never costs you your documents.">Cancelling, a failed payment or moving to the free plan deletes nothing and locks nothing. A paused account can still open, download and export everything.</Point>
          <Point title={`Closing an account can be undone for ${closeGraceDays} days.`}>Nothing is deleted during that time, and signing in again brings the account straight back. While it is closing nothing new starts in it: nothing is sent, nobody joins, and its API keys are off. {CLOSING_REMINDER_DAYS} days before the end the owner is emailed the date, how to keep the account and how to export everything first.</Point>
          <Point title="Deleted means deleted.">When an account is deleted, at once or after the {closeGraceDays} days, this goes for good. {DELETED_WITH_ACCOUNT.join(' ')} What is deleted is overwritten in the database file, so it cannot be read back from it; a copy of the disk or a backup made before the deletion keeps it until that copy is gone (see Backups under &ldquo;Where your data is&rdquo;).</Point>
          <Point title="What stays after a deletion, and why.">{KEPT_AFTER_DELETION.join(' ')}</Point>
          <Point title="A team does not lose documents when someone leaves.">What they sent (envelopes, drafts, templates and bulk sends) passes to a member an admin chooses, each envelope&apos;s audit trail says who handed it to whom, and the owner can hand the account to someone else. The person who was removed keeps their login and gets a workspace of their own.</Point>
          <Point title="Templates are shared, not up for grabs.">Everyone on a team can use a template unless it is set to admins only or to chosen members, and then nobody else sees it at all. Only the person it belongs to and the admins can change it, unless they let chosen members or the team change it as well, and only they can delete it or change who may. A template can lock its wording, so whoever may not change it can fill in names and addresses but cannot send an altered version. Members see their own envelopes, folders and bulk sends, and admins see all of them.</Point>
          <Point title="A signing link opens the document for whoever holds it.">So do the sender&apos;s login and the logins of the owner and admins of the sender&apos;s account. The whole list, with what the people who run this server can see, is under <a href="#who">Who can see your documents</a>. A recipient cannot open a document before their turn. On a public form, typing someone else&apos;s email address never opens their document: an unfinished one is only given back to the browser that started it.</Point>
          {encrypted && <Point title={encrypted.title}>{encrypted.text}</Point>}
          {mailTls && !mailTls.not && <Point title={mailTls.title}>{mailTls.text}</Point>}
          <Point title="A QR code is the link.">The app can show a signing link or the link of a public form as a QR code. The code is drawn in your browser from the link, by our own code: the link is not sent to another service to be turned into a picture. Whoever scans the code, or a photo of it, holds the link. A code for one person&apos;s signing link is taken off the screen again after {QR_SHOW_SECONDS / 60} minutes. A code can do no more than its link: once an address is corrected the old code no longer opens the document, a voided envelope cannot be signed from it, and the code of a paused or deleted form opens a page that says the form is not available.</Point>
        </Block>

        {/* Every sentence of this block is kept in src/lib/policy.ts (WHO_CAN_SEE), with the code that makes it true. */}
        <Block id="who" title="Who can see your documents" lead="In one list, so nobody has to guess. A signing link is the key to its document: read the first line before you forward one.">
          {WHO_CAN_SEE.map((w) => <Point key={w.who} title={w.who}>{w.what}{textsOn && w.who === WHO_CARRIES ? WHO_CARRIES_TEXTS : ''}</Point>)}
        </Block>

        <Block id="privacy" title="Privacy and AI">
          {/* AI help when sending and signing reads documents only where an account's admin allows it (src/server/aiassist.ts). */}
          {readPossible()
            ? <Point title="Documents go to an AI service only where an account's admin allows it.">{READ_SENT} {READ_KEPT} It goes to the same service as the help chat, listed under &ldquo;Where your data is&rdquo; below, under the same rules for what it may keep. We do not use documents to train an AI ourselves.</Point>
            : <Point title="Your documents are not sent to any AI system.">Nothing you upload or sign is passed to an AI service, and nothing is used to train one.</Point>}
          {/* The help chat, from the same settings the server answers from (src/lib/chatprovider.ts). */}
          <Point title={chatPrivacyPoint().title}>{chatPrivacyPoint().text}</Point>
          <Point title="Search stays inside your account.">The text of PDFs you upload is indexed so you can search your own envelopes. Files that signers attach are not indexed.{encrypted ? ' On this server that text is kept encrypted with the same key as the files, and a search opens it only for the account that is searching.' : ''}</Point>
          <Point title="A file you verify is not stored.">The verify page works out the fingerprint of the file and discards it. In the result, signers&apos; email addresses are partly hidden.</Point>
          {/* src/server/witness.ts beforeFinish and witnessDone make this true. */}
          <Point title="One cookie, only where a signature has a witness.">{DEVICE_COOKIE_WORDS}</Point>
          {/* src/server/referrals.ts lookAtCode, noteDevice and referralsTick make this true. Only where the invite offer is on. */}
          {referralOfferOn(process.env) && <Point title="Two cookies for Invite a friend.">{REFERRAL_COOKIE_WORDS}</Point>}
        </Block>

        {/* Where the server is and who else handles data, read from the settings this server runs on. */}
        <WhereYourDataIs />
        <WhatItConnectsTo />

        <Block id="access" title="Accounts and access">
          <Point title="Passwords are never stored as written.">Only a salted scrypt hash is kept, made with the stronger settings OWASP lists (N=2^15, r=8, p=3), and an older hash is replaced the next time its owner signs in. Password reset links work once and for one hour, and team invitations for 14 days. Where the files are encrypted, the links in our stored copies of emails, the signing links and the invitations are kept encrypted too, and the server finds each by a fingerprint, so a copy of the database holds no link that works. Sign-in counts wrong passwords, and a browser you signed in on before is not held up by wrong passwords someone else sends for your address. Those counts are kept in memory, so a restart of the server starts them again.</Point>
          <Point title="Files from others are read with limits.">Every PDF that reaches us from outside, an upload by a sender or a signer, a paper scan, an import or a file dropped on Verify, is first opened apart from the rest of the service, by the same PDF library the service then uses, with limits on memory, time, how much it unpacks to and how many parts it is built from. A file over them is refused in plain words before the service itself opens it. One account, or one connection where nobody signs in, has at most two files being read at a time, so one sender cannot keep everyone else's uploads waiting. That makes it much harder for one crafted file to slow the service down, but not impossible: a file under the limits is still read by the service itself, which can hold it up for a second or so, and many senders at once can fill the queue, which then answers to try again in a minute. A signer can upload a file only where the document asks them for one. Pages are sent with Strict-Transport-Security, rules that forbid plugins, and a content security policy that lets a page load scripts only from this site and lets those scripts send requests (fetch, XHR, WebSocket) only to this site. It does not limit where pictures, styles, fonts or frames are loaded from or where a form is sent, and it still allows scripts written into a page itself, so it does not stop every kind of injected script; a stricter policy is not done yet.</Point>
          {/* The leaked-password check (src/server/pwned.ts): said only while this server has it on. */}
          {pwnedUrl(process.env) && <Point title="A new password that has appeared in a data leak is refused.">When you choose a password, the first 5 characters of its SHA-1 fingerprint are sent to the Pwned Passwords list, which answers with every fingerprint it knows that starts that way. The comparison happens on our server, so the password, its whole fingerprint and your address never leave it. If the list does not answer within {PWNED_TIMEOUT_MS / 1000} seconds, the password is allowed and nothing says it was checked.</Point>}
          <Point title="A team can set its own sign-in rules.">Owners and admins can ask for a longer password (up to {PASSWORD_RULE_MAX} characters), sign out a browser after {IDLE_MIN_MINUTES} to {IDLE_MAX_MINUTES} minutes of no use, and allow one session at a time. There are no passwords that expire and no rules about capitals or digits, because NIST SP 800-63B advises against both.</Point>
          {signIn && <Point title={`With ${signIn}, you are known by the id they have for you, never by an email address alone.`}>When you sign in with {signIn} we check their signed answer ourselves and recognise you by the id it carries for you. An email address in that answer opens a login that already exists only when {signIn} itself confirms to us that the address is yours. Otherwise you sign in with your password once and connect it under Settings, and the owner of a login is emailed whenever a new way to sign in is connected to it.</Point>}
          <Point title="API keys and login sessions are stored as fingerprints.">An API key is shown once, when you create it. After that we only hold its hash.</Point>
          {/* The numbers are the ones the server holds sessions to (src/server/auth.ts reads them from policy.ts). */}
          <Point title={`A browser is signed out after ${SESSION_DAYS} days without use, or ${SESSION_MAX_DAYS} days after you signed in on it, and you can see where you are signed in.`}>{sessionWords()} Signing in on another device signs nothing out, unless a team switched on its sign-in rule "One session at a time"; a team can also sign a browser out sooner, after 15 to 480 minutes of no use. Under Settings, Security you see every browser that is signed in, with the device and browser it said it was and when it was last used, and you can sign out one of them or all the others at once. Signing out all the others also stops every other device from skipping the code of two-step login. Changing your password also signs out every other browser.</Point>
          {/* In-person signing: the lock is src/server/handover.ts, and the sentences are in src/lib/phone.ts. */}
          <Point title="Signing in person locks the host's account on that device.">
            {IN_PERSON_LOCK} After {HAND_OVER_TRIES} wrong passwords that browser is signed out. The signer&apos;s last screen asks them to hand the device back. The lock covers GrowSigning in that one browser, and nothing else. What the person holding the device could still reach:{' '}
            {IN_PERSON_LIMITS.map((l, i) => <span key={l} className="pub-proof">({i + 1}) {l} </span>)}
            <span className="pub-proof">If that is too much for the person in front of you, send them the document by email and let them sign on a device of their own.</span>
          </Point>
          <Point title="A help request opens with its own link, and only that request.">Our emails about a help request carry a private link that opens that one request without a login, so someone who is locked out can still read the answer and reply. The request itself keeps only a fingerprint of the secret in the link. Our own copies of the emails about it hold the link, like every email we keep, and are deleted after {MAIL_COPY_DAYS} days or with the request. Anyone can type any address into the help form, so what was typed is not mailed back or shown on that page until it is known to come from the owner of the address or a person on our team has read it and written back, and someone who is not signed in under an address can only send a few requests to it a day. No API key can write, read or answer help requests.</Point>
          <Point title="Two-step login with an authenticator app, if you switch it on.">After your password{signIn ? `, or after ${signIn},` : ''} you type the 6-digit code your phone shows (the standard time-based codes every authenticator app makes). A code works once. A wrong password is answered with the same second screen as a right one, so nobody can find out a password by trying it here. {TWO_STEP_TRIES} wrong codes in a row after the right password pause the second step of that login for {TWO_STEP_PAUSE_MINUTES} minutes and email its owner; after a wrong password they pause only the internet address they came from, so someone who does not know your password cannot keep you out. &quot;Remember this device&quot; skips it in one browser for {TWO_STEP_REMEMBER_DAYS} days, and withdrawing it under Settings also signs that browser out. {TWO_STEP_RECOVERY_CODES} recovery codes are shown once and stored only as fingerprints. A password reset, signing in with Google or Microsoft, and confirming your address never switch it off: the code is still asked before you are signed in. Without phone and codes, an admin of your team can switch it off if you own no workspace and are an admin of no other (you are emailed, and it is recorded who did it). Anyone can also reset it by email: it needs your password, takes effect {TWO_STEP_EMAIL_RESET_DAYS} days after the emailed link was opened, sends an email every day with a link that stops it, shows a notice on every page in every browser where you are signed in, and stops when you sign in with your code or a remembered device, or change your password. {TWO_STEP_EMAIL_RESET_RISK} The switch is under Settings, Security. An owner can require two-step login for everyone on a team. Changing your password, your email address or the second step itself asks for a code. {TWO_STEP_API_KEYS} The secret your app shares with us is kept in the database as it is, because the server must read it to check a code, so the same goes for it as for the rest of the database.</Point>
          <Point title="Guessing is slowed down.">Sign-in attempts, access codes, security codes and the public forms on this site are rate limited. An access code is frozen after {abuse.codeTries} wrong tries. A one-time code stops working after {SIGNER_CODE_TRIES} wrong tries, a new one can be asked for once a minute and {SIGNER_CODES_PER_HOUR} times an hour, and the code itself is never stored, only a keyed fingerprint of it.</Point>
          <Point title="Webhooks are signed.">Every delivery carries an HMAC-SHA256 signature you can verify, and webhook addresses that point into a private network are refused.</Point>
          <Point title="Our pages cannot be framed by another site.">That stops a look-alike site from wrapping the real signing screen.</Point>
        </Block>

        <Block id="not" title="What this is not" lead="Being straight about the limits, so you can decide whether this fits." not>
          {sealed
            ? <Point title="Not certificate-based signatures of the people who sign.">The digital seal in a completed PDF is this server&apos;s own, made with the certificate of whoever runs it. The people who sign do not sign with certificates of their own, and the seal does not show who stood behind each signature.</Point>
            : <Point title="Not certificate-based digital signatures.">A signed PDF is not sealed with a cryptographic certificate inside the file. Its integrity rests on the recorded fingerprint, the audit trail and the verify page.</Point>}
          {mailTls?.not && <Point title={mailTls.title}>{mailTls.text}</Point>}
          <Point title="Not advanced or qualified signatures.">These are standard electronic signatures with an audit trail. If a law or the other party requires an advanced or a qualified signature, use a service that provides those. For high-stakes documents, ask a lawyer whether a standard electronic signature fits your case and country. <Link href="/help#outside-us">What we know about signing outside the United States, and which documents not to sign here</Link>.</Point>
          <Point title="Not translated yet.">{LANGUAGE_NOTE} That includes the text every signer agrees to before signing, and the certificate.</Point>
          <Point title="No check of identity documents.">We do not look at a passport, an identity card or a face. A signer is known by access to their email inbox, plus an access code or a one-time code {textsOn ? 'by email or by text message' : 'by email'} if the sender asks for one. What each of those proves is said under <a href="#signers">For people who sign</a>.</Point>
          {ssoOffered()
            ? <Point title="No single logout and no directory groups.">An organisation can have its people sign in through its own OpenID Connect or SAML 2.0 service, once it shows with a DNS record that its email domain is its own, and its directory can add and remove members by SCIM. Signing out at the organisation does not sign anyone out here at that moment. When everyone must sign in through the service, someone whose login there is closed is signed out within {ssoHours()} hours. When the directory removes them, they leave the team at once and their API keys stop; without a directory, their keys keep working until an admin removes them. Groups in the directory are not read.</Point>
            : signIn
            ? <Point title="No single sign-on for a whole organization.">Accounts are protected by a password, or by signing in with {signIn}, and by our own two-step login when it is switched on. There is no SAML, and a team cannot make its members sign in one particular way: an owner can only require two-step login.</Point>
            : <Point title="No single sign-on.">Accounts are protected by a password, and by our own two-step login when it is switched on. There is no SAML or other sign-in through an organization&apos;s own system.</Point>}
          <Point title="No text-message codes or security keys for signing in.">The second step of our two-step login is an authenticator app only. Codes by text message to sign in, passkeys and hardware keys are not built.</Point>
          <Point title={NO_BAA_TITLE}>{NO_BAA_TEXT} What would have to be true first: {NO_BAA_FIRST.map((x, i) => `(${i + 1}) ${x}`).join(' ')} {NO_BAA_AFTER}</Point>
          <Point title="No money passes through us.">GrowSigning never takes money for a sender. An account that has earned trust can show a link to its own payment page after a person presses Finish, with the name of whoever set it and the full address. The address is never put in an email, a certificate or an export. We do not check where that page sends people next, we do not see that payment, and we cannot confirm or refund it. On a server set up for it, an account can instead ask for a payment by card on Stripe&rsquo;s own page, paid straight into its own Stripe account: we never see card details, take no fee, and call it paid only once Stripe confirms it.</Point>
          {/* The day the registry reads one entry as held, this point stops saying none is (src/lib/claims.ts). */}
          {noneHeld()
            ? <Point title="No security certification.">We have not been audited against a security standard, and we will not hint that we have. {claimsSummary()} <Link href={CLAIMS_PAGE}>The full list, one sentence each</Link>.</Point>
            : <Point title="Certifications.">{claimsSummary()} <Link href={CLAIMS_PAGE}>The full list, one sentence each</Link>.</Point>}
          <Point title={notEncrypted.title}>{notEncrypted.text}<DatabaseLists lists={notEncrypted.lists} after={notEncrypted.after} /></Point>
        </Block>

        <p className="muted" style={{ marginTop: 20 }}>Buying for an organization? <Link href="/procurement" style={{ padding: '13px 0' }}>Procurement documents</Link> and <Link href="/security/subprocessors" style={{ padding: '13px 0' }}>sub-processors</Link>. Found a security problem? <Link href="/security/disclosure">How to report a weakness</Link>. Something on this page that is not true? <Link href="/help?topic=other#contact">Tell us</Link>. A person reads every message.</p>
      </main>
      <PublicFooter />
    </div>
  );
}
