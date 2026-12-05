import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react'

import { useAuth } from './AuthPanel'
import { useStaffRole } from './bds/useStaffRole'
import './admin-golive.css'

type Check = { id: string; label: string; status: 'ok' | 'warn' | 'fail'; detail: string }

type State = {
  mode: 'live' | 'test' | 'unknown' | 'missing'
  payoutHoldDays: number | null
  checks: Check[]
  ticks: Record<string, boolean>
}

// Things only a person can confirm. Ticks are saved so you can come back later.
const SECTIONS: Array<{ title: string; items: Array<{ id: string; text: string }> }> = [
  {
    title: '1. Paystack account (the legal owner does this)',
    items: [
      { id: 'owner-adult', text: 'The account is opened by the real owner of the business, an adult using their own ID, BVN and bank account.' },
      { id: 'compliance', text: 'Paystack compliance is complete and the dashboard says the business is live.' },
      { id: 'account-type', text: 'Account type chosen. Starter is for unregistered businesses; a marketplace that holds sellers’ money is usually better as a Registered business. Ask Paystack support which fits.' },
      { id: 'settlement', text: 'Settlement bank account is added in the owner’s name.' },
    ],
  },
  {
    title: '2. Your own rules and pages',
    items: [
      { id: 'terms', text: 'Terms of sale, privacy policy and refund policy are published and linked.' },
      { id: 'seller-terms', text: 'Sellers have agreed how long payouts are held and how disputes work.' },
      { id: 'who-pays-sellers', text: 'You know who sends payouts to sellers and from which bank account (it is done by hand today).' },
    ],
  },
  {
    title: '3. Switch from test to live',
    items: [
      { id: 'live-key', text: 'Copied the LIVE secret key from Paystack (Settings, API Keys & Webhooks, live mode).' },
      { id: 'env-key', text: 'In Vercel, set PAYSTACK_SECRET_KEY to the live key (starts with sk_live_).' },
      { id: 'env-url', text: 'In Vercel, set APP_BASE_URL to your real https:// address.' },
      { id: 'webhook', text: 'In Paystack LIVE settings, set the webhook URL to https://YOUR-SITE/api/paystack-webhook (live and test webhooks are separate).' },
      { id: 'env-switch', text: 'In Vercel, set PAYMENTS_GO_LIVE to yes, then redeploy.' },
    ],
  },
  {
    title: '4. Prove it with a small real order',
    items: [
      { id: 'real-order', text: 'Paid a small real order yourself. It shows as Paid and the payout shows as Held.' },
      { id: 'real-refund', text: 'Refunded that order from the admin dashboard and saw the refund go through.' },
      { id: 'real-payout', text: 'Practised the payout steps: Release, send the transfer by bank, then Mark paid with the reference.' },
    ],
  },
  {
    title: '5. After going live',
    items: [
      { id: 'settlement-check', text: 'First settlement reached the bank account.' },
      { id: 'daily-job', text: 'Daily “payouts ready” notice is arriving.' },
      { id: 'keep-test', text: 'Kept the test key safe for trying new features without real money.' },
    ],
  },
]

const MODE_LABEL: Record<State['mode'], string> = {
  live: 'LIVE: real money',
  test: 'TEST: no real money',
  unknown: 'Key not recognised',
  missing: 'No key set',
}

export default function GoLiveChecklist() {
  const { user } = useAuth()
  const { role } = useStaffRole()
  const isAdmin = role === 'admin'

  const [state, setState] = useState<State | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)

  const call = useCallback(
    async (body?: Record<string, unknown>) => {
      if (!user) throw new Error('Please sign in again.')

      const token = await user.getIdToken()
      const response = await fetch(body ? '/api/admin-marketplace' : '/api/admin-marketplace?goLive=1', {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      })
      const data = await response.json().catch(() => ({}))

      if (!response.ok) throw new Error(data.error || 'Something went wrong.')

      return data
    },
    [user],
  )

  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false

    call()
      .then((data) => !cancelled && setState(data as State))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : 'Could not load.'))

    return () => {
      cancelled = true
    }
  }, [isAdmin, call])

  if (!isAdmin) return null

  async function tick(id: string, done: boolean) {
    setState((current) => (current ? { ...current, ticks: { ...current.ticks, [id]: done } } : current))

    try {
      await call({ action: 'golive-tick', id, done })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save that tick.')
      setState((current) => (current ? { ...current, ticks: { ...current.ticks, [id]: !done } } : current))
    }
  }

  const total = SECTIONS.reduce((sum, section) => sum + section.items.length, 0)
  const done = state ? SECTIONS.reduce((sum, section) => sum + section.items.filter((item) => state.ticks[item.id]).length, 0) : 0
  const failing = state?.checks.filter((check) => check.status === 'fail').length ?? 0

  return (
    <section className="gl" aria-label="Payments go-live checklist">
      <div className="gl-head">
        <div>
          <h3>Payments go-live checklist</h3>
          <p>Check your setup and tick off each step before taking real payments.</p>
        </div>

        {state && (
          <span className={`gl-mode gl-mode-${state.mode}`} role="status">
            {MODE_LABEL[state.mode]}
          </span>
        )}
      </div>

      {error && (
        <p className="gl-error" role="alert">
          {error}
        </p>
      )}

      {state && (
        <>
          <ul className="gl-checks">
            {state.checks.map((check) => (
              <li key={check.id} className={`gl-${check.status}`}>
                {check.status === 'ok' ? (
                  <CheckCircle2 size={18} aria-label="OK" />
                ) : check.status === 'warn' ? (
                  <AlertTriangle size={18} aria-label="Warning" />
                ) : (
                  <XCircle size={18} aria-label="Needs fixing" />
                )}
                <div>
                  <b>{check.label}</b>
                  <small>{check.detail}</small>
                </div>
              </li>
            ))}
          </ul>

          <p className="gl-payout-note">
            Payouts to sellers are done by hand: money from buyers is collected by Paystack, you release the payout
            in the dashboard, send the transfer from your bank, then mark it paid with the reference.
            {state.payoutHoldDays ? ` Payouts auto-release after ${state.payoutHoldDays} days.` : ''}
          </p>

          <button type="button" className="gl-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? 'Hide' : 'Show'} the step-by-step checklist ({done}/{total} done{failing ? `, ${failing} setting${failing > 1 ? 's' : ''} to fix` : ''})
          </button>

          {open && (
            <div className="gl-sections">
              {SECTIONS.map((section) => (
                <fieldset key={section.title}>
                  <legend>{section.title}</legend>
                  {section.items.map((item) => (
                    <label key={item.id}>
                      <input
                        type="checkbox"
                        checked={Boolean(state.ticks[item.id])}
                        onChange={(event) => void tick(item.id, event.target.checked)}
                      />
                      <span>{item.text}</span>
                    </label>
                  ))}
                </fieldset>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
