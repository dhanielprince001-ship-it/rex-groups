
import { useCallback, useEffect, useState } from 'react'
import { useAuth } from './AuthPanel'

interface ReviewRow {
  id: string
  kind: 'product' | 'store'
  target: string
  customerName: string
  rating: number
  comment: string
  sellerReply: string
  createdAt?: { seconds?: number } | null
}

// Owner tool: remove an abusive product or store review.
export default function AdminReviewsPanel() {
  const { user } = useAuth()
  const [rows, setRows] = useState<ReviewRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [ok, setOk] = useState('')
  const [busy, setBusy] = useState('')
  const [filter, setFilter] = useState<'all' | 'product' | 'store'>('all')

  const load = useCallback(async () => {
    if (!user) return
    try {
      const token = await user.getIdToken()
      const response = await fetch('/api/admin-marketplace?reviews=1', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      })
      const data = (await response.json().catch(() => ({}))) as { reviews?: ReviewRow[]; error?: string }
      if (!response.ok) throw new Error(data.error || 'Could not load reviews.')
      setRows(
        (data.reviews ?? []).sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0)),
      )
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load reviews.')
    } finally {
      setLoading(false)
    }
  }, [user])

  useEffect(() => {
    void load()
  }, [load])

  async function remove(row: ReviewRow) {
    if (!user) return
    const reason = window.prompt(`Remove this ${row.kind} review? Reason (optional):`, '')
    if (reason === null) return

    setBusy(row.id)
    setError('')
    setOk('')

    try {
      const token = await user.getIdToken()
      const response = await fetch('/api/admin-marketplace', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'delete-review', kind: row.kind, reviewId: row.id, reason }),
      })
      const data = (await response.json().catch(() => ({}))) as { error?: string }
      if (!response.ok) throw new Error(data.error || 'Could not remove the review.')
      setOk('Review removed and the average rating was updated.')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the review.')
    } finally {
      setBusy('')
    }
  }

  const shown = rows.filter((row) => filter === 'all' || row.kind === filter)

  return (
    <div>
      <h3>Reviews</h3>
      <p>The latest 100 product reviews and 100 store ratings. Removing one also corrects the average rating.</p>

      <label>
        Show{' '}
        <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
          <option value="all">All reviews</option>
          <option value="product">Product reviews</option>
          <option value="store">Store ratings</option>
        </select>
      </label>

      {loading && <p>Loading…</p>}
      {error && <p className="admin-error" role="alert">{error}</p>}
      {ok && <p className="admin-success" role="status">{ok}</p>}
      {!loading && shown.length === 0 && <p>No reviews yet.</p>}

      <table className="admin-market-table">
        <thead>
          <tr><th>Type</th><th>About</th><th>Rating</th><th>Review</th><th>By</th><th>Date</th><th /></tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr key={`${row.kind}-${row.id}`}>
              <td>{row.kind === 'product' ? 'Product' : 'Store'}</td>
              <td>{row.target}</td>
              <td>{'★'.repeat(row.rating)}{'☆'.repeat(5 - row.rating)}</td>
              <td>
                {row.comment || '—'}
                {row.sellerReply && <div style={{ opacity: 0.7 }}>Seller reply: {row.sellerReply}</div>}
              </td>
              <td>{row.customerName}</td>
              <td>{row.createdAt?.seconds ? new Date(row.createdAt.seconds * 1000).toLocaleDateString() : '—'}</td>
              <td>
                <button disabled={busy === row.id} onClick={() => void remove(row)}>
                  {busy === row.id ? 'Removing…' : 'Remove'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
