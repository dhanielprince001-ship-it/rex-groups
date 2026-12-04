
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, TrendingDown, TrendingUp } from 'lucide-react'

import { useAuth } from './AuthPanel'
import { useStaffRole } from './bds/useStaffRole'
import './admin-overview.css'

type Point = { label: string; value: number }

type Overview = {
  partial: boolean
  revenue: {
    total: number
    commission: number
    thisMonth: number
    lastMonth: number
    change: number | null
    monthly: Point[]
  }
  customers: {
    registered: number
    buyers: number
    returning: number
    firstTime: number
  }
  orders: {
    total: number
    paid: number
    thisMonth: number
    lastMonth: number
    change: number | null
    trend: Point[]
  }
  recent: Array<{ name: string; product: string; amount: number; at: number }>
  locations: Array<{ place: string; count: number; share: number }>
  salesDaily: Array<{ label: string; sold: number; returns: number }>
  products: Array<{
    id: string
    name: string
    imageUrl: string
    price: number
    sold: number
    stock: number | null
  }>
}

const money = new Intl.NumberFormat('en-NG', {
  style: 'currency',
  currency: 'NGN',
  maximumFractionDigits: 0,
})

function timeAgo(ms: number) {
  const minutes = Math.max(1, Math.round((Date.now() - ms) / 60000))
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function Change({ value }: { value: number | null }) {
  if (value === null) return <span className="ov-pill ov-pill-flat">New</span>
  const up = value >= 0
  const Icon = up ? TrendingUp : TrendingDown

  return (
    <span className={`ov-pill ${up ? 'ov-pill-up' : 'ov-pill-down'}`}>
      <Icon size={12} aria-hidden="true" />
      {up ? '+' : ''}
      {value}%
    </span>
  )
}

function Skeleton() {
  return (
    <div className="ov-grid" aria-busy="true" aria-label="Loading overview">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="ov-card ov-skeleton" />
      ))}
    </div>
  )
}

// Smooth-ish area chart drawn with plain SVG (no chart library needed).
function AreaChart({ data }: { data: Point[] }) {
  const max = Math.max(1, ...data.map((d) => d.value))
  const points = data.map((d, i) => {
    const x = (i / Math.max(1, data.length - 1)) * 100
    const y = 36 - (d.value / max) * 32
    return `${x.toFixed(2)},${y.toFixed(2)}`
  })

  return (
    <div>
      <svg
        className="ov-area"
        viewBox="0 0 100 40"
        preserveAspectRatio="none"
        role="img"
        aria-label="Paid orders over the last 30 days"
      >
        <polygon points={`0,40 ${points.join(' ')} 100,40`} className="ov-area-fill" />
        <polyline
          points={points.join(' ')}
          className="ov-area-line"
          fill="none"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <div className="ov-axis">
        <span>{data[0]?.label}</span>
        <span>{data[Math.floor(data.length / 2)]?.label}</span>
        <span>{data[data.length - 1]?.label}</span>
      </div>
    </div>
  )
}

export default function AdminOverview() {
  const { user } = useAuth()
  const { role } = useStaffRole()
  const isAdmin = role === 'admin'

  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!user) return
    setLoading(true)

    try {
      const token = await user.getIdToken()
      const response = await fetch('/api/admin-marketplace?overview=1', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      })
      const body = await response.json()

      if (!response.ok) throw new Error(body.error || 'Could not load the overview.')

      setData(body as Overview)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the overview.')
    } finally {
      setLoading(false)
    }
  }, [user])

  useEffect(() => {
    if (!isAdmin) return
    void load()

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 120000)

    return () => window.clearInterval(timer)
  }, [isAdmin, load])

  if (!isAdmin) return null

  const monthlyMax = Math.max(1, ...(data?.revenue.monthly.map((m) => m.value) ?? [1]))
  const salesMax = Math.max(
    5,
    ...(data?.salesDaily.map((d) => d.sold + d.returns) ?? [5]),
  )
  const ticks = [1, 0.75, 0.5, 0.25, 0].map((t) => Math.round(salesMax * t))
  const customerTotal = Math.max(1, (data?.customers.firstTime ?? 0) + (data?.customers.returning ?? 0))
  const returningPct = Math.round(((data?.customers.returning ?? 0) / customerTotal) * 100)

  return (
    <section className="ov" aria-label="Business overview">
      <div className="ov-head">
        <div>
          <h3>Overview</h3>
          <p>How your marketplace is doing, from paid orders.</p>
        </div>
        <button type="button" className="ov-refresh" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} aria-hidden="true" className={loading ? 'ov-spin' : ''} />
          {loading ? 'Updating…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <p className="ov-error" role="alert">
          {error}
        </p>
      )}

      {!data && loading && <Skeleton />}

      {data && (
        <>
          {data.partial && (
            <p className="ov-note">
              Figures use your 1,000 most recent orders.
            </p>
          )}

          <div className="ov-grid">
            {/* Revenue */}
            <article className="ov-card">
              <header>
                <span>Total sales</span>
              </header>
              <div className="ov-big">
                <strong>{money.format(data.revenue.total)}</strong>
                <Change value={data.revenue.change} />
              </div>
              <small>
                {money.format(data.revenue.thisMonth)} this month · {money.format(data.revenue.lastMonth)} last month
              </small>
              <div className="ov-bars" role="img" aria-label="Sales per month">
                {data.revenue.monthly.map((m) => (
                  <span
                    key={m.label + m.value}
                    className="ov-bar"
                    style={{ height: `${Math.max(4, (m.value / monthlyMax) * 100)}%` }}
                    data-tip={`${m.label}: ${money.format(m.value)}`}
                    tabIndex={0}
                  />
                ))}
              </div>
              <div className="ov-bar-labels" aria-hidden="true">
                {data.revenue.monthly.map((m, i) => (
                  <span key={i}>{m.label}</span>
                ))}
              </div>
            </article>

            {/* Customers */}
            <article className="ov-card">
              <header>
                <span>Customers</span>
              </header>
              <div className="ov-big">
                <strong>{data.customers.registered.toLocaleString()}</strong>
                <span className="ov-pill ov-pill-flat">{data.customers.buyers} bought</span>
              </div>
              <small>Registered accounts. Buyers split by first-time and returning.</small>
              <div className="ov-split" role="img" aria-label="First-time and returning buyers">
                <span
                  className="ov-split-a"
                  style={{ flexBasis: `${100 - returningPct}%` }}
                >
                  {100 - returningPct}%
                </span>
                <span className="ov-split-b" style={{ flexBasis: `${returningPct}%` }}>
                  {returningPct}%
                </span>
              </div>
              <div className="ov-legend">
                <span><i className="ov-dot ov-dot-a" />First-time ({data.customers.firstTime})</span>
                <span><i className="ov-dot ov-dot-b" />Returning ({data.customers.returning})</span>
              </div>
            </article>

            {/* Orders */}
            <article className="ov-card">
              <header>
                <span>Orders</span>
              </header>
              <div className="ov-big">
                <strong>{data.orders.total.toLocaleString()}</strong>
                <Change value={data.orders.change} />
              </div>
              <small>
                {data.orders.paid} paid · {data.orders.thisMonth} this month · {data.orders.lastMonth} last month
              </small>
              <AreaChart data={data.orders.trend} />
            </article>

            {/* Last activity */}
            <article className="ov-card">
              <header>
                <span>Last activity</span>
              </header>
              {data.recent.length === 0 ? (
                <p className="ov-empty">No paid orders yet.</p>
              ) : (
                <ul className="ov-activity">
                  {data.recent.map((row, i) => (
                    <li key={i}>
                      <span className="ov-avatar" aria-hidden="true">
                        {row.name.trim().charAt(0).toUpperCase() || '?'}
                      </span>
                      <div>
                        <b>{row.name}</b>
                        <small>{row.product}</small>
                      </div>
                      <div className="ov-activity-end">
                        <b>{money.format(row.amount)}</b>
                        <small>{timeAgo(row.at)}</small>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          </div>

          <div className="ov-grid ov-grid-wide">
            {/* Locations */}
            <article className="ov-card">
              <header>
                <span>Top delivery locations</span>
              </header>
              {data.locations.length === 0 ? (
                <p className="ov-empty">Locations appear after your first paid orders.</p>
              ) : (
                <ul className="ov-places">
                  {data.locations.map((row) => (
                    <li key={row.place}>
                      <div>
                        <span>{row.place}</span>
                        <b>{row.share}%</b>
                      </div>
                      <div className="ov-track">
                        <span style={{ width: `${Math.max(3, row.share)}%` }} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </article>

            {/* Sales analytics */}
            <article className="ov-card">
              <header>
                <span>Sales analytics · last 14 days</span>
                <span className="ov-legend ov-legend-inline">
                  <span><i className="ov-dot ov-dot-a" />Items sold</span>
                  <span><i className="ov-dot ov-dot-b" />Refund cases</span>
                </span>
              </header>
              <div className="ov-chart">
                <div className="ov-yaxis" aria-hidden="true">
                  {ticks.map((t, i) => (
                    <span key={i}>{t}</span>
                  ))}
                </div>
                <div className="ov-columns" role="img" aria-label="Items sold and refund cases per day">
                  {data.salesDaily.map((day) => (
                    <div
                      key={day.label}
                      className="ov-col"
                      data-tip={`${day.label}: sold ${day.sold}, refund cases ${day.returns}`}
                      tabIndex={0}
                    >
                      <span
                        className="ov-col-a"
                        style={{ height: `${(day.sold / salesMax) * 100}%` }}
                      />
                      <span
                        className="ov-col-b"
                        style={{ height: `${(day.returns / salesMax) * 100}%` }}
                      />
                    </div>
                  ))}
                </div>
              </div>
              <div className="ov-xaxis" aria-hidden="true">
                <span>{data.salesDaily[0]?.label}</span>
                <span>{data.salesDaily[Math.floor(data.salesDaily.length / 2)]?.label}</span>
                <span>{data.salesDaily[data.salesDaily.length - 1]?.label}</span>
              </div>
            </article>

            {/* Product sales */}
            <article className="ov-card">
              <header>
                <span>Product sales</span>
              </header>
              {data.products.length === 0 ? (
                <p className="ov-empty">Best sellers appear after your first paid orders.</p>
              ) : (
                <table className="ov-table">
                  <thead>
                    <tr>
                      <th scope="col">Item</th>
                      <th scope="col">Stock</th>
                      <th scope="col">Sold</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.products.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <div className="ov-product">
                            {row.imageUrl ? (
                              <img src={row.imageUrl} alt="" loading="lazy" decoding="async" />
                            ) : (
                              <span className="ov-thumb" aria-hidden="true" />
                            )}
                            <div>
                              <b>{row.name}</b>
                              <small>{money.format(row.price)}</small>
                            </div>
                          </div>
                        </td>
                        <td className={row.stock !== null && row.stock <= 10 ? 'ov-low' : ''}>
                          {row.stock === null ? '—' : row.stock}
                        </td>
                        <td>{row.sold}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </article>
          </div>
        </>
      )}
    </section>
  )
}
