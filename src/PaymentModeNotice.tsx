import { useEffect, useState } from 'react'

type Mode = 'test' | 'live' | 'off'

// Shown at checkout. In test mode it warns that no real money is taken; when
// payments are not open it says so, instead of failing after the buyer tries.
export default function PaymentModeNotice() {
  const [mode, setMode] = useState<Mode | null>(null)

  useEffect(() => {
    let cancelled = false

    fetch('/api/admin-marketplace?paymentMode=1')
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled && data && ['test', 'live', 'off'].includes(data.mode)) {
          setMode(data.mode as Mode)
        }
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [])

  if (!mode || mode === 'live') return null

  return (
    <p className={`pay-mode pay-mode-${mode}`} role="status">
      {mode === 'test'
        ? 'Test mode: no real money is taken. Do not enter your real card details.'
        : 'Online payments are not open yet. You can place an order, but payment will not work until we go live.'}
    </p>
  )
}
