import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight } from 'lucide-react'

/* Homepage "Live work" cards. The admin edits them from the admin dashboard;
   visitors read them from the API. The two starter cards below are shown until
   the list loads (and if it cannot be loaded, for example when offline). */

export type ShowcaseCard = {
  id: string
  title: string
  tag: string
  description: string
  imageUrl: string
  link: string
  mock: 'marketplace' | 'dashboard' | 'none' | string
  order: number
  visible: boolean
}

export const DEFAULT_CARDS: ShowcaseCard[] = [
  {
    id: 'rex-marketplace',
    title: 'Rex Groups Marketplace',
    tag: 'LIVE PROJECT',
    description:
      'A working multi-seller marketplace with secure payments, seller stores and order tracking.',
    imageUrl: '',
    link: '/marketplace',
    mock: 'marketplace',
    order: 1,
    visible: true,
  },
  {
    id: 'rex-admin-dashboard',
    title: 'Admin Dashboard',
    tag: 'BUILT FOR THE MARKETPLACE',
    description:
      'A control centre for sales, orders, sellers and customer support, used to run the marketplace.',
    imageUrl: '',
    link: '#contact',
    mock: 'dashboard',
    order: 2,
    visible: true,
  },
]

let cached: ShowcaseCard[] | null = null

export function useShowcase() {
  const [cards, setCards] = useState<ShowcaseCard[]>(cached ?? DEFAULT_CARDS)

  useEffect(() => {
    let cancelled = false

    fetch('/api/admin-marketplace?showcase=1')
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (cancelled || !data || !Array.isArray(data.cards)) return
        cached = data.cards as ShowcaseCard[]
        setCards(cached)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [])

  return cards
}

// Smaller, faster images from Cloudinary (right format and quality automatically).
export function optimizeImage(url: string, width = 1000) {
  if (!url.includes('res.cloudinary.com') || !url.includes('/upload/')) return url
  if (/\/upload\/[^/]*(f_auto|w_\d+)/.test(url)) return url
  return url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
}

export function ShowcaseLink({ link, title }: { link: string; title: string }) {
  if (!link) return null

  const label = `Open ${title}`
  const icon = <ArrowUpRight size={20} aria-hidden="true" />

  if (link.startsWith('/') && !link.startsWith('//')) {
    return (
      <Link to={link} aria-label={label}>
        {icon}
      </Link>
    )
  }

  if (link.startsWith('#')) {
    return (
      <a href={link} aria-label={label}>
        {icon}
      </a>
    )
  }

  return (
    <a href={link} aria-label={label} target="_blank" rel="noopener noreferrer">
      {icon}
    </a>
  )
}
