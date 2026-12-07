import { MessageCircle } from 'lucide-react'
import { WHATSAPP } from './siteConfig'

// A small floating button so visitors can chat with Rex Groups from any page.
export default function FloatingWhatsApp() {
  const href = `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(
    'Hello Rex Groups, I would like to make an enquiry.',
  )}`

  return (
    <a
      className="whatsapp-float"
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label="Chat with Rex Groups on WhatsApp"
    >
      <MessageCircle size={22} aria-hidden="true" />
      <span>Chat with us</span>
    </a>
  )
}
