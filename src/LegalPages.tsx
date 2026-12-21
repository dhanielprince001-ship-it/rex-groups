import { Link } from 'react-router-dom'
import { EMAIL, PHONE_DISPLAY, WHATSAPP_DISPLAY } from './siteConfig'

const UPDATED = 'December 16, 2026'
const SITE = 'therexgroups.com'

type Block = { heading: string; paragraphs?: string[]; items?: string[] }

function LegalLayout({
  title,
  intro,
  blocks,
}: {
  title: string
  intro: string
  blocks: Block[]
}) {
  return (
    <main className="section-wrap legal-page">
      <p className="eyebrow">LEGAL</p>
      <h1>{title}</h1>
      <p className="legal-updated">Last updated: {UPDATED}</p>
      <p className="legal-intro">{intro}</p>

      {blocks.map((block, index) => (
        <section key={block.heading}>
          <h2>
            {index + 1}. {block.heading}
          </h2>
          {block.paragraphs?.map((text) => (
            <p key={text}>{text}</p>
          ))}
          {block.items && (
            <ul>
              {block.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
        </section>
      ))}

      <nav className="legal-links" aria-label="Legal pages">
        <Link to="/privacy">Privacy Policy</Link>
        <Link to="/terms">Terms of Service</Link>
        <Link to="/refunds">Refund &amp; Dispute Policy</Link>
      </nav>
    </main>
  )
}

const contactBlock: Block = {
  heading: 'Contact us',
  paragraphs: [
    `Questions about this page? Email ${EMAIL}, call ${PHONE_DISPLAY}, or WhatsApp ${WHATSAPP_DISPLAY}.`,
  ],
}

export function PrivacyPolicy() {
  return (
    <LegalLayout
      title="Privacy Policy"
      intro={`Rex Groups ("we", "us") runs ${SITE}, including our digital services and our marketplace. This policy explains what personal information we collect, why, and the choices you have. We handle personal data in line with the Nigeria Data Protection Act 2023.`}
      blocks={[
        {
          heading: 'Information we collect',
          items: [
            'Account details: your name, email address and password (passwords are handled by our sign-in provider and are never visible to us).',
            'Order details: items bought, delivery address, phone number and delivery location.',
            'Seller details: store name, products, images, and for verification, your legal name and bank account details.',
            'Messages and enquiries you send through our contact form, WhatsApp, or marketplace enquiries.',
            'Project requests and quotes you submit for our digital services.',
            'Basic technical data such as device type and pages visited, used to keep the site working and secure.',
          ],
        },
        {
          heading: 'How we use your information',
          items: [
            'To create and manage your account and sign you in.',
            'To process orders, payments, deliveries, refunds and payouts to sellers.',
            'To verify sellers and help prevent fraud and scams.',
            'To send order updates, receipts and important service emails.',
            'To reply to your messages and deliver the digital services you request.',
            'To improve, secure and troubleshoot the site.',
          ],
        },
        {
          heading: 'Payments',
          paragraphs: [
            'Card, bank transfer and other payments are processed by Paystack. We never see or store your full card number or PIN. Paystack handles that information under its own privacy policy. We keep a record of each payment (amount, reference and status) so we can confirm orders and process refunds.',
          ],
        },
        {
          heading: 'Who we share information with',
          paragraphs: [
            'We do not sell your personal information. We share only what is needed with trusted providers that help us run the service:',
          ],
          items: [
            'Paystack, for payments, refunds and seller verification.',
            'Google Firebase, for sign-in and for storing account and order data.',
            'Cloudinary, for storing product and store images.',
            'Email services (such as Resend and EmailJS), for sending receipts, alerts and contact messages.',
            'Vercel, which hosts our website and provides simple visitor statistics (pages viewed, country and device type) without cookies and without following you across other sites.',
            'Sellers, who receive the buyer name, phone number and delivery address for orders they must fulfil.',
            'Authorities, where the law requires it or to protect against fraud or harm.',
          ],
        },
        {
          heading: 'Cookies and local storage',
          paragraphs: [
            'We use small files and your browser storage to keep you signed in, remember your light or dark theme, keep your cart, and let the site work offline. We do not use them to show you third-party advertising. You can clear this data in your browser settings, but parts of the site may then stop working as expected.',
          ],
        },
        {
          heading: 'How long we keep information',
          paragraphs: [
            'We keep account and order records for as long as your account is active and for the period needed to meet legal, tax, fraud-prevention and dispute requirements. When information is no longer needed, we delete or anonymise it.',
          ],
        },
        {
          heading: 'Security',
          paragraphs: [
            'We use secure connections (HTTPS), access controls and trusted providers to protect your data. No online service is completely risk-free, so please use a strong password and keep it private.',
          ],
        },
        {
          heading: 'Your rights',
          paragraphs: [
            'You can ask to see the personal information we hold about you, correct it, or have it deleted, and you can object to certain uses. We may need to keep some records where the law requires it. To make a request, contact us using the details below. You also have the right to complain to the Nigeria Data Protection Commission.',
          ],
        },
        {
          heading: 'Children',
          paragraphs: [
            'Our services are not intended for children under 18. We do not knowingly collect personal information from children.',
          ],
        },
        {
          heading: 'Changes to this policy',
          paragraphs: [
            'We may update this policy from time to time. The date at the top shows when it last changed. Continuing to use the site after a change means you accept the updated policy.',
          ],
        },
        contactBlock,
      ]}
    />
  )
}

export function TermsOfService() {
  return (
    <LegalLayout
      title="Terms of Service"
      intro={`These terms apply when you use ${SITE}, including our digital services and the Rex Groups marketplace. By using the site you agree to them. If you do not agree, please do not use it.`}
      blocks={[
        {
          heading: 'Who we are',
          paragraphs: [
            'Rex Groups provides digital and technology services (such as websites and business systems) and operates an online marketplace where independent sellers list products for buyers.',
          ],
        },
        {
          heading: 'Your account',
          items: [
            'You must be at least 18 and give accurate information.',
            'You are responsible for your password and for everything done through your account.',
            'Tell us straight away if you think someone else has used your account.',
            'We may suspend or close accounts that break these terms or put others at risk.',
          ],
        },
        {
          heading: 'Our digital services',
          paragraphs: [
            'When you request a project, we will send a quote that describes the work and price. Work begins once you accept the quote and any required payment is made. Changes outside the agreed scope may be quoted separately.',
          ],
        },
        {
          heading: 'The marketplace',
          paragraphs: [
            'Rex Groups provides the platform. Products are sold by independent sellers, who are responsible for their listings, stock, quality, packaging and delivery. We do not own or hold the goods.',
          ],
          items: [
            'Prices are in Nigerian naira (NGN). Delivery fees are set by each seller per location and are shown before you pay.',
            'An order is confirmed once payment is successful.',
            'Sellers may be asked to verify their identity and bank account name before they can receive payouts.',
            'The platform charges sellers a commission on product sales. Delivery fees are paid in full to the seller.',
          ],
        },
        {
          heading: 'Payments and buyer protection',
          paragraphs: [
            'Payments are processed securely by Paystack. To protect buyers, we hold the seller’s payout until you confirm delivery, or until the hold period ends with no dispute. Please confirm delivery once you have received and checked your order.',
          ],
        },
        {
          heading: 'Seller responsibilities',
          items: [
            'List only genuine items you are allowed to sell, with accurate descriptions, prices and photos.',
            'Ship orders promptly and keep buyers informed.',
            'Do not sell illegal, counterfeit, stolen or dangerous goods.',
            'Do not ask buyers to pay outside the platform.',
            'Rex Groups may remove listings or stores, and hold or reverse payouts, in cases of fraud, repeated complaints or breach of these terms.',
          ],
        },
        {
          heading: 'Acceptable use',
          items: [
            'Do not use the site for fraud, scams, harassment or anything unlawful.',
            'Do not try to break, overload or gain unauthorised access to the site or other users’ data.',
            'Do not post false reviews or ratings. Ratings are only allowed after a delivered order.',
          ],
        },
        {
          heading: 'Refunds and disputes',
          paragraphs: [
            'Refunds and disputes are handled under our Refund & Dispute Policy, which forms part of these terms.',
          ],
        },
        {
          heading: 'Content and intellectual property',
          paragraphs: [
            'The Rex Groups name, logo and site design belong to us. Sellers keep ownership of their product content but give us permission to display it on the platform. Our digital work for clients is owned as agreed in the project quote.',
          ],
        },
        {
          heading: 'Our responsibility',
          paragraphs: [
            'We work to keep the site available and accurate, but we cannot guarantee it will always be uninterrupted or error-free. To the extent the law allows, we are not responsible for losses caused by sellers’ goods or conduct, delays by couriers or payment providers, or events outside our control. Nothing in these terms limits rights you have under Nigerian consumer law.',
          ],
        },
        {
          heading: 'Governing law',
          paragraphs: [
            'These terms are governed by the laws of the Federal Republic of Nigeria. We will first try to resolve any dispute with you in good faith.',
          ],
        },
        {
          heading: 'Changes to these terms',
          paragraphs: [
            'We may update these terms from time to time. The date at the top shows the latest version. Continuing to use the site means you accept the changes.',
          ],
        },
        contactBlock,
      ]}
    />
  )
}

export function RefundPolicy() {
  return (
    <LegalLayout
      title="Refund & Dispute Policy"
      intro="We want every marketplace order to go smoothly. This page explains when you can get your money back and how disputes are handled."
      blocks={[
        {
          heading: 'When you can ask for a refund',
          items: [
            'You did not receive your order.',
            'The item is not as described, is damaged, or is the wrong item.',
            'The seller cancelled the order after you paid.',
            'You were charged but the order was not confirmed.',
          ],
        },
        {
          heading: 'How to ask',
          paragraphs: [
            `Open the order in My orders and report the problem, or email ${EMAIL} with your order details and, where possible, photos. Please contact us as soon as you notice the problem and before you confirm delivery.`,
          ],
        },
        {
          heading: 'Buyer protection',
          paragraphs: [
            'The seller’s payout is held until you confirm delivery or the hold period ends. If you raise a dispute in that time, the payout stays on hold while we review it. Please do not confirm delivery until you have received and checked your order.',
          ],
        },
        {
          heading: 'How disputes are reviewed',
          items: [
            'We ask both the buyer and the seller to explain what happened.',
            'We may ask for photos, delivery proof or chat history.',
            'We decide whether to issue a full refund, a partial refund, or release the payout to the seller.',
            'We aim to respond quickly, and tell you the result by email.',
          ],
        },
        {
          heading: 'How refunds are paid',
          paragraphs: [
            'Approved refunds are sent back through Paystack to your original payment method. A refund can be full or partial, and you can see its progress in My orders. It can take several business days to appear in your bank account, depending on your bank.',
          ],
        },
        {
          heading: 'Delivery fees',
          paragraphs: [
            'Delivery fees are refunded when the order is not delivered or the seller is at fault. If you simply change your mind after delivery, the delivery fee may not be refundable.',
          ],
        },
        {
          heading: 'When a refund may be refused',
          items: [
            'The problem was reported after you confirmed delivery or after the dispute period.',
            'The item was damaged by you after delivery.',
            'The request is fraudulent or the information given is false.',
          ],
        },
        {
          heading: 'Digital services',
          paragraphs: [
            'Refunds for our digital services follow the terms in your accepted project quote, including payments for work that has already been completed.',
          ],
        },
        contactBlock,
      ]}
    />
  )
}
