
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { doc, getDoc } from 'firebase/firestore'
import { Heart, RefreshCw, ShoppingBag } from 'lucide-react'

import { db } from './firebase'
import { useAuth } from './AuthPanel'
import { useCart } from './CartContext'
import { useWishlist } from './WishlistContext'
import HeartButton from './HeartButton'
import ThemeToggle from './ThemeToggle'
import './market-extras.css'
import './product-page.css'

interface SavedProduct {
  id: string
  name: string
  price: number
  imageUrl: string
  stock?: number
}

const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 0 })

// The buyer's saved (wishlist) products.
export default function MarketplaceSaved() {
  const { user, ready } = useAuth()
  const { ids } = useWishlist()
  const { itemCount } = useCart()
  const [products, setProducts] = useState<SavedProduct[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true

    async function load() {
      if (!db || ids.length === 0) {
        setProducts([])
        setLoading(false)
        return
      }

      const firestore = db
      const snaps = await Promise.all(ids.slice(0, 100).map((id) => getDoc(doc(firestore, 'products', id)).catch(() => null)))

      if (!active) return

      setProducts(
        snaps
          .map((snap) => (snap && snap.exists() && snap.data()?.status === 'Approved' ? ({ id: snap.id, ...snap.data() } as SavedProduct) : null))
          .filter((item): item is SavedProduct => item !== null),
      )
      setLoading(false)
    }

    void load()

    return () => {
      active = false
    }
  }, [ids])

  return (
    <main className="rex-marketplace rex-store-page">
      <header className="rex-market-header">
        <Link className="rex-market-brand" to="/marketplace">
          <span className="rex-market-brand-mark">R<span>.</span></span>
          <span>REX <b>MARKETPLACE</b></span>
        </Link>
        <Link to="/marketplace">Back to marketplace</Link>
        <Link to="/marketplace/cart">Cart ({itemCount})</Link>
        <ThemeToggle />
      </header>

      <div className="rex-product-page">
        <h1 style={{ margin: '0 0 6px' }}>Saved items</h1>
        <p className="rex-pp-muted">Products you tapped the heart on.</p>

        {!ready || (loading && user) ? (
          <div className="rex-store-state"><RefreshCw className="rex-market-spin" /><p>Loading…</p></div>
        ) : !user ? (
          <section className="rex-store-state">
            <Heart size={35} />
            <h2>Sign in to see your saved items.</h2>
            <Link className="rex-market-primary-link" to={`/?returnTo=${encodeURIComponent('/marketplace/saved')}#account`}>
              Sign in
            </Link>
          </section>
        ) : products.length === 0 ? (
          <section className="rex-store-state">
            <Heart size={35} />
            <h2>Nothing saved yet.</h2>
            <p>Tap the heart on a product to keep it here.</p>
            <Link className="rex-market-primary-link" to="/marketplace">Browse products</Link>
          </section>
        ) : (
          <div className="rex-saved-grid">
            {products.map((product) => (
              <article className="rex-saved-card" key={product.id}>
                <Link to={`/marketplace/product/${product.id}`}>
                  <div className="rex-saved-img">
                    {product.imageUrl ? <img src={product.imageUrl} alt={product.name} loading="lazy" /> : <ShoppingBag size={30} />}
                  </div>
                  <span>{product.name}</span>
                  <strong>{money.format(product.price)}</strong>
                  {product.stock === 0 && <span className="rex-stock-tag">Out of stock</span>}
                </Link>
                <HeartButton productId={product.id} className="rex-heart-float" />
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  )
}
