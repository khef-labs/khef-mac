export function SessionModelLabel({model, effort, className}: {
  model?: string | null
  effort?: string | null
  className?: string
}) {
  return <span class={className} title={`Last recorded model: ${model || 'unknown'}; effort: ${effort || 'unknown'}`}>
    {model || '·'} · {effort || '·'}
  </span>
}
