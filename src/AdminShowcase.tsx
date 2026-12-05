import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, Eye, EyeOff, ImagePlus, Pencil, Plus, Trash2, X } from 'lucide-react'

import { useAuth } from './AuthPanel'
import { useStaffRole } from './bds/useStaffRole'
import { optimizeImage, type ShowcaseCard } from './showcase'
import './admin-showcase.css'

type Draft = {
  id: string
  title: string
  tag: string
  description: string
  imageUrl: string
  link: string
  mock: string
  visible: boolean
}

const EMPTY: Draft = {
  id: '',
  title: '',
  tag: 'LIVE PROJECT',
  description: '',
  imageUrl: '',
  link: '',
  mock: 'none',
  visible: true,
}

const ALLOWED = ['image/jpeg', 'image/png', 'image/webp']

// Admin tool: add, edit, hide, reorder and delete the homepage "Live work" cards.
export default function AdminShowcase() {
  const { user } = useAuth()
  const { role } = useStaffRole()
  const isAdmin = role === 'admin'

  const [cards, setCards] = useState<ShowcaseCard[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const request = useCallback(
    async (method: 'GET' | 'POST', body?: Record<string, unknown>) => {
      if (!user) throw new Error('Please sign in again.')

      const token = await user.getIdToken()
      const response = await fetch(
        method === 'GET' ? '/api/admin-marketplace?showcase=all' : '/api/admin-marketplace',
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          cache: 'no-store',
        },
      )
      const data = await response.json().catch(() => ({}))

      if (!response.ok) throw new Error(data.error || 'Something went wrong. Try again.')

      return data.cards as ShowcaseCard[]
    },
    [user],
  )

  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false

    request('GET')
      .then((list) => !cancelled && setCards(list))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : 'Could not load cards.'))
      .finally(() => !cancelled && setLoading(false))

    return () => {
      cancelled = true
    }
  }, [isAdmin, request])

  if (!isAdmin) return null

  async function run(action: () => Promise<ShowcaseCard[]>) {
    setBusy(true)
    setError('')

    try {
      setCards(await action())
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Try again.')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function uploadImage(file: File) {
    if (!user) return

    if (!ALLOWED.includes(file.type)) {
      setError('Choose a JPG, PNG or WEBP image.')
      return
    }

    if (file.size > 5 * 1024 * 1024) {
      setError('Image must be 5MB or smaller.')
      return
    }

    setUploading(true)
    setError('')

    try {
      const token = await user.getIdToken()
      const signed = await fetch('/api/cloudinary-signature', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'showcase' }),
      })
      const sig = await signed.json().catch(() => ({}))

      if (!signed.ok) throw new Error(sig.error || 'Could not prepare the upload.')

      const form = new FormData()
      form.append('file', file)
      form.append('api_key', sig.apiKey)
      form.append('timestamp', String(sig.timestamp))
      form.append('signature', sig.signature)
      form.append('upload_preset', sig.uploadPreset)
      form.append('folder', sig.folder)

      const upload = await fetch(`https://api.cloudinary.com/v1_1/${sig.cloudName}/image/upload`, {
        method: 'POST',
        body: form,
      })
      const result = await upload.json().catch(() => ({}))

      if (!upload.ok || !result.secure_url) {
        throw new Error(result.error?.message || 'Image upload failed.')
      }

      setDraft((current) => (current ? { ...current, imageUrl: result.secure_url } : current))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Image upload failed.')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft) return

    const ok = await run(() => request('POST', { action: 'showcase-save', ...draft }))
    if (ok) setDraft(null)
  }

  function edit(card: ShowcaseCard) {
    setError('')
    setDraft({
      id: card.id,
      title: card.title,
      tag: card.tag,
      description: card.description,
      imageUrl: card.imageUrl,
      link: card.link,
      mock: card.mock,
      visible: card.visible,
    })
  }

  return (
    <section className="sc" aria-label="Homepage live work">
      <div className="sc-head">
        <div>
          <h3>Homepage live work</h3>
          <p>Add, edit, reorder or delete the cards in the “Live work” section. Changes show on the site within about 30 seconds.</p>
        </div>

        {!draft && (
          <button
            type="button"
            className="sc-btn sc-btn-primary"
            onClick={() => {
              setError('')
              setDraft({ ...EMPTY })
            }}
          >
            <Plus size={15} aria-hidden="true" /> Add card
          </button>
        )}
      </div>

      {error && (
        <p className="sc-error" role="alert">
          {error}
        </p>
      )}

      {draft && (
        <form className="sc-form" onSubmit={save}>
          <div className="sc-form-head">
            <b>{draft.id ? 'Edit card' : 'New card'}</b>
            <button type="button" className="sc-icon" onClick={() => setDraft(null)} aria-label="Close editor">
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="sc-image">
            <div className="sc-preview">
              {draft.imageUrl ? (
                <img src={optimizeImage(draft.imageUrl, 600)} alt="Card preview" />
              ) : (
                <span>No image yet. A drawn placeholder is used.</span>
              )}
            </div>

            <div className="sc-image-actions">
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) void uploadImage(file)
                }}
              />
              <button
                type="button"
                className="sc-btn"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
              >
                <ImagePlus size={15} aria-hidden="true" />
                {uploading ? 'Uploading…' : draft.imageUrl ? 'Replace image' : 'Upload image'}
              </button>

              {draft.imageUrl && (
                <button
                  type="button"
                  className="sc-btn"
                  onClick={() => setDraft({ ...draft, imageUrl: '' })}
                >
                  Remove image
                </button>
              )}

              <small>JPG, PNG or WEBP, up to 5MB. A wide image (about 3:2) fits best.</small>
            </div>
          </div>

          <label>
            Title
            <input
              value={draft.title}
              maxLength={80}
              required
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
          </label>

          <label>
            Label (small text above the title)
            <input
              value={draft.tag}
              maxLength={40}
              onChange={(event) => setDraft({ ...draft, tag: event.target.value })}
            />
          </label>

          <label>
            Description
            <textarea
              value={draft.description}
              maxLength={240}
              rows={3}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />
            <small>{draft.description.length}/240</small>
          </label>

          <label>
            Link (optional)
            <input
              value={draft.link}
              maxLength={300}
              placeholder="/marketplace, #contact or https://example.com"
              onChange={(event) => setDraft({ ...draft, link: event.target.value })}
            />
          </label>

          {!draft.imageUrl && (
            <label>
              Placeholder picture (used when there is no image)
              <select value={draft.mock} onChange={(event) => setDraft({ ...draft, mock: event.target.value })}>
                <option value="none">Plain</option>
                <option value="marketplace">Marketplace drawing</option>
                <option value="dashboard">Dashboard drawing</option>
              </select>
            </label>
          )}

          <label className="sc-check">
            <input
              type="checkbox"
              checked={draft.visible}
              onChange={(event) => setDraft({ ...draft, visible: event.target.checked })}
            />
            Show this card on the website
          </label>

          <div className="sc-form-actions">
            <button type="submit" className="sc-btn sc-btn-primary" disabled={busy || uploading}>
              {busy ? 'Saving…' : 'Save card'}
            </button>
            <button type="button" className="sc-btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="sc-empty">Loading cards…</p>
      ) : cards.length === 0 ? (
        <p className="sc-empty">No cards yet. The Live work section is hidden until you add one.</p>
      ) : (
        <ul className="sc-list">
          {cards.map((card, index) => (
            <li key={card.id} className={card.visible ? '' : 'sc-hidden'}>
              <div className="sc-thumb">
                {card.imageUrl ? (
                  <img src={optimizeImage(card.imageUrl, 200)} alt="" loading="lazy" />
                ) : (
                  <span aria-hidden="true">{card.title.charAt(0).toUpperCase()}</span>
                )}
              </div>

              <div className="sc-info">
                <b>{card.title}</b>
                <small>
                  {card.tag || 'No label'} · {card.link || 'No link'}
                  {!card.visible && ' · Hidden'}
                </small>
              </div>

              <div className="sc-actions">
                <button
                  type="button"
                  className="sc-icon"
                  aria-label={`Move ${card.title} up`}
                  disabled={busy || index === 0}
                  onClick={() => void run(() => request('POST', { action: 'showcase-move', id: card.id, direction: 'up' }))}
                >
                  <ArrowUp size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="sc-icon"
                  aria-label={`Move ${card.title} down`}
                  disabled={busy || index === cards.length - 1}
                  onClick={() => void run(() => request('POST', { action: 'showcase-move', id: card.id, direction: 'down' }))}
                >
                  <ArrowDown size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="sc-icon"
                  aria-label={card.visible ? `Hide ${card.title}` : `Show ${card.title}`}
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      request('POST', { action: 'showcase-save', ...card, visible: !card.visible }),
                    )
                  }
                >
                  {card.visible ? <Eye size={15} aria-hidden="true" /> : <EyeOff size={15} aria-hidden="true" />}
                </button>
                <button type="button" className="sc-icon" aria-label={`Edit ${card.title}`} onClick={() => edit(card)}>
                  <Pencil size={15} aria-hidden="true" />
                </button>

                {confirmDelete === card.id ? (
                  <button
                    type="button"
                    className="sc-btn sc-btn-danger"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDelete('')
                      void run(() => request('POST', { action: 'showcase-delete', id: card.id }))
                    }}
                  >
                    Confirm delete
                  </button>
                ) : (
                  <button
                    type="button"
                    className="sc-icon sc-icon-danger"
                    aria-label={`Delete ${card.title}`}
                    disabled={busy}
                    onClick={() => setConfirmDelete(card.id)}
                    onBlur={() => setConfirmDelete('')}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
