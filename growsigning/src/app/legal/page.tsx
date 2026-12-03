import Link from 'next/link';
import { PublicNav, PublicFooter } from '@/components/Public';
import { dataPlace } from '@/lib/dataplace';
import { Stated } from '../security/DataPlace';
import { legalPagesOn, TERMS_EFFECTIVE, DPA_EFFECTIVE, PRIVACY_EFFECTIVE } from '@/lib/legal';

export const metadata = { title: 'Legal', description: 'The terms of service, the data processing agreement and the privacy notice of GrowSigning.' };
export const dynamic = 'force-dynamic';

// The one page the sign-up form links to (src/components/AuthForm.tsx), so the form keeps a single link and names all
// three documents: the terms and the data processing agreement a new login agrees to, and the privacy notice.
export default function Legal() {
  const d = dataPlace();
  const on = legalPagesOn();
  return (
    <div className="pub">
      <PublicNav />
      <main id="main" className="wrap pub-page pub-doc">
        <header className="pub-top">
          <h1 className="pub-h1">Legal</h1>
          <p className="pub-lead">{on ? 'By creating an account, you agree to the terms of service and the data processing agreement. The privacy notice says what we do with your data.' : 'The operator of this server has not published terms, a data processing agreement or a privacy notice here.'}</p>
        </header>
        {on ? (
          <ul className="pub-list">
            <li><Link href="/terms">Terms of service</Link>, in effect from {TERMS_EFFECTIVE}.</li>
            <li><Link href="/dpa">Data processing agreement</Link>, in effect from {DPA_EFFECTIVE}. It is part of the terms.</li>
            <li><Link href="/privacy">Privacy notice</Link>, in effect from {PRIVACY_EFFECTIVE}.</li>
          </ul>
        ) : (
          <p>Server operated by: <Stated value={d.operator} what="who they are" /> Ask them for theirs. What the software does with personal data is in the <Link href="/security/processing">data processing summary</Link>.</p>
        )}
      </main>
      <PublicFooter />
    </div>
  );
}
