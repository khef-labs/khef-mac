import { InfoPopover } from '../../components/ui'
import styles from './TabsViewHeading.module.css'

export function TabsViewHeading({ title, description, id }: {
  title: string
  description: string
  id?: string
}) {
  return (
    <div class={styles.heading}>
      <h1 id={id}>{title}</h1>
      <InfoPopover label={`About ${title}`} align="start" size={16}>
        {description}
      </InfoPopover>
    </div>
  )
}
