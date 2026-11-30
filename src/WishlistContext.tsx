
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { arrayRemove, arrayUnion, doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'

import { db } from './firebase'
import { useAuth } from './AuthPanel'

interface WishlistValue {
  ids: string[]
  has: (productId: string) => boolean
  // Returns false when the visitor is not signed in.
  toggle: (productId: string) => Promise<boolean>
  signedIn: boolean
}

const WishlistContext = createContext<WishlistValue | null>(null)

// One shared listener for the signed-in buyer's saved products.
export function WishlistProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const [ids, setIds] = useState<string[]>([])

  useEffect(() => {
    if (!db || !user) {
      setIds([])
      return
    }

    return onSnapshot(
      doc(db, 'wishlists', user.uid),
      (snap) => {
        const list = snap.data()?.productIds
        setIds(Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [])
      },
      () => setIds([]),
    )
  }, [user])

  const toggle = useCallback(
    async (productId: string) => {
      if (!db || !user) return false

      const saved = ids.includes(productId)

      // Show the change straight away; the listener confirms it.
      setIds((current) => (saved ? current.filter((id) => id !== productId) : [...current, productId]))

      try {
        await setDoc(
          doc(db, 'wishlists', user.uid),
          {
            productIds: saved ? arrayRemove(productId) : arrayUnion(productId),
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        )
      } catch {
        setIds((current) => (saved ? [...current, productId] : current.filter((id) => id !== productId)))
      }

      return true
    },
    [ids, user],
  )

  const value = useMemo<WishlistValue>(
    () => ({ ids, has: (id) => ids.includes(id), toggle, signedIn: !!user }),
    [ids, toggle, user],
  )

  return <WishlistContext.Provider value={value}>{children}</WishlistContext.Provider>
}

export function useWishlist(): WishlistValue {
  const ctx = useContext(WishlistContext)

  if (!ctx) throw new Error('useWishlist must be used inside WishlistProvider')

  return ctx
}
