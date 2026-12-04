import { lazy, Suspense, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  ArrowRight,
  ArrowUpRight,
  Code2,
  ShoppingBag,
  Workflow,
  Settings,
  Mail,
  Phone,
  MapPin,
  Sparkles,
  Store,
} from 'lucide-react'

import { addDoc, collection, serverTimestamp } from 'firebase/firestore'
import { db } from './firebase'
import { AuthSection, useAuth } from './AuthPanel'
import { useStaffRole } from './bds/useStaffRole'
import Reviews from './Reviews'
import {
  EMAIL,
  WHATSAPP,
  PHONE_DISPLAY,
  EMAILJS_SERVICE_ID,
  EMAILJS_TEMPLATE_ID,
  EMAILJS_PUBLIC_KEY,
} from './siteConfig'

// The admin area is large and only staff use it, so it loads on demand.
const AdminDashboard = lazy(() => import('./AdminDashboard'))

const ENQUIRY_COOLDOWN_MS = 60_000
const ENQUIRY_MIN_FILL_MS = 3_000
const ENQUIRY_LAST_KEY = 'rex-enquiry-last'

const SERVICE_OPTIONS = [
  'Website Development',
  'E-commerce Solutions',
  'Business Digital Solutions',
  'Maintenance & Support',
  'Other / Not sure yet',
]

const SERVICES: {
  icon: typeof Code2
  number: string
  title: string
  text: string
  to?: string
}[] = [
  {
    icon: Code2,
    number: '01',
    title: 'Website Development',
    text: 'Fast, responsive websites that make your business look credible and help customers take action.',
  },
  {
    icon: ShoppingBag,
    number: '02',
    title: 'E-commerce Solutions',
    text: 'Online storefronts that help you present products, receive enquiries and manage orders.',
  },
  {
    icon: Workflow,
    number: '03',
    title: 'Business Digital Solutions',
    text: 'Practical digital tools and workflows that reduce repetitive work and keep operations organised.',
    to: '/business-digital-solutions',
  },
  {
    icon: Settings,
    number: '04',
    title: 'Maintenance & Support',
    text: 'Ongoing updates, improvements and support to keep your digital presence running smoothly.',
  },
]

const PROJECTS = [
  {
    tone: 'fashion',
    tag: 'E-COMMERCE CONCEPT',
    title: 'Modern Fashion Store',
    desc: 'A clean online shopping experience concept for a growing fashion brand.',
    mock: {
      brand: 'ATELIER / 01',
      headline: 'Style your story.',
      cta: 'DISCOVER THE COLLECTION',
      url: 'atelier.co',
      nav: ['New', 'Women', 'Men'],
      button: 'Shop now',
      blocks: [
        { title: 'Linen Shirt', meta: '₦18,500' },
        { title: 'Wide Trousers', meta: '₦24,000' },
        { title: 'Canvas Tote', meta: '₦9,800' },
      ],
    },
  },
  {
    tone: 'beauty',
    tag: 'SERVICE BUSINESS CONCEPT',
    title: 'Beauty Studio Website',
    desc: 'A polished service website concept with clear services and booking enquiries.',
    mock: {
      brand: 'THE BEAUTY ROOM',
      headline: 'Your time to glow.',
      cta: 'EXPLORE OUR SERVICES',
      url: 'thebeautyroom.co',
      nav: ['Services', 'Prices', 'Book'],
      button: 'Book now',
      blocks: [
        { title: 'Facial', meta: '60 min' },
        { title: 'Lashes', meta: '90 min' },
        { title: 'Nails', meta: '45 min' },
      ],
    },
  },
  {
    tone: 'business',
    tag: 'CORPORATE CONCEPT',
    title: 'Business Landing Page',
    desc: 'A focused digital presence concept for a professional service company.',
    mock: {
      brand: 'NORTHSTAR CO.',
      headline: 'Move business forward.',
      cta: 'BUILT FOR WHAT IS NEXT',
      url: 'northstar.co',
      nav: ['About', 'Services', 'Contact'],
      button: 'Get in touch',
      blocks: [
        { title: 'Strategy', meta: 'Clear plans' },
        { title: 'Delivery', meta: 'On time' },
        { title: 'Support', meta: 'Ongoing' },
      ],
    },
  },
]

const PROCESS = [
  {
    n: '01',
    title: 'Understand',
    text: 'We learn about your business, goals and the people you want to reach.',
  },
  {
    n: '02',
    title: 'Plan & design',
    text: 'We shape the right approach and map out a clear digital experience.',
  },
  {
    n: '03',
    title: 'Build',
    text: 'We develop, test and refine the solution across screen sizes.',
  },
  {
    n: '04',
    title: 'Support',
    text: 'We help you launch confidently and plan what comes next.',
  },
]


function getEnquirySource() {
  try {
    const params = new URLSearchParams(window.location.search)

    const campaignSource =
      params.get('utm_source') ||
      params.get('source')

    if (campaignSource) {
      return campaignSource.slice(0, 100)
    }

    if (document.referrer) {
      return new URL(document.referrer).hostname
    }

    return 'Direct'
  } catch {
    return 'Unknown'
  }
}

export default function HomePage() {
  const { user } = useAuth()
  const { role: staffRole } = useStaffRole()
  const { hash } = useLocation()
  // The admin area is only part of the page for staff, or when someone
  // opens it directly with /#admin (so admins can still sign in to reach it).
  const showAdmin = staffRole !== '' || hash === '#admin'

  const [sent, setSent] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [contactError, setContactError] = useState('')
  // When the form appeared: real people take a few seconds, bots do not.
  const openedAt = useRef(Date.now())

  async function handleContact(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()

    const form = e.currentTarget
    const data = new FormData(form)

    const field = (key: string) =>
      String(data.get(key) ?? '').trim()

    const name = field('name')
    const email = field('email')
    const phone = field('phone')
    const business = field('business')
    const customerType = field('customerType')
    const service = field('service')
    const message = field('message')

    setSent(false)
    setContactError('')

    // Spam guard 1: a hidden field real visitors never see or fill in.
    // Bots fill it, so we quietly pretend it worked and send nothing.
    if (field('website')) {
      setSent(true)
      form.reset()
      return
    }

    // Spam guard 2: submitted faster than a person could type it.
    if (Date.now() - openedAt.current < ENQUIRY_MIN_FILL_MS) {
      setContactError('Please review your details for a moment, then send again.')
      return
    }

    // Spam guard 3: one enquiry per minute from the same browser.
    try {
      const last = Number(localStorage.getItem(ENQUIRY_LAST_KEY) || 0)

      if (Date.now() - last < ENQUIRY_COOLDOWN_MS) {
        setContactError('You just sent an enquiry. Please wait a minute before sending another.')
        return
      }
    } catch {
      // Storage unavailable: skip the cooldown rather than block a real visitor.
    }

    if (!db) {
      setContactError(
        'The enquiry service is not available right now. Please email us directly.',
      )
      return
    }

    if (
      !name ||
      !email ||
      !customerType ||
      !service ||
      !message
    ) {
      setContactError('Please complete all required fields.')
      return
    }

    setSubmitting(true)

    const source = getEnquirySource()

    try {
      await addDoc(collection(db, 'enquiries'), {
        name,
        email,
        phone,
        business,
        customerType,
        service,
        message,
        source,
        ...(user ? { userId: user.uid } : {}),
        status: 'Pending',
        createdAt: serverTimestamp(),
      })

      try {
        const emailResponse = await fetch(
          'https://api.emailjs.com/api/v1.0/email/send',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              service_id: EMAILJS_SERVICE_ID,
              template_id: EMAILJS_TEMPLATE_ID,
              user_id: EMAILJS_PUBLIC_KEY,
              template_params: {
                name,
                email,
                phone: phone || 'Not provided',
                business: business || 'Not provided',
                customer_type: customerType,
                service,
                source,
                message,
                title: 'New Customer Enquiry',
                time: new Date().toLocaleString(),
              },
            }),
          },
        )

        if (!emailResponse.ok) {
          const errorText = await emailResponse.text()
          throw new Error(errorText || 'Email notification failed')
        }

        console.info('Email notification sent successfully.')
      } catch (emailError) {
        console.error('EmailJS notification failed:', emailError)
      }

      try {
        localStorage.setItem(ENQUIRY_LAST_KEY, String(Date.now()))
      } catch {
        // Ignore: the cooldown is only a convenience guard.
      }

      setSent(true)
      form.reset()
      openedAt.current = Date.now()
    } catch (error) {
      console.error('Enquiry submission failed:', error)

      setContactError(
        'We could not submit your enquiry. Please try again or email us directly.',
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
        <section className="hero section-wrap" id="home">
          <div className="hero-copy">
            <div className="eyebrow">
              <span className="status-dot" aria-hidden="true" />
              DIGITAL SOLUTIONS FOR AMBITIOUS BUSINESSES
            </div>

            <h1>
              Build beyond
              <br />
              <span>what's possible.</span>
            </h1>

            <p className="hero-lead">
              We help businesses move forward with thoughtful technology,
              powerful digital experiences and solutions built for growth.
            </p>

            <div className="hero-buttons">
              <a className="button button-primary" href="#contact">
                Start a project
                <ArrowUpRight size={17} aria-hidden="true" />
              </a>

              <a className="text-link" href="#services">
                Explore what we do
                <ArrowRight size={16} aria-hidden="true" />
              </a>
            </div>

            <div className="hero-footnote">
              <span>01 / 04</span>
              <span>INNOVATION WITH PURPOSE</span>
            </div>
          </div>

          <div
            className="hero-art"
            role="img"
            aria-label="Abstract digital architecture artwork"
          >
            <div className="art-orbit orbit-one" />
            <div className="art-orbit orbit-two" />
            <div className="art-core">
              <span>R</span>
            </div>
            <div className="art-line line-one" />
            <div className="art-line line-two" />

            <div className="art-label label-top">
              <Sparkles size={14} aria-hidden="true" />
              IDEAS INTO IMPACT
            </div>

            <div className="art-label label-bottom">
              REX GROUPS <span>— EST. 2026</span>
            </div>

            <div className="art-index">RG / 001</div>
          </div>
        </section>

        <section className="trust-strip" aria-label="Our values">
          <div className="section-wrap strip-inner">
            <span>
              BUILT FOR THE NEXT GENERATION OF BUSINESS
            </span>

            <div>
              <b>CLARITY</b><i />
              <b>CREATIVITY</b><i />
              <b>TECHNOLOGY</b><i />
              <b>GROWTH</b>
            </div>
          </div>
        </section>

        <section className="section-wrap section-block" id="about">
          <div className="section-kicker">
            01 — WHO WE ARE
          </div>

          <div className="about-grid">
            <h2>
              Technology should
              <br />
              make business <em>better.</em>
            </h2>

            <div className="about-copy">
              <p>
                Rex Groups is a technology-focused company helping small
                businesses build a stronger digital presence and work smarter.
              </p>

              <p>
                We bring strategy, design and development together to create
                useful digital experiences — with a long-term vision to build
                technology products that serve businesses across the world.
              </p>

              <a className="inline-link" href="#contact">
                Get to know us
                <ArrowUpRight size={16} aria-hidden="true" />
              </a>
            </div>
          </div>

          <div className="stats-row">
            <div>
              <strong>01</strong>
              <span>Clear, practical thinking</span>
            </div>

            <div>
              <strong>02</strong>
              <span>Designed around people</span>
            </div>

            <div>
              <strong>03</strong>
              <span>Built to keep improving</span>
            </div>
          </div>
        </section>

        <section className="services-section" id="services">
          <div className="section-wrap section-block">
            <div className="section-kicker">
              02 — WHAT WE DO
            </div>

            <div className="section-heading">
              <h2>
                Digital tools for
                <br />
                <em>real-world growth.</em>
              </h2>

              <p>
                From your first website to smarter business workflows, we help
                turn good ideas into useful digital experiences.
              </p>
            </div>

            <div className="service-grid">
              {SERVICES.map(
                ({ icon: Icon, number, title, text, to }) => (
                  <article className="service-card" key={number}>
                    <div className="service-top">
                      <span>{number}</span>
                      <Icon
                        size={23}
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                    </div>

                    <h3>{title}</h3>
                    <p>{text}</p>

                    {to ? (
                      <Link
                        to={to}
                        aria-label={`Learn more about ${title}`}
                      >
                        <ArrowUpRight
                          size={18}
                          aria-hidden="true"
                        />
                      </Link>
                    ) : (
                      <a
                        href="#contact"
                        aria-label={`Enquire about ${title}`}
                      >
                        <ArrowUpRight
                          size={18}
                          aria-hidden="true"
                        />
                      </a>
                    )}
                  </article>
                ),
              )}
            </div>
          </div>
        </section>

        <section className="section-wrap section-block" id="work">
          <div className="section-kicker">
            03 — SELECTED CONCEPTS
          </div>

          <div className="section-heading">
            <h2>
              Ideas made <em>visible.</em>
            </h2>

            <p>
              These are demonstration concepts showing the kind of digital
              experiences Rex Groups aims to create. They are not presented
              as completed client projects.
            </p>
          </div>

          <p className="project-hint" aria-hidden="true">
            Swipe to see more →
          </p>

          <div
            className="project-grid"
            role="region"
            aria-label="Concept projects"
            tabIndex={0}
          >
            {PROJECTS.map((p, i) => (
              <article className="project-card" key={p.title}>
                <div
                  className={`project-visual ${p.tone}`}
                  aria-hidden="true"
                >
                  <div className="visual-window">
                    <div className="window-bar">
                      <i />
                      <i />
                      <i />
                      <em>{p.mock.url}</em>
                    </div>

                    <div className="mini-site">
                      <div className="mini-nav">
                        <strong>{p.mock.brand}</strong>
                        <span>
                          {p.mock.nav.map((item) => (
                            <i key={item}>{item}</i>
                          ))}
                        </span>
                      </div>

                      <div className="mini-hero">
                        <small>{p.mock.cta}</small>
                        <b>{p.mock.headline}</b>
                        <u className="mini-btn">{p.mock.button}</u>
                      </div>

                      <div className="mini-blocks">
                        {p.mock.blocks.map((block) => (
                          <div key={block.title}>
                            <i className="mini-tile" />
                            <span>{block.title}</span>
                            <small>{block.meta}</small>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <span className="project-number">
                    0{i + 1}
                  </span>
                </div>

                <div className="project-info">
                  <div>
                    <span>{p.tag}</span>
                    <h3>{p.title}</h3>
                    <p>{p.desc}</p>
                  </div>

                  <a
                    href="#contact"
                    aria-label={`Ask about a project like ${p.title}`}
                  >
                    <ArrowUpRight
                      size={20}
                      aria-hidden="true"
                    />
                  </a>
                </div>
              </article>
            ))}
          </div>

          <div className="live-block">
            <div className="section-kicker">LIVE WORK BY REX GROUPS</div>
            <p className="live-intro">
              Real software we built and run ourselves, not concepts.
            </p>

            <div className="live-grid">
              <article className="project-card">
                <div className="project-visual live" aria-hidden="true">
                  <div className="visual-window">
                    <div className="window-bar">
                      <i />
                      <i />
                      <i />
                      <em>rex-groups.vercel.app</em>
                    </div>

                    <div className="mini-site">
                      <div className="mini-nav">
                        <strong>REX MARKETPLACE</strong>
                        <span>
                          <i>Search</i>
                          <i>Cart</i>
                        </span>
                      </div>

                      <div className="mk-chips">
                        <b>All</b>
                        <i>Fashion</i>
                        <i>Tech</i>
                        <i>Home</i>
                      </div>

                      <div className="mk-products">
                        {[0, 1, 2, 3].map((n) => (
                          <div key={n}>
                            <i className="mini-tile" />
                            <u />
                            <u />
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <span className="project-number">LIVE</span>
                </div>

                <div className="project-info">
                  <div>
                    <span>LIVE PROJECT</span>
                    <h3>Rex Groups Marketplace</h3>
                    <p>
                      A working multi-seller marketplace with secure
                      payments, seller stores and order tracking.
                    </p>
                  </div>

                  <Link
                    to="/marketplace"
                    aria-label="Visit the live Rex Groups Marketplace"
                  >
                    <ArrowUpRight size={20} aria-hidden="true" />
                  </Link>
                </div>
              </article>

              <article className="project-card">
                <div className="project-visual dash" aria-hidden="true">
                  <div className="visual-window">
                    <div className="window-bar">
                      <i />
                      <i />
                      <i />
                      <em>admin overview</em>
                    </div>

                    <div className="mini-site">
                      <div className="mini-nav">
                        <strong>OVERVIEW</strong>
                        <span>
                          <i>Orders</i>
                          <i>Sellers</i>
                        </span>
                      </div>

                      <div className="db-kpis">
                        {['Sales', 'Customers', 'Orders'].map((label) => (
                          <div key={label}>
                            <small>{label}</small>
                            <u />
                          </div>
                        ))}
                      </div>

                      <div className="db-body">
                        <div className="db-bars">
                          {[40, 62, 48, 80, 58, 92, 70].map((h, i) => (
                            <span key={i} style={{ height: `${h}%` }} />
                          ))}
                        </div>

                        <div className="db-places">
                          {[90, 64, 38].map((w) => (
                            <div key={w}>
                              <span style={{ width: `${w}%` }} />
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <span className="project-number">LIVE</span>
                </div>

                <div className="project-info">
                  <div>
                    <span>BUILT FOR THE MARKETPLACE</span>
                    <h3>Admin Dashboard</h3>
                    <p>
                      A control centre for sales, orders, sellers and
                      customer support, used to run the marketplace.
                    </p>
                  </div>

                  <a
                    href="#contact"
                    aria-label="Ask about a dashboard like this"
                  >
                    <ArrowUpRight size={20} aria-hidden="true" />
                  </a>
                </div>
              </article>
            </div>
          </div>
        </section>

        <section className="process-section" id="process">
          <div className="section-wrap section-block">
            <div className="section-kicker">
              04 — HOW WE WORK
            </div>

            <div className="section-heading">
              <h2>
                Good work starts
                <br />
                with <em>good thinking.</em>
              </h2>

              <p>
                A straightforward process keeps every project focused,
                collaborative and moving in the right direction.
              </p>
            </div>

            <div className="process-grid">
              {PROCESS.map((s) => (
                <div key={s.n}>
                  <span>{s.n}</span>
                  <h3>{s.title}</h3>
                  <p>{s.text}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="contact-section" id="contact">
          <div className="section-wrap contact-grid">
            <div>
              <div className="section-kicker">
                05 — LET'S BUILD SOMETHING
              </div>

              <h2>
                Have a business
                <br />
                goal in <em>mind?</em>
              </h2>

              <p>
                Tell us what you're working on. Let's explore how technology
                can help you move forward.
              </p>

              <div className="contact-details">
                <a href={`mailto:${EMAIL}`}>
                  <Mail size={17} aria-hidden="true" />
                  {EMAIL}
                </a>

                <a
                  href={`https://wa.me/${WHATSAPP}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Phone size={17} aria-hidden="true" />
                  {PHONE_DISPLAY} (WhatsApp)
                </a>

                <span>
                  <MapPin size={17} aria-hidden="true" />
                  Nigeria · Working towards a global reach
                </span>
              </div>
            </div>

            <form
              className="contact-form"
              onSubmit={handleContact}
            >
              <div className="form-heading">
                Tell us about your project
                <ArrowUpRight size={18} aria-hidden="true" />
              </div>

              <label>
                Your name
                <input
                  name="name"
                  placeholder="Full name"
                  autoComplete="name"
                  maxLength={100}
                  required
                  disabled={submitting}
                />
              </label>

              <label>
                Email address
                <input
                  name="email"
                  type="email"
                  placeholder="you@example.com"
                  autoComplete="email"
                  maxLength={150}
                  required
                  disabled={submitting}
                />
              </label>

              <label>
                Phone number
                <span className="optional">(optional)</span>
                <input
                  name="phone"
                  type="tel"
                  placeholder="+234..."
                  autoComplete="tel"
                  maxLength={30}
                  disabled={submitting}
                />
              </label>

              <label>
                Are you enquiring as an individual or business?
                <select
                  name="customerType"
                  required
                  defaultValue=""
                  disabled={submitting}
                >
                  <option value="" disabled>
                    Select an option
                  </option>
                  <option value="Individual">Individual</option>
                  <option value="Company / Organisation">
                    Company / Organisation
                  </option>
                </select>
              </label>

              <label>
                Business name
                <span className="optional">(optional)</span>
                <input
                  name="business"
                  placeholder="Your business"
                  autoComplete="organization"
                  maxLength={120}
                  disabled={submitting}
                />
              </label>

              <label>
                Which service are you interested in?
                <select
                  name="service"
                  required
                  defaultValue=""
                  disabled={submitting}
                >
                  <option value="" disabled>
                    Select a service
                  </option>
                  {SERVICE_OPTIONS.map((service) => (
                    <option key={service} value={service}>
                      {service}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                Tell us about your project
                <textarea
                  name="message"
                  rows={4}
                  maxLength={1500}
                  placeholder="A little about your project..."
                  required
                  disabled={submitting}
                />
              </label>

              {/* Honeypot: hidden from people, tempting to bots. */}
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: '-9999px',
                  width: 1,
                  height: 1,
                  overflow: 'hidden',
                }}
              >
                <label>
                  Leave this field empty
                  <input
                    type="text"
                    name="website"
                    tabIndex={-1}
                    autoComplete="off"
                  />
                </label>
              </div>

              <button
                className="button button-primary submit-btn"
                type="submit"
                disabled={submitting}
              >
                {submitting ? 'Sending...' : 'Send enquiry'}
                {!submitting && (
                  <ArrowUpRight size={17} aria-hidden="true" />
                )}
              </button>

              {sent && (
                <small
                  className="form-note"
                  role="status"
                  aria-live="polite"
                >
                  Thank you! Your enquiry has been submitted successfully.
                  We'll be in touch.
                </small>
              )}

              {contactError && (
                <small className="form-note" role="alert">
                  {contactError}{' '}
                  <a className="note-link" href={`mailto:${EMAIL}`}>
                    {EMAIL}
                  </a>
                </small>
              )}

              <small className="form-note">
                Your enquiry will be securely submitted to Rex Groups
                for follow-up.
              </small>
            </form>
          </div>
        </section>

        <AuthSection />

        <section className="section-wrap section-block" id="marketplace-promo">
          <div className="market-teaser">
            <div className="market-teaser-icon" aria-hidden="true">
              <Store size={28} strokeWidth={1.5} />
            </div>

            <div className="market-teaser-copy">
              <div className="section-kicker">
                REX GROUPS MARKETPLACE
              </div>

              <h2>
                Sell your products <em>online.</em>
              </h2>

              <p>
                Open your own store on the Rex Groups marketplace, add
                your products and reach more customers.
              </p>
            </div>

            <Link className="button button-primary" to="/marketplace">
              Open the marketplace
              <ArrowUpRight size={17} aria-hidden="true" />
            </Link>
          </div>
        </section>

        <Reviews />

        {showAdmin && (
          <Suspense fallback={null}>
            <AdminDashboard />
          </Suspense>
        )}
    </>
  )
}
