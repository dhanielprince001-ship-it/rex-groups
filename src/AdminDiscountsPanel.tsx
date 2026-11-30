
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useAuth } from './AuthPanel'

interface CodeRow {
  id: string
  code: string
  type: 'percent' | 'fixed'
  value: number
  minOrder?: number
  maxUses?: number
  usedCount?: number
  oncePerCustomer?: boolean
  active?: boolean
  expiresAt?: { seconds?: number } | null
}

// Owner tool: create and switch off discount codes. The platform pays for discounts;
// sellers are still paid their normal amount.
export default function AdminDiscountsPanel() {
  const { user } = useAuth()
  const [rows, setRows] = useState<CodeRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [ok, setOk] = useState('')
  const [busy, setBusy] = useState(false)

  const [code, setCode] = useState('')
  const [type, setType] = useState<'percent' | 'fixed'>('percent')
  const [value, setValue] = useState('')
  const [minOrder, setMinOrder] = useState('')
  const [maxUses, setMaxUses] = useState('')
  const [expiresAt, setExpiresAt] = useState('')
  const [oncePerCustomer, setOncePerCustomer] = useState(true)

  const call = useCallback(
    async (method: 'GET' | 'PATCH', body?: Record<string, unknown>) => {
      if (!user) throw new Error('Please sign in.')
      const token = await user.getIdToken()
      const response = await fetch(method === 'GET' ? '/api/admin-marketplace?discounts=1' : '/api/admin-marketplace', {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      })
      const data = (await response.json().catch(() => ({}))) as { codes?: CodeRow[]; error?: string }
      if (!response.ok) throw new Error(data.error || 'Request failed.')
      return data
    },
    [user],
  )

  const load = useCallback(async () => {
    try {
      const data = await call('GET')
      setRows((data.codes ?? []).sort((a, b) => a.code.localeCompare(b.code)))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load codes.')
    } finally {
      setLoading(false)
    }
  }, [call])

  useEffect(() => {
    void load()
  }, [load])

  async function save(payload: Record<string, unknown>, success: string) {
    setBusy(true)
    setError('')
    setOk('')
    try {
      await call('PATCH', { action: 'discount-save', ...payload })
      setOk(success)
      await load()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault()
    const done = await save({ code, type, value: Number(value), minOrder, maxUses, expiresAt, oncePerCustomer, active: true }, `Code ${code.toUpperCase()} saved.`)
    if (done) {
      setCode('')
      setValue('')
      setMinOrder('')
      setMaxUses('')
      setExpiresAt('')
    }
  }

  const describe = (row: CodeRow) => (row.type === 'percent' ? `${row.value}% off` : `₦${row.value.toLocaleString()} off`)

  return (
    <div>
      <h3>Discount codes</h3>
      <p>
        Buyers enter a code at checkout. <strong>You pay for the discount</strong>: sellers are still paid their normal
        amount, so keep discounts smaller than your commission.
      </p>

      <form onSubmit={create} style={{ display: 'grid', gap: 10, maxWidth: 460 }}>
        <label>Code
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={20} placeholder="WELCOME10" required />
        </label>
        <label>Type
          <select value={type} onChange={(e) => setType(e.target.value as 'percent' | 'fixed')}>
            <option value="percent">Percent off products (1 to 90)</option>
            <option value="fixed">Fixed amount off (₦)</option>
          </select>
        </label>
        <label>{type === 'percent' ? 'Percent' : 'Amount (₦)'}
          <input inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value.replace(/[^\d.]/g, ''))} required />
        </label>
        <label>Minimum products total (₦, optional)
          <input inputMode="numeric" value={minOrder} onChange={(e) => setMinOrder(e.target.value.replace(/\D/g, ''))} />
        </label>
        <label>Maximum uses in total (optional, empty = unlimited)
          <input inputMode="numeric" value={maxUses} onChange={(e) => setMaxUses(e.target.value.replace(/\D/g, ''))} />
        </label>
        <label>Expires on (optional)
          <input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </label>
        <label>
          <input type="checkbox" checked={oncePerCustomer} onChange={(e) => setOncePerCustomer(e.target.checked)} /> One use per customer
        </label>
        <button type="submit" disabled={busy || !code || !value}>{busy ? 'Saving…' : 'Save code'}</button>
      </form>

      {error && <p className="admin-error" role="alert">{error}</p>}
      {ok && <p className="admin-success" role="status">{ok}</p>}
      {loading && <p>Loading…</p>}

      <table className="admin-market-table">
        <thead><tr><th>Code</th><th>Offer</th><th>Rules</th><th>Used</th><th>Status</th><th /></tr></thead>
        <tbody>
          {rows.length === 0 && !loading && <tr><td colSpan={6}>No codes yet.</td></tr>}
          {rows.map((row) => {
            const expired = !!row.expiresAt?.seconds && row.expiresAt.seconds * 1000 < Date.now()

            return (
              <tr key={row.id}>
                <td><strong>{row.code}</strong></td>
                <td>{describe(row)}</td>
                <td>
                  {row.minOrder ? `Min ₦${row.minOrder.toLocaleString()}. ` : ''}
                  {row.oncePerCustomer === false ? 'Reusable. ' : 'One per customer. '}
                  {row.expiresAt?.seconds ? `Ends ${new Date(row.expiresAt.seconds * 1000).toLocaleDateString()}.` : ''}
                </td>
                <td>{row.usedCount ?? 0}{row.maxUses ? ` / ${row.maxUses}` : ''}</td>
                <td>{expired ? 'Expired' : row.active === false ? 'Off' : 'Active'}</td>
                <td>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void save(
                        {
                          code: row.code,
                          type: row.type,
                          value: row.value,
                          minOrder: row.minOrder ?? 0,
                          maxUses: row.maxUses ?? 0,
                          expiresAt: row.expiresAt?.seconds ? new Date(row.expiresAt.seconds * 1000).toISOString().slice(0, 10) : '',
                          oncePerCustomer: row.oncePerCustomer !== false,
                          active: row.active === false,
                        },
                        row.active === false ? `${row.code} switched on.` : `${row.code} switched off.`,
                      )
                    }
                  >
                    {row.active === false ? 'Turn on' : 'Turn off'}
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
