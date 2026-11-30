
import { Heart } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useWishlist } from './WishlistContext'
import './market-extras.css'

// Save / unsave a product. Signed-out visitors are sent to sign in.
export default function HeartButton({ productId, className = '' }: { productId: string; className?: string }) {
  const { has, toggle, signedIn } = useWishlist()
  const navigate = useNavigate()
  const saved = has(productId)

  return (
    <button
      type="button"
      className={`rex-heart ${saved ? 'on' : ''} ${className}`}
      aria-pressed={saved}
      aria-label={saved ? 'Remove from saved items' : 'Save this item'}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()

        if (!signedIn) {
          navigate(`/?returnTo=${encodeURIComponent(window.location.pathname)}#account`)
          return
        }

        void toggle(productId)
      }}
    >
      <Heart size={18} fill={saved ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  )
}
