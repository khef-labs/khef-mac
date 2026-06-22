import { Link } from 'wouter-preact'
import { Compass } from 'lucide-preact'
import styles from './NotFoundPage.module.css'

interface NotFoundPageProps {
  code?: string
  title?: string
  message?: string
  homeHref?: string
  homeLabel?: string
}

export function NotFoundPage({
  code = '404',
  title = 'Page not found',
  message = "The page you're looking for doesn't exist or may have moved.",
  homeHref = '/search',
  homeLabel = 'Back to search',
}: NotFoundPageProps) {
  return (
    <div class={styles.wrap} data-testid="not-found-page">
      <div class={styles.card}>
        <Compass class={styles.icon} size={40} strokeWidth={1.5} />
        <div class={styles.code}>{code}</div>
        <h1 class={styles.title}>{title}</h1>
        <p class={styles.message}>{message}</p>
        <Link href={homeHref} class={styles.action} data-testid="not-found-page--home">
          {homeLabel}
        </Link>
      </div>
    </div>
  )
}
