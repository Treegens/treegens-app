import Link from 'next/link';
import { PublicNav, PublicFooter } from '@/components/Public';
import { dataPlace } from '@/lib/dataplace';
import { Stated } from '../security/DataPlace';
import { PrintButton } from '../security/processing/PrintButton';
import { legalPagesOn, legalContacts, legalParty, TERMS_EFFECTIVE, TERMS_LAW, TERMS_COURTS, LIABILITY_FLOOR_USD, EXISTING_ACCOUNT_DAYS, MIN_AGE } from '@/lib/legal';
import { CLOSE_GRACE_DAYS, refundDays, refundRuleText, PRICE_NOTICE_DAYS, abuseSuspendAfter } from '@/lib/policy';

export const metadata = { title: 'Terms of service', description: 'The terms between every GrowSigning account and the people who run the service.' };
// The operator, its address and the contacts are settings. Read them when the page is asked for.
export const dynamic = 'force-dynamic';

// The terms of service of the people who run this server (LEGAL_PAGES=on, as /privacy and /dpa; why is in
// src/lib/legal.ts). They hold the cap on liability that the data processing agreement points to, and the governing
// law of the relationship (Delaware); Ireland stays only for the Standard Contractual Clauses in /dpa. Every promise
// here about what the service does is one the code keeps: before adding a sentence, find the code that makes it true.

const Mail = ({ to }: { to: string | null }) => (to ? <a href={`mailto:${to}`}>{to}</a> : <Link href="/help#contact">the contact form</Link>);

export default function Terms() {
  const d = dataPlace();
  const { support } = legalContacts();
  const { address } = legalParty();
  const pays = d.processors.some((p) => p.id === 'payments');

  if (!legalPagesOn())
    return (
      <div className="pub">
        <PublicNav />
        <main id="main" className="wrap pub-page pub-doc">
          <header className="pub-top">
            <h1 className="pub-h1">Terms of service</h1>
            <p className="pub-lead">The operator of this server has not published terms of service here.</p>
          </header>
          <p>Server operated by: <Stated value={d.operator} what="who they are" /> Ask them for their terms.</p>
        </main>
        <PublicFooter />
      </div>
    );

  return (
    <div className="pub pub-print">
      <PublicNav />
      <main id="main" className="wrap pub-page pub-doc">
        <header className="pub-top">
          <h1 className="pub-h1">Terms of service</h1>
          <p className="pub-lead">The rules for using GrowSigning, what we promise you, and what we do not.</p>
          <p className="pub-doc-meta">In effect from {TERMS_EFFECTIVE}. Between the holder of each GrowSigning account (&ldquo;you&rdquo;) and <Stated value={d.operator} what="who they are" /> (&ldquo;we&rdquo;){address ? <>, {address}</> : null}.</p>
          <div className="pub-doc-actions">
            <PrintButton />
            <span className="muted small">To keep a copy, save this page as a PDF.</span>
          </div>
        </header>

        <h2 id="agree">1. Agreeing to these terms</h2>
        <p>You agree to these terms when you make a login. If you make it for a company or another organisation, you agree for them, and you confirm that you may. An account opened before the date above was emailed these terms; they apply to it {EXISTING_ACCOUNT_DAYS} days after that email. Our <Link href="/dpa">data processing agreement</Link> is part of these terms. Our <Link href="/privacy">privacy notice</Link> says what we do with personal data as the controller.</p>

        <h2 id="service">2. The service</h2>
        <p>GrowSigning lets you upload documents, send them to people to sign, sign them, and keep the signed result with its record. We may change, add or take away features. If we take away something you pay for, we tell you first and refund what you paid for and cannot use. We keep a backup and try to keep the service running, but there is one server and no promise of uptime.</p>
        <p>We do not give legal advice. Whether an electronic signature suits a document, and what it proves, depends on the law that applies to it. That is for you to decide.</p>

        <h2 id="account">3. Your account</h2>
        <ul className="pub-list">
          <li>You must be {MIN_AGE} or over.</li>
          <li>Give your real name and an email address and phone number that are yours. Keep your password and your codes to yourself.</li>
          <li>You answer for what happens in your account, also what the people you add to it do.</li>
          <li>Tell us at once if you think someone else got into it.</li>
        </ul>

        <h2 id="use">4. What you may not do</h2>
        <ul className="pub-list">
          <li>Send fraud, fake bills or payment notices, phishing or spam, or documents to people who have no reason to expect them.</li>
          <li>Send anything that breaks the law or the rights of others.</li>
          <li>Try to get into accounts or data that are not yours, test our security without telling us first (see <Link href="/security/disclosure">how to report a weakness</Link>), or put a load on the service that harms other people&apos;s use of it.</li>
        </ul>
        <p>Some checks act by themselves: an account that {abuseSuspendAfter()} different people reported has its sending paused, and a document that reads like a payment notice from a well-known brand waits before it is sent. A person reviews every pause. If you break these rules we may pause or close your account. We tell you why, and where we can we tell you first.</p>

        <h2 id="content">5. Your documents</h2>
        <p>Your documents, and everything else you put into GrowSigning, belong to you. You let us store, copy, send and show them only as needed to run the service for you, as the <Link href="/dpa">data processing agreement</Link> says. You confirm you may send what you send, and to whom you send it.</p>

        <h2 id="pay">6. Prices and payment</h2>
        {pays ? (
          <p>What a plan or a pack of signatures costs, and what it includes, is on the <Link href="/pricing">pricing page</Link> when you buy. Taxes are added where the law asks. {refundRuleText(refundDays())} If the monthly price goes up, we tell you by email at least {PRICE_NOTICE_DAYS} days before your first renewal at the new price.</p>
        ) : (
          <p>Payments are not taken on this server today. Before they are, these terms will say how they work, and we will email account owners.</p>
        )}

        <h2 id="end">7. Ending</h2>
        <p>You can close your account at any time in Settings. You can export everything first, and also after cancelling. A closed account is deleted after {CLOSE_GRACE_DAYS} days, or at once if you choose. We may end the service for everyone with at least 60 days&apos; notice by email, so you can export what you need. Sections 8 to 11 still apply after the end.</p>

        <h2 id="warranty">8. What we do not promise</h2>
        <p>We provide GrowSigning as it is and as available. As far as the law allows, we give no warranty that it is fit for a particular purpose or free of errors, and no other warranty beyond what these terms say.</p>

        <h2 id="liability">9. Limit on what we owe</h2>
        <p>As far as the law allows: we are not liable for lost profits, lost business, lost data you could have exported, or any indirect or consequential loss. Our total liability to you for all claims about the service, under these terms, the data processing agreement or otherwise, is limited to what you paid us in the 12 months before the claim arose, or {LIABILITY_FLOOR_USD} US dollars, whichever is more.</p>
        <p>This limit does not apply to liability for fraud, for wilful misconduct or gross negligence, for death or personal injury caused by negligence, or to anything else the law does not let us limit. It does not limit what either of us owes to a data subject under Clause 12 of the Standard Contractual Clauses in the data processing agreement, or any right those Clauses give that a cap would take away.</p>

        <h2 id="indemnity">10. Claims about what you send</h2>
        <p>If someone claims against us because of a document you sent or how you used the service against these terms, you will cover our reasonable costs of that claim. We tell you of the claim promptly and let you take part in how it is handled.</p>

        <h2 id="law">11. Law and courts</h2>
        <p>These terms are governed by {TERMS_LAW}, and the {TERMS_COURTS} decide disputes about them. The Standard Contractual Clauses in the data processing agreement keep their own law and courts. If you use GrowSigning as a consumer, the laws of the country where you live that protect consumers still apply, and you can go to its courts.</p>

        <h2 id="changes">12. Changes</h2>
        <p>We may change these terms. We email account owners at least {EXISTING_ACCOUNT_DAYS} days before a change takes effect, unless the law makes us change sooner. If you do not agree, you can close your account before then.</p>

        <h2 id="contact">13. Contact</h2>
        <p>Email <Mail to={support} />{address ? <>, or write to {address}</> : null}. A person reads every message.</p>
      </main>
      <PublicFooter />
    </div>
  );
}
