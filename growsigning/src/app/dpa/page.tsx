import Link from 'next/link';
import { PublicNav, PublicFooter } from '@/components/Public';
import { dataPlace } from '@/lib/dataplace';
import { outsideShown } from '@/lib/outside-shown';
import { ProcessorTable, Stated } from '../security/DataPlace';
import { PrintButton } from '../security/processing/PrintButton';
import { legalPagesOn, legalContacts, legalParty, documentProcessors, plannedProcessors, DPA_EFFECTIVE, OPERATOR_COUNTRY, SIGNER_RECORDED, SCC, UK_ADDENDUM, BREACH_NOTICE_HOURS, SUBPROCESSOR_NOTICE_DAYS, AUDIT_NOTICE_DAYS, EXISTING_ACCOUNT_DAYS, TERMS_LAW, TERMS_COURTS, annexII, NOT_IN_ANNEX_II } from '@/lib/legal';
import { CLOSE_GRACE_DAYS, KEPT_AFTER_DELETION } from '@/lib/policy';
import { RETENTION_MIN_DAYS, RETENTION_MAX_DAYS } from '@/lib/retention';

export const metadata = { title: 'Data processing agreement', description: 'The data processing agreement between every GrowSigning account and the people who run the service, with the Standard Contractual Clauses and the UK Addendum.' };
// The parties, the contacts and the sub-processors are settings. Read them when the page is asked for.
export const dynamic = 'force-dynamic';

// The data processing agreement (GDPR Article 28) that applies to every account. Its facts come from the same
// settings and rules as /security/processing and /privacy (src/lib/dataplace.ts, src/lib/legal.ts): Annex II prints
// only measures that are true of the code and settings (MEASURES in src/lib/legal.ts, held to the code by
// tests/privacy-dpa.test.ts), and Annex III is the same table as /security/subprocessors. The promises the software
// does not keep by itself (notices, the breach deadline, audits) are kept by people; the report of the change that
// wrote this page lists them.

const IN_TABLE = new Set(['mail', 'payments', 'google', 'microsoft', 'sms', 'chat', 'backup']);

const Mail = ({ to }: { to: string | null }) => (to ? <a href={`mailto:${to}`}>{to}</a> : <Link href="/help#contact">the contact form</Link>);

export default function Dpa() {
  const d = dataPlace();
  const on = legalPagesOn();
  const { support } = legalContacts();
  const others = outsideShown().filter((s) => s.on && !IN_TABLE.has(s.id));
  const we = d.operator || 'the operator of this server';
  const { address, repEu, repUk } = legalParty();
  // Annex III: only the companies that handle the data of documents (src/lib/legal.ts documentProcessors). Payments
  // and sign-in with Google or Microsoft handle our own data as controller, so they are in the privacy notice.
  const sub = { ...d, processors: documentProcessors() };
  const own = d.processors.filter((p) => !sub.processors.some((x) => x.id === p.id)).map((p) => p.name || p.id);
  const planned = plannedProcessors();

  if (!on)
    return (
      <div className="pub">
        <PublicNav />
        <main id="main" className="wrap pub-page pub-doc">
          <header className="pub-top">
            <h1 className="pub-h1">Data processing agreement</h1>
            <p className="pub-lead">The operator of this server has not published a data processing agreement here.</p>
          </header>
          <p>Server operated by: <Stated value={d.operator} what="who they are" /> A signed agreement is between you and them. What the software does with personal data, on the settings this server runs on, is in the <Link href="/security/processing">data processing summary</Link>, and a template for a lawyer is among the <Link href="/procurement">procurement documents</Link>.</p>
        </main>
        <PublicFooter />
      </div>
    );

  return (
    <div className="pub pub-print">
      <PublicNav />
      <main id="main" className="wrap pub-page pub-doc">
        <header className="pub-top">
          <h1 className="pub-h1">Data processing agreement</h1>
          <p className="pub-lead">How we process the personal data in your documents for you, as the GDPR and the UK GDPR ask (Article 28).</p>
          <p className="pub-doc-meta">In effect from {DPA_EFFECTIVE}. Between the holder of each GrowSigning account (&ldquo;you&rdquo;) and <Stated value={d.operator} what="who they are" /> (&ldquo;we&rdquo;). Annex III is made from the settings this server runs on.</p>
          <div className="pub-doc-actions">
            <PrintButton />
            <span className="muted small">To keep a copy, save this page as a PDF.</span>
          </div>
        </header>

        <h2 id="applies">1. How this agreement applies</h2>
        <p>This agreement is part of our <Link href="/terms">terms of service</Link>. A new account agrees to both when its login is made: the sign-up form says so, and we keep the version and the day with the account. For an account opened before the date above, or before a later change, we email its owners a copy, and it applies {EXISTING_ACCOUNT_DAYS} days after that email; using GrowSigning after that day is agreeing to it. Nothing has to be signed. If you need a copy signed on our side, email <Mail to={support} /> and we will send one countersigned by {we}.</p>
        <p>Where this agreement and the Standard Contractual Clauses in section 6 differ, the Clauses win. The limit on liability in the terms of service applies to this agreement too, except where the Clauses (Clause 12) or the law do not allow a limit.</p>

        <h2 id="roles">2. Roles</h2>
        <p>You decide which documents are processed, whom they are sent to and how long they are kept: you are the controller. If you use GrowSigning for a client of yours, you are their processor, and we are your sub-processor; you confirm that your client has allowed this. We process the personal data in your account (&ldquo;your data&rdquo;) only for you. This agreement does not cover what we decide about ourselves, as the controller: your login, payments, help requests and the help chat. Our <Link href="/privacy">privacy notice</Link> covers those.</p>

        <h2 id="what">3. What we process</h2>
        <p>The subject matter, the duration, the nature and purpose, the types of personal data and the people they are about are in Annex I.B. In short: we store, send and present your documents for signing, record each step, seal the signed result, keep it while you keep it, and delete it when you or your account&apos;s rules say so.</p>

        <h2 id="duties">4. Our duties</h2>
        <ol className="pub-list">
          <li><b>Your instructions.</b> We process your data only on your documented instructions: this agreement, and what you and your users do in the service (what you upload, whom you send to, the settings you choose, what you delete). We do so also for a transfer to a third country, unless a law that applies to us requires otherwise; we then tell you first, unless that law forbids it. We tell you at once if we think an instruction breaks data protection law. Your instructions include the safety checks described in our <Link href="/privacy">privacy notice</Link>: the filter that stops documents dressed up as payment notices, reports of abuse, and limits on sending. For those checks, and for the records kept after deletion listed in Annex I.B, we act as a controller under our privacy notice.</li>
          <li><b>Confidentiality.</b> Only the owner of the service, and anyone they let in who has agreed in writing to keep it confidential, can reach your data beyond what the service shows you, and only to run it, answer you or meet a legal duty.</li>
          <li><b>Security.</b> We keep the measures in Annex II, and we take the steps Article 32 asks for.</li>
          <li><b>Sub-processors.</b> You give us a general authorisation to use the sub-processors in Annex III. We tell you of any intended addition or replacement at least {SUBPROCESSOR_NOTICE_DAYS} days before it takes effect, by email to the owners of your account and under Planned in Annex III. You can object within that time, with your reasons. If we cannot meet a reasonable objection, you can close your account before the change takes effect. Each sub-processor is bound by written data protection terms that include the duties Article 28(3) requires; for each company in Annex III, those are its own data processing terms. We remain responsible to you for each of them.</li>
          <li><b>Requests from people.</b> The service lets you answer most requests yourself: find, export, correct and delete documents and the records of the people on them. Where you need more, we help, as far as we can. If someone asks us about your data, we send them to you and tell you, unless the law forbids it.</li>
          <li><b>Other help.</b> We help you meet your duties under Articles 32 to 36: security, notices of breaches, data protection impact assessments and consulting a supervisory authority, with the information we have. The <Link href="/procurement">procurement documents</Link> include a pack for an impact assessment.</li>
          <li><b>Breaches.</b> We tell you of a personal data breach that affects your data without undue delay after we become aware of it, and where we can within {BREACH_NOTICE_HOURS} hours, by email to the owners and admins of your account. We say what happened, which data and people it reaches, what it may lead to, and what we are doing about it. A first notice may be short, and we add what we learn as we learn it.</li>
          <li><b>At the end.</b> You can export everything at any time, also after cancelling (Settings, Records and data, Export everything). When your account is closed, your data is deleted after {CLOSE_GRACE_DAYS} days, or at once if you choose that. Backups are replaced on the cycle in Annex II. What stays after deletion, and why, is listed at the end of Annex I.B; we keep it only where a law requires it or for the reasons given there.</li>
          <li><b>Information and audits.</b> We make available what you need to show that these duties are kept: this agreement, the pages <Link href="/security">Security and trust</Link> and <Link href="/security/processing">Data processing summary</Link>, and the <Link href="/procurement">procurement documents</Link>, and we answer your questions about them. We allow audits by you, or by an independent auditor you choose who is bound to confidentiality, with at least {AUDIT_NOTICE_DAYS} days&apos; notice, at most once in 12 months unless a breach or a supervisory authority makes another one necessary, and at your cost. We may first answer with documents.</li>
        </ol>

        <h2 id="yours">5. Your duties</h2>
        <p>You make sure you may process the data you put into GrowSigning and send to people, that the people you send documents to are told what they need to know, and that you put special categories of data (Article 9) into a document only where you may.</p>

        <h2 id="transfers">6. Transfers: the Standard Contractual Clauses and the UK Addendum</h2>
        <p>We are a company in {OPERATOR_COUNTRY}, and the people who run the service reach your data from there. So, where you are subject to the GDPR, the Standard Contractual Clauses adopted by {SCC.decision} are part of this agreement, and you and we agree to them as they are, with you as the data exporter and us as the data importer: Module Two (controller to processor) where you are a controller, and Module Three (processor to processor) where you are a processor. The annexes of the Clauses are the annexes below. The choices in them:</p>
        <ul className="pub-list">
          {[SCC.clause7, SCC.clause9, SCC.clause11, SCC.clause13, SCC.clause17, SCC.clause18].map((c) => <li key={c}>{c}</li>)}
        </ul>
        <p>Where data from the United Kingdom is transferred, the {UK_ADDENDUM.name} is part of this agreement as well, with its mandatory clauses (Part 2), and its tables are filled in as follows:</p>
        <ul className="pub-list">
          {[UK_ADDENDUM.table1, UK_ADDENDUM.table2, UK_ADDENDUM.table3, UK_ADDENDUM.table4].map((c) => <li key={c}>{c}</li>)}
        </ul>
        <p>For our sub-processors outside the EU and the UK, the safeguard is the one in each company&apos;s own data processing terms (the Standard Contractual Clauses, or the EU-US Data Privacy Framework where it takes part in it).</p>

        <h2 id="end">7. Duration and law</h2>
        <p>This agreement lasts as long as we process your data for you, and its duties on deletion and confidentiality last beyond that. Like the terms of service, it is governed by {TERMS_LAW}, and the {TERMS_COURTS} decide disputes about it. The Standard Contractual Clauses keep their own law and courts (Ireland, as in section 6), without taking away a person&apos;s right under Clause 18 to go to the courts where they live. We may change this agreement to follow the law or a change of sub-processors, with notice as in sections 1 and 4; the date at the top changes with it.</p>

        <h2 id="us">8. For customers in the United States</h2>
        <p>Under the California Consumer Privacy Act and the state laws like it (for example those of Virginia and Colorado), we act as your service provider and processor for the personal information in your account. We do not sell or share it. We keep, use and disclose it only to provide the service to you and for the checks in section 4, not for any other purpose and not outside our direct business relationship with you. We do not combine it with personal information we get from others or collect ourselves, except as those laws allow for the service. We tell you if we can no longer meet these duties, and you may then take reasonable steps to stop and fix any use you did not allow.</p>

        <h2 id="annex-1">Annex I</h2>
        <h3>A. The parties</h3>
        <ul className="pub-list">
          <li><b>Data exporter:</b> the holder of the GrowSigning account, with the name, address and contact person in that account (its owner). What it does: sends documents to be signed with GrowSigning. Role: controller (Module Two), or processor for its own client (Module Three). Signature and date: its agreement at sign-up, or its use of the service after the notice in section 1, on the day we keep with the account.</li>
          <li><b>Data importer:</b> <Stated value={d.operator} what="who they are" /> Address: {address || 'not given yet; ask us'}. Contact: <Mail to={support} />. Representative in the EU: {repEu || 'none appointed'}. Representative in the UK: {repUk || 'none appointed'}. What it does: runs GrowSigning. Role: processor (Module Two), or sub-processor (Module Three). Signature and date: given by publishing this agreement and applying it to every account; a copy countersigned by {we} is sent on request.</li>
        </ul>
        <h3>B. Description of the processing and the transfer</h3>
        <ul className="pub-list">
          <li><b>The people the data is about:</b> your users (owners, admins and members of your account); the people you send documents to (signers, approvers, witnesses and people who get a copy); people who fill in your public forms or accept your terms on a page of yours; and anyone named in the documents you upload.</li>
          <li><b>The types of personal data:</b> whatever your documents hold, which you decide; and about the people you send to: {SIGNER_RECORDED} Also their signatures and initials as pictures, the files they attach, their comments, an access code if you set one, and our copies of the emails sent to them.</li>
          <li><b>Special categories:</b> none is needed for the service. If your documents hold any, they are protected by the measures in Annex II, including encryption at rest where it is listed there and access only for the people you send to, you and your admins.</li>
          <li><b>How often:</b> continuously, while you use the service.</li>
          <li><b>Nature and purpose:</b> storing your documents and templates; sending them by email, and by text message where you choose; showing them for signing; recording each step in an audit trail; making the signed PDF with its certificate and seal; keeping, exporting and deleting them; and, only where an admin of your account switched it on, AI help that reads document text for the purposes said on the <Link href="/security/processing">data processing summary</Link>. The purpose is to give you the electronic signature service.</li>
          <li><b>How long:</b> as long as you keep it. Your account can delete finished documents on a schedule ({RETENTION_MIN_DAYS} to {RETENTION_MAX_DAYS.toLocaleString('en-US')} days) and you can delete documents yourself; everything goes when the account is deleted, as in section 4.</li>
          <li><b>Transfers to sub-processors:</b> to those in Annex III, for the job each one does there, for as long as the service is used.</li>
          <li><b>What stays after deletion, and why:</b>
            <ul className="pub-list">{KEPT_AFTER_DELETION.map((x) => <li key={x}>{x}</li>)}</ul>
          </li>
        </ul>
        <h3>C. Competent supervisory authority</h3>
        <p>Where you are established in the EU: the supervisory authority that is competent for you. Where you are not, but have appointed a representative under Article 27(1) of the GDPR: the authority of the Member State where that representative is. Otherwise: the authority of the Member State where most of the people whose data you send us are. Tell us which when you ask for a countersigned copy; until you do, the Data Protection Commission of Ireland. For data from the UK: the Information Commissioner.</p>

        <h2 id="annex-2">Annex II: technical and organisational measures</h2>
        <p>Each measure below is true of the software and the settings this server runs on today. Where the software does more on another setting, it is not listed until that setting is on.</p>
        <ul className="pub-list">{annexII().map((m) => <li key={m.area}><b>{m.area}.</b> {m.text}</li>)}</ul>
        <p>{NOT_IN_ANNEX_II} The <Link href="/procurement">security whitepaper and control self-assessment</Link> name the file behind each measure.</p>

        <h2 id="annex-3">Annex III: sub-processors</h2>
        <p>Made from the settings this server runs on: a company is here because the setting that switches it on is set, and it handles the data of your documents.</p>
        <ProcessorTable d={sub} />
        {planned.length > 0 && (
          <>
            <p style={{ marginTop: 12 }}><b>Planned:</b></p>
            <ul className="pub-list">{planned.map((p) => <li key={p.from + p.text}>{p.text}, from {p.from}</li>)}</ul>
          </>
        )}
        {own.length > 0 && <p style={{ marginTop: 12 }}><b>For our own data, not yours:</b> {own.join('; ')}. They handle only what we decide about as controller, such as payments and sign-in; see the <Link href="/privacy#recipients">privacy notice</Link>.</p>}
        {others.length > 0 && <p style={{ marginTop: 12 }}><b>Also connected to, for one job each:</b> {others.map((s) => s.name).join('; ')}. What each is sent is on <Link href="/security/subprocessors">Sub-processors</Link>.</p>}
        {d.unstated.length > 0 && (
          <>
            <p><b>Not stated by the operator of this server:</b></p>
            <ul className="pub-list">{d.unstated.map((u) => <li key={u}>{u}</li>)}</ul>
          </>
        )}

        <p className="muted small no-print" style={{ marginTop: 24 }}>Something on this page that is not true? <Link href="/help?topic=other#contact">Tell us</Link>. A person reads every message.</p>
      </main>
      <PublicFooter />
    </div>
  );
}
