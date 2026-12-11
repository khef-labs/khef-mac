import { useEffect, useState } from 'preact/hooks'
import {
  getCollectionById,
  collectionHomeRef,
  type GlobalCollection,
} from '../lib/api'
import { CollectionPage } from './CollectionPage'

export function CollectionByIdPage({ id }: { id: string }) {
  const [row, setRow] = useState<GlobalCollection | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(''),
    [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    setLoaded(false)
    setError('')
    getCollectionById(id)
      .then((row) => {
        if (active) {
          setRow(row)
          setLoaded(true)
        }
      })
      .catch((error) => {
        if (active) {
          setError(error.message)
          setLoaded(true)
        }
      })
    return () => {
      active = false
    }
  }, [id, refresh])
  if (!loaded) return <p role="status">Loading collection…</p>
  if (error)
    return (
      <p role="alert">
        {error}{' '}
        <button onClick={() => setRefresh((value) => value + 1)}>Retry</button>
      </p>
    )
  if (!row) return <p role="alert">Collection not found.</p>
  return (
    <CollectionPage
      key={id}
      projectId={collectionHomeRef(row)}
      collectionId={id}
    />
  )
}
