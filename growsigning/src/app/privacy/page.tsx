import Link from 'next/link';
import { PublicNav, PublicFooter } from '@/components/Public';
import { dataPlace, notSaid } from '@/lib/dataplace';
import { outsideShown } from '@/lib/outside-shown';
import { ProcessorTable, Stated } from '../security/DataPlace';
import { legalPagesOn, legalContacts, legalParty, serverLogDays, PRIVACY_EFFECTIVE, OPERATOR_COUNTRY, MIN_AGE, SIGNER_RECORDED, cookieList, BROWSER_STORAGE } from '@/lib/legal';
import { CLOSE_GRACE_DAYS, MAIL_COPY_DAYS, UNCONFIRMED_DAYS, SUPPORT_KEEP_DAYS, abuseSuspendAfter, mailEventsOn, securityLogDays } from '@/lib/policy';
import { PHONE_WHY } from '@/lib/signup';
import { CHAT_KEPT_PAGE } from '@/lib/chat';
import { referralOfferOn } from '@/lib/referral';
import { offsiteSettings, offsiteSentence } from '@/lib/offsite';

export const metadata = { title: 'Privacy notice', description: 'Who holds your personal data on GrowSigning, what we collect, why, who else handles it, for how long, and your rights.' };
// Who runs the service, the contacts and who else handles data are settings. Read them when the page is asked for.
export const dynamic = 'force-dynamic';

// The privacy notice of the people who run this server, made from the same settings and rules as /security/processing
// (src/lib/dataplace.ts, src/lib/policy.ts, src/lib/legal.ts). Before adding a sentence, find the code that makes it
// true. The legal choices (and why the page only says them where LEGAL_PAGES=on) are explained in src/lib/legal.ts.

// The rows of dataPlace() already cover these; the rest of the outside services are listed under the table.
const IN_TABLE = new Set(['mail', 'payments', 'google', 'microsoft', 'sms', 'chat', 'backup']);

const Mail = ({ to }: { to: string | null }) => (to ? <a href={`mailto:${to}`}>{to}</a> : <Link href="/help#contact">the contact form</Link>);

export default function Privacy() {
  const d = dataPlace();
  const on = legalPagesOn();
  const { support, security } = legalContacts();
  const { address, repEu, repUk } = legalParty();
  const logDays = serverLogDays();
  const others = outsideShown().filter((s) => s.on && !IN_TABLE.has(s.id));
  const chat = d.processors.some((p) => p.id === 'chat');
  const pays = d.processors.some((p) => p.id === 'payments');
  const signIn = d.processors.filter((p) => p.id === 'google' || p.id === 'microsoft').map((p) => p.name);
  const refer = referralOfferOn(process.env);
  // The daily off-site copy: its days are in d.backups once a copy is made (offsiteSentence). Until then they are said
  // here from the same setting, so this list and the table above agree.
  const offsite = offsiteSettings();
  const offsiteDays = d.processors.some((p) => p.id === 'backups') && offsite.on && !offsiteSentence() ? offsite.retainDays : null;

  if (!on)
    return (
      <div className="pub">
        <PublicNav />
        <main id="main" className="wrap pub-page pub-doc">
          <header className="pub-top">
            <h1 className="pub-h1">Privacy notice</h1>
            <p className="pub-lead">The operator of this server has not published a privacy notice here.</p>
          </header>
          <p>Server operated by: <Stated value={d.operator} what="who they are" /> Ask them for their privacy notice. What the software does with personal data, on the settings this server runs on, is in the <Link href="/security/processing">data processing summary</Link>.</p>
        </main>
        <PublicFooter />
      </div>
    );

  return (
    <div className="pub pub-print">
      <PublicNav />
      <main id="main" className="wrap pub-page pub-doc">
        <header className="pub-top">
          <h1 className="pub-h1">Privacy notice</h1>
          <p className="pub-lead">Who holds your personal data on GrowSigning, what we collect, why, who else handles it, for how long, and what you can ask of us.</p>
          <p className="pub-doc-meta">In effect from {PRIVACY_EFFECTIVE}. The lists of companies and places on this page are made from the settings this server runs on.</p>
        </header>

        <h2 id="who">Who we are</h2>
        <p>GrowSigning is run by <Stated value={d.operator} what="who they are" />{address ? <> Postal address: {address}.</> : null} In this notice, &ldquo;we&rdquo; means them. To ask anything about your data, or to use your rights, email <Mail to={support} /> or use <Link href="/help?topic=other#contact">the contact form</Link>. A person reads every message. {security ? <>To report a security problem, write to <Mail to={security} />.</> : <>To report a security problem, see <Link href="/security/disclosure">how to report a weakness</Link>.</>}</p>
        <p>{repEu ? <>Our representative in the EU (Article 27 GDPR): {repEu}. </> : <>We have not appointed a representative in the EU. </>}{repUk ? <>Our representative in the UK (Article 27 UK GDPR): {repUk}.</> : <>We have not appointed a representative in the UK.</>} {repEu || repUk ? 'You can also write to them about your data.' : 'Write to us directly.'}</p>

        <h2 id="roles">Two roles</h2>
        <ul className="pub-list">
          <li><b>We decide, and answer for it,</b> about the data of account holders, of visitors to this site, of people who pay, and of people who ask us for help. For that data we are the controller.</li>
          <li><b>The sender decides about documents.</b> A document, and what is recorded about the people it is sent to, belongs to the account that sent it. That account is the controller, and we process it for them, under our <Link href="/dpa">data processing agreement</Link>, which is part of our <Link href="/terms">terms of service</Link>.</li>
        </ul>

        <h2 id="signers">If you were asked to sign</h2>
        <p>You did not choose this service: the person who sent you the document did. Ask them for a copy, for a correction or for it to be deleted. They can do all of it here. What is recorded about you: {SIGNER_RECORDED} The sender and the admins of their account see all of it. If you cannot reach the sender, write to us and we will help. More in the <Link href="/security/processing#signers">data processing summary</Link>.</p>

        <h2 id="collect">What we collect, and where it comes from</h2>
        <ul className="pub-list">
          <li><b>From you, when you make an account:</b> your name, email address, a password (we keep only a salted hash of it) and a phone number. {PHONE_WHY} Later, if you add them: a job title, a company, a saved signature and initials.</li>
          <li><b>From you, when you use it:</b> the documents you upload and send, the names and email addresses of the people you send them to, your contacts and templates, your settings, and the record of what you did and when.</li>
          <li><b>From your device:</b> the internet address of your connection, the type of browser, the time zone your device reports, and the cookies listed below.</li>
          <li><b>From others:</b> an admin who invites you to a team (your email address and your role){signIn.length ? <>; {signIn.join(' or ')}, if you sign in with them (your name, your email address and their id for you)</> : null}; your organisation&apos;s own sign-in, if it set one up; the sender of a document you are asked to sign (see above){pays ? '; the payment provider (what was paid, and its reference for it)' : null}{mailEventsOn() ? '; the mail provider (whether an email arrived, came back or was marked as spam)' : null}.</li>
          <li><b>When you ask for help:</b> what you write to us, and what you type into the help chat.</li>
        </ul>
        <p>To make an account you need to give your name, your email address, a password (unless you sign in with another service) and a phone number when the form asks for one. Without them we cannot open an account. Everything else is up to you.</p>

        <h2 id="why">Why we use it, and on which legal basis</h2>
        <p>The legal bases are those of the GDPR and the UK GDPR (Article 6(1)). Where another law applies to you, we use your data for the same purposes.</p>
        <ul className="pub-list">
          <li><b>To give you the service you signed up for:</b> your account, signing in, sending, signing and keeping documents, the emails about your account and your documents, reaching you about your account, and the export of your data. Basis: our contract with you; or, if you use an account set up by your employer or another organisation, our legitimate interest, and theirs, in giving that organisation the service it signed up for.</li>
          <li><b>To keep the service safe:</b> the phone number at sign-up, the record of sign-ins and changes, limits on tries, the check of new passwords against leaked ones, the filter that stops documents dressed up as payment notices, and pausing an account that {abuseSuspendAfter()} different people reported. Basis: our legitimate interest, and that of the people documents are sent to, in stopping fraud, spam and break-ins.</li>
          {pays && <li><b>To take payments and keep the accounts:</b> Basis: our contract with you, and our legal duty to keep accounting records.</li>}
          <li><b>To answer you when you ask for help,</b> by a help request or the help chat. Basis: our contract with you if you have an account of your own; otherwise our legitimate interest in answering the people who ask us.</li>
          <li><b>To let anyone check a signed document, and to deal with disputes:</b> the fingerprints and the dispute records listed under How long, which stay after a document is deleted. Basis: our legitimate interest, and that of the people who hold the document, in knowing whether it is real, and in making or defending a legal claim.</li>
          {refer && <li><b>Invite a friend:</b> only for people who take part in it, to tell a friend from a second account of the same person. Basis: our legitimate interest in a reward that cannot be gamed.</li>}
          <li><b>Consent:</b> we ask for none, because we do nothing that needs it: no marketing emails, no analytics and no advertising. If that ever changes, we will ask first, and you can take your consent back at any time.</li>
        </ul>
        <p>We do not sell personal information, and we do not share it for advertising that follows people across sites. There are no advertising or analytics trackers on this site.</p>

        <h2 id="recipients">Who else receives it</h2>
        <p>The people you send a document to see what you send them. The admins of your account see your documents. Beyond that, only the companies below handle personal data for us, each for the one job it says. A company is listed because the setting that switches it on is set.</p>
        <ProcessorTable d={d} />
        {d.off.length > 0 && <p style={{ marginTop: 12 }}><b>Not in use on this server:</b> {d.off.join(' ')}</p>}
        {others.length > 0 && <p><b>Also connected to, for one job each:</b> {others.map((s) => s.name).join('; ')}. What each is sent is on <Link href="/security/subprocessors">Sub-processors</Link>.</p>}
        <p>We give data to a public authority only when the law obliges us to.</p>

        <h2 id="transfers">Transfers out of the EU and the UK</h2>
        <p>The server and its files are in <Stated value={d.region} what="where it is hosted" /> {d.host ? <>It runs on machines of {d.host}.</> : notSaid('which company hosts it')} We are a company in {OPERATOR_COUNTRY}, and the people who run the service reach the data from there. Some of the companies in the table are outside the EU and the UK, and a company that handles data in Europe can still be based elsewhere.</p>
        <p>When you use the service, you give your data to us directly. When we pass personal data on to a company in a country that the EU or the UK has not found to protect it adequately, the safeguard is the one in that company&apos;s own data protection terms: the European Commission&apos;s Standard Contractual Clauses (with the UK Addendum for data from the UK), or the EU-US Data Privacy Framework where the company takes part in it. We have no separate contract with any of them beyond those terms, so the safeguard is as good as each company&apos;s terms. Ask us for a copy of what applies. For documents, our <Link href="/dpa">data processing agreement</Link> includes the Standard Contractual Clauses between the sender&apos;s account and us.</p>

        <h2 id="how-long">How long we keep it</h2>
        <ul className="pub-list">
          <li><b>Your account and what is in it:</b> as long as the account exists. Closing it keeps it for {CLOSE_GRACE_DAYS} days, so you can come back, and then deletes it. You can also delete it at once. What goes and what stays, and why, is listed in the <Link href="/security/processing#deleted">data processing summary</Link>.</li>
          <li><b>A login whose email address was never confirmed,</b> that sent nothing: deleted after {UNCONFIRMED_DAYS} days.</li>
          <li><b>Documents:</b> as long as the account that sent them keeps them, by its own deletion schedule.</li>
          <li><b>Our copies of emails that belong to no document:</b> {MAIL_COPY_DAYS} days.</li>
          <li><b>Help requests:</b> deleted with your login. One that belongs to no login is deleted {SUPPORT_KEEP_DAYS} days after it was closed.</li>
          <li><b>The help chat:</b> {CHAT_KEPT_PAGE}{chat ? ' What reaches the AI provider is said in the table above.' : ''}</li>
          <li><b>The security record of an account</b> (sign-ins and changes): {securityLogDays()} days.</li>
          {pays && <li><b>Payment records:</b> what was paid, refunded and bought stays after an account is deleted, without your name or email address, because accounts have to be kept. The software sets no end date for them.</li>}
          <li><b>Backups:</b> <Stated value={d.backups} what="whether and where backups are kept" />{offsiteDays ? <> Each off-site copy, at the company in the table above, is kept for {offsiteDays} days.</> : null} A deletion reaches a backup only when that backup is replaced.</li>
          {refer && <li><b>Browsers and internet addresses noted for Invite a friend:</b> 90 days after they were last seen.</li>}
          <li><b>The server log</b> (internet address, page, time): {logDays ? <>kept by {d.host || 'the hosting company'} for {logDays} days.</> : <>kept by {d.host || 'the hosting company'} for as long as its plan keeps logs. {notSaid('how long that is')}</>}</li>
        </ul>

        <h2 id="rights">Your rights</h2>
        <p>You can ask us for a copy of your data and to have it corrected or deleted. You can ask for it in a form a computer can read and take it elsewhere, and ask us to hold your data without using it while something is sorted out. Where we ever rely on your consent, you can take it back at any time.</p>
        <ul className="pub-list">
          <li><b>You can object at any time to what we do on the basis of our legitimate interest.</b> We then stop, unless we have compelling reasons that outweigh yours, or need it for a legal claim.</li>
          <li><b>Do it yourself:</b> correct your name and details in Settings; Settings, Records and data, <b>Export everything</b> for all of it in one file; <b>Close my account</b> to delete it.</li>
          <li><b>Or ask us:</b> email <Mail to={support} />. We may ask you to confirm it is you, for example with a code sent to the email address of your account. We answer within one month. If a request is complex we may need up to two more months, and we tell you within the first month.</li>
          <li><b>About a document you were sent:</b> ask its sender, as said above.</li>
          <li><b>Complain:</b> you can complain to the data protection authority where you live or work. In the EU, the list is at <a href="https://edpb.europa.eu/about-edpb/about-edpb/members_en">edpb.europa.eu</a>. In the UK, it is the Information Commissioner&apos;s Office, at <a href="https://ico.org.uk/make-a-complaint/">ico.org.uk</a>. We would like to hear from you first.</li>
        </ul>

        <h3 id="california">For people in California</h3>
        <p>In the last 12 months we have collected these categories of personal information, for the purposes and from the sources said above: identifiers (name, email address, phone number, internet address, account id); customer records (name, signature, phone number); commercial information (plans and payments); internet activity on this service (sign-ins, the type of browser, what was done in the account); and professional information, if you give it (job title, company). Sensitive personal information: your login and password, used only to sign you in. We keep each as said under How long, and we disclose it only to the companies in the table, for the jobs listed there.</p>
        <p>You can ask to know what we hold about you, to have it deleted or corrected, and we will not treat you differently for asking. We do not sell or share personal information, so there is nothing to opt out of, and a Global Privacy Control signal changes nothing here. You can ask through someone you authorise; we then check with you that you did. Write to <Mail to={support} />.</p>

        <h2 id="automated">Decisions made by the software</h2>
        <p>No decision with a legal effect on you, or one that affects you as much, is made by the software alone. Some checks act by themselves, to stop abuse: a document that reads like a payment notice from a well-known brand is not sent from an account until it has paid and the payment has stood for a while; a new account can email a limited number of people a day; an account that {abuseSuspendAfter()} different people reported has its sending paused; a leaked password is refused. A person reviews every pause, and you can write to us about any of them. {chat ? 'The AI that answers the help chat, and, where an admin switched it on, helps when sending, only suggests: it decides nothing about you.' : ''}</p>

        <h2 id="security">How we protect it</h2>
        <p>Passwords are kept as salted hashes, sessions and keys as fingerprints, and the stored files and the private parts of the database are encrypted where the server&apos;s key is set. Every page is served over https. The full list, with what is not done, is on <Link href="/security">Security and trust</Link>.</p>

        <h2 id="children">Children</h2>
        <p>GrowSigning is for people aged {MIN_AGE} or over, and you must be {MIN_AGE} or over to make an account. We do not knowingly collect data of children. If you think a child has made an account, write to us and we will delete it. A sender may send a document to someone younger, for example a form for a child to sign; that document is the sender&apos;s, as said above.</p>

        <h2 id="cookies">Cookies</h2>
        <p>We use only the cookies the service needs to do what you ask of it. There are no analytics, advertising or tracking cookies, and none is read by another site, so we do not ask you to accept any.{refer ? ' The Invite a friend cookies are set only for people who take part in it.' : ''}</p>
        <table className="pub-data">
          <caption>The cookies this site sets</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">What for</th><th scope="col">How long</th></tr></thead>
          <tbody>
            {cookieList().map((c) => (
              <tr key={c.name}>
                <th scope="row">{c.name}</th>
                <td data-label="What for">{c.what}</td>
                <td data-label="How long">{c.lasts}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p style={{ marginTop: 12 }}>{BROWSER_STORAGE}</p>

        <h2 id="changes">Changes to this notice</h2>
        <p>When we change this notice, the date at the top changes. When a change matters for how we use your data, we email account owners before it takes effect.</p>

        <p className="muted small no-print" style={{ marginTop: 24 }}>Something on this page that is not true? <Link href="/help?topic=other#contact">Tell us</Link>. A person reads every message.</p>
      </main>
      <PublicFooter />
    </div>
  );
}
