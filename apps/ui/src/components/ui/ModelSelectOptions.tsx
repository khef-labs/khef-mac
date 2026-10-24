// Group rolling family choices above explicit model IDs. Codex uses full IDs
// for execution, so the family labels map to the current model ID.
export const CODEX_FAMILY_MODELS = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']

const CODEX_FAMILIES: Record<string, string> = {
  'gpt-6.1-sol': 'sol',
  'gpt-6-astra': 'astra',
  'gpt-6-luna': 'luna',
}

export function modelDisplayName(backend: string, model: string): string {
  return backend === 'codex-cli' ? CODEX_FAMILIES[model] ?? model : model
}

interface Props {
  backend: string
  models: string[]
  customModels?: string[]
  excludeModels?: string[]
}

export function ModelSelectOptions({ backend, models, customModels = [], excludeModels = [] }: Props) {
  const families: Array<{ value: string; label: string }> = []
  const specific: string[] = []
  const custom = new Set(customModels)
  const excluded = new Set(excludeModels)
  for (const model of [...new Set(models.filter(Boolean))]) {
    if (excluded.has(model)) continue
    const family = backend === 'codex-cli' ? CODEX_FAMILIES[model] : undefined
    if (!custom.has(model) && (family || /^[a-z]+$/.test(model))) {
      families.push({ value: model, label: family ?? model })
    } else {
      specific.push(model)
    }
  }

  return (
    <>
      {families.length > 0 && (
        <optgroup label="Model families">
          {families.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </optgroup>
      )}
      {specific.length > 0 && (
        <optgroup label="Specific model IDs">
          {specific.map(model => <option key={model} value={model}>{model}</option>)}
        </optgroup>
      )}
    </>
  )
}
