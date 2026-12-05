import { useEffect, useState } from 'react'
import { Download, WifiOff } from 'lucide-react'

/* Offline support: service worker registration, an "offline" bar and an
   "Install app" button. The service worker itself lives in /public/sw.js. */

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let installEvent: InstallPromptEvent | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((fn) => fn())

if (typeof window !== 'undefined') {
  // This event can fire before any component is on screen, so catch it here.
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    installEvent = event as InstallPromptEvent
    notify()
  })

  window.addEventListener('appinstalled', () => {
    installEvent = null
    notify()
  })
}

export function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => {
        // Tell the worker which built files this page already loaded, so the
        // page works offline straight away (the first visit is not controlled).
        const urls = performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((name) => name.includes('/assets/'))

        registration.active?.postMessage({ type: 'CACHE_URLS', urls })
      })
      .catch((error) => {
        console.warn('Offline support could not start:', error)
      })
  })
}

function isInstalled() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

function isIosSafari() {
  const ua = navigator.userAgent
  const ios = /iphone|ipad|ipod/i.test(ua)
  const webkitOnly = /safari/i.test(ua) && !/crios|fxios|edgios|opios/i.test(ua)
  return ios && webkitOnly
}

export function OfflineBanner() {
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  )
  const [justBack, setJustBack] = useState(false)

  useEffect(() => {
    let timer: number | undefined

    const goOnline = () => {
      setOnline(true)
      setJustBack(true)
      timer = window.setTimeout(() => setJustBack(false), 2500)
    }
    const goOffline = () => {
      window.clearTimeout(timer)
      setJustBack(false)
      setOnline(false)
    }

    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)

    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
      window.clearTimeout(timer)
    }
  }, [])

  if (online && !justBack) return null

  return (
    <div
      className={`offline-bar ${online ? 'offline-bar-back' : ''}`}
      role="status"
      aria-live="polite"
    >
      {online ? (
        'Back online'
      ) : (
        <>
          <WifiOff size={14} aria-hidden="true" />
          You're offline. Saved pages still work; ordering needs internet.
        </>
      )}
    </div>
  )
}

export function InstallAppButton() {
  const [, force] = useState(0)
  const [showTip, setShowTip] = useState(false)

  useEffect(() => {
    const update = () => force((n) => n + 1)
    listeners.add(update)
    return () => {
      listeners.delete(update)
    }
  }, [])

  if (typeof window === 'undefined' || isInstalled()) return null

  const canPrompt = installEvent !== null
  const ios = isIosSafari()

  if (!canPrompt && !ios) return null

  async function install() {
    if (installEvent) {
      await installEvent.prompt()
      await installEvent.userChoice
      installEvent = null
      notify()
      return
    }

    setShowTip((open) => !open)
  }

  return (
    <div className="install-app">
      <button type="button" onClick={() => void install()}>
        <Download size={14} aria-hidden="true" />
        Install app
      </button>

      {showTip && (
        <p role="status">
          Tap the Share button in Safari, then “Add to Home Screen”.
        </p>
      )}
    </div>
  )
}
