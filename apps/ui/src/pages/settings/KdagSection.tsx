import { useState, useEffect, useCallback } from 'preact/hooks'
import { ChevronDown } from 'lucide-preact'
import { invalidateKdagBackendsCache } from '../../hooks/useKdagBackends'
import { CODEX_FAMILY_MODELS, ModelSelectOptions } from '../../components/ui/ModelSelectOptions'
import { useSettings } from './useSettings'
import styles from './SettingsShared.module.css'

const CUSTOM_MODEL_VALUE = '__custom__'

const TOOL_GROUPS = [
  {
    label: 'Khef MCP',
    tools: [{ name: 'mcp__khef__*', label: 'All khef tools (memories, search, pipelines, etc.)' }],
  },
  {
    label: 'Web',
    tools: [
      { name: 'WebSearch', label: 'Web search' },
      { name: 'WebFetch', label: 'Web fetch' },
    ],
  },
  {
    label: 'Filesystem',
    tools: [
      { name: 'Read', label: 'Read files' },
      { name: 'Glob', label: 'Find files (glob)' },
      { name: 'Grep', label: 'Search file contents (grep)' },
      { name: 'Edit', label: 'Edit files' },
      { name: 'Write', label: 'Write files' },
      { name: 'Bash', label: 'Run shell commands' },
    ],
  },
]

const BUILTIN_TOOLS = new Set([
  'mcp__khef__*', 'WebSearch', 'WebFetch',
  'Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash',
])

export function KdagSection() {
  const { settings, loading, saving, error, success, save, getDescription, clearMessages } = useSettings()
  const [kdagMaxConcurrency, setKdagMaxConcurrency] = useState('')
  const [kdagAllowedTools, setKdagAllowedTools] = useState<string[]>([])
  const [summaryAssistant, setSummaryAssistant] = useState<'claude-code' | 'codex-cli'>('claude-code')
  const [summaryDefaultModel, setSummaryDefaultModel] = useState('')
  const [codexDefaultModel, setCodexDefaultModel] = useState('')
  const [customModelSelected, setCustomModelSelected] = useState(false)
  const [customClaudeModels, setCustomClaudeModels] = useState<string[]>([])
  const [customCodexModels, setCustomCodexModels] = useState<string[]>([])
  const claudeModels = [...new Set([
    'opus', 'sonnet', 'haiku', 'fable',
    ...customClaudeModels,
  ])]
  const activeModel = summaryAssistant === 'claude-code' ? summaryDefaultModel : codexDefaultModel
  const activeModels = summaryAssistant === 'claude-code' ? claudeModels : customCodexModels
  const showCustomModel = customModelSelected || (!!activeModel && !activeModels.includes(activeModel))
  const setActiveModel = summaryAssistant === 'claude-code' ? setSummaryDefaultModel : setCodexDefaultModel

  useEffect(() => {
    if (settings) {
      setKdagMaxConcurrency(String(settings.kdag.maxConcurrency))
      setKdagAllowedTools(settings.kdag.allowedTools)
      setSummaryDefaultModel(settings.summary.defaultModel || 'sonnet')
      setCodexDefaultModel(settings.summary.codexDefaultModel)
      setCustomModelSelected(false)
      setCustomClaudeModels(settings.claude.models)
      setCustomCodexModels(settings.codex.models)
    }
  }, [settings])

  const handleSave = useCallback(async () => {
    if (customModelSelected && !activeModel.trim()) return
    const model = activeModel.trim()
    const saved = await save({
      kdag: {
        maxConcurrency: Math.max(1, parseInt(kdagMaxConcurrency, 10) || 1),
        allowedTools: kdagAllowedTools,
        definitions: settings?.kdag.definitions ?? { hidden: [] },
      },
      summary: {
        defaultModel: summaryAssistant === 'claude-code' ? model : summaryDefaultModel.trim(),
        codexDefaultModel: summaryAssistant === 'codex-cli' ? model : codexDefaultModel.trim(),
      },
      claude: {
        models: summaryAssistant === 'claude-code' && customModelSelected && model && !claudeModels.includes(model)
          ? [...customClaudeModels, model]
          : customClaudeModels,
      },
      codex: {
        models: summaryAssistant === 'codex-cli' && customModelSelected && model && !customCodexModels.includes(model)
          ? [...customCodexModels, model]
          : customCodexModels,
      },
    })
    if (saved) invalidateKdagBackendsCache()
  }, [kdagMaxConcurrency, kdagAllowedTools, summaryDefaultModel, codexDefaultModel, summaryAssistant, activeModel, customModelSelected, customClaudeModels, customCodexModels, claudeModels, settings, save])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        handleSave()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (settings) {
          setKdagMaxConcurrency(String(settings.kdag.maxConcurrency))
          setKdagAllowedTools(settings.kdag.allowedTools)
          setSummaryDefaultModel(settings.summary.defaultModel || 'sonnet')
          setCodexDefaultModel(settings.summary.codexDefaultModel)
          setCustomModelSelected(false)
          setCustomClaudeModels(settings.claude.models)
          setCustomCodexModels(settings.codex.models)
        }
        clearMessages()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, settings, clearMessages])

  const hasChanges = settings
    ? kdagMaxConcurrency !== String(settings.kdag.maxConcurrency) ||
      JSON.stringify(kdagAllowedTools) !== JSON.stringify(settings.kdag.allowedTools) ||
      summaryDefaultModel !== settings.summary.defaultModel ||
      codexDefaultModel !== settings.summary.codexDefaultModel ||
      JSON.stringify(customClaudeModels) !== JSON.stringify(settings.claude.models) ||
      JSON.stringify(customCodexModels) !== JSON.stringify(settings.codex.models)
    : false

  if (loading) return <div class={styles.description}>Loading...</div>

  const customTools = kdagAllowedTools.filter((t) => !BUILTIN_TOOLS.has(t))

  return (
    <>
      <div class={styles.section}>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="kdagMaxConcurrency">Max Concurrent Jobs</label>
          <input
            id="kdagMaxConcurrency"
            class={styles.input}
            type="number"
            min="1"
            max="20"
            step="1"
            value={kdagMaxConcurrency}
            onInput={(e) => setKdagMaxConcurrency((e.target as HTMLInputElement).value)}
          />
          {getDescription('kdag.maxConcurrency') && (
            <p class={styles.description}>{getDescription('kdag.maxConcurrency')}</p>
          )}
        </div>
        <p class={styles.description}>
          Tools Claude is allowed to use when executing kdag pipeline steps.
          These are passed via <code>--allowedTools</code> to the Claude CLI.
        </p>
        {TOOL_GROUPS.map((group) => (
          <div key={group.label} class={styles.field}>
            <label class={styles.label}>{group.label}</label>
            <div class={styles.toolCheckboxes}>
              {group.tools.map((tool) => (
                <label key={tool.name} class={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={kdagAllowedTools.includes(tool.name)}
                    onChange={() => {
                      setKdagAllowedTools((prev) =>
                        prev.includes(tool.name)
                          ? prev.filter((t) => t !== tool.name)
                          : [...prev, tool.name]
                      )
                    }}
                  />
                  <span>{tool.label}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
        <div class={styles.field}>
          <label class={styles.label}>Custom</label>
          {customTools.length > 0 && (
            <div class={styles.customToolChips}>
              {customTools.map((tool) => (
                <span key={tool} class={styles.customToolChip}>
                  <code>{tool}</code>
                  <button
                    type="button"
                    class={styles.customToolRemove}
                    onClick={() => setKdagAllowedTools((prev) => prev.filter((t) => t !== tool))}
                  >
                    &times;
                  </button>
                </span>
              ))}
            </div>
          )}
          <form
            class={styles.customToolForm}
            onSubmit={(e) => {
              e.preventDefault()
              const form = e.currentTarget
              const input = form.elements.namedItem('kdagCustomTool') as HTMLInputElement
              const value = input.value.trim()
              if (value && !kdagAllowedTools.includes(value)) {
                setKdagAllowedTools((prev) => [...prev, value])
                input.value = ''
              }
            }}
          >
            <input
              name="kdagCustomTool"
              type="text"
              class={styles.input}
              placeholder="e.g. mcp__github__*, NotebookEdit"
            />
            <button type="submit" class={styles.addButton}>Add</button>
          </form>
        </div>
      </div>

      <div class={styles.section}>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="summaryAssistant">Assistant</label>
          <div class={styles.modelSelectWrap}>
            <select
              id="summaryAssistant"
              data-testid="kdag-section--summary-assistant"
              class={styles.select}
              value={summaryAssistant}
              onChange={(e) => {
                setSummaryAssistant((e.target as HTMLSelectElement).value as 'claude-code' | 'codex-cli')
                setCustomModelSelected(false)
              }}
            >
              <option value="claude-code">Claude Code</option>
              <option value="codex-cli">Codex CLI</option>
            </select>
            <ChevronDown class={styles.modelSelectIcon} size={16} aria-hidden="true" />
          </div>
        </div>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="summaryDefaultModel">Session Summary Default Model</label>
          <div class={styles.modelSelectWrap}>
            <select
              id="summaryDefaultModel"
              data-testid="kdag-section--summary-default-model"
              class={styles.select}
              value={showCustomModel ? CUSTOM_MODEL_VALUE : activeModel}
              disabled={saving}
              onChange={(e) => {
                const value = (e.target as HTMLSelectElement).value
                setCustomModelSelected(value === CUSTOM_MODEL_VALUE)
                setActiveModel(value === CUSTOM_MODEL_VALUE ? '' : value)
              }}
            >
              {activeModels.length === 0 && <option value="">Select a model…</option>}
              <ModelSelectOptions
                backend={summaryAssistant}
                models={activeModels}
                customModels={summaryAssistant === 'claude-code'
                  ? customClaudeModels
                  : customCodexModels.filter(model => !CODEX_FAMILY_MODELS.includes(model))}
              />
              <option value={CUSTOM_MODEL_VALUE}>Custom model ID…</option>
            </select>
            <ChevronDown class={styles.modelSelectIcon} size={16} aria-hidden="true" />
          </div>
          {showCustomModel && (
            <input
              class={styles.inputWide}
              type="text"
              aria-label="Custom session summary model ID"
              placeholder={`Enter a ${summaryAssistant === 'claude-code' ? 'Claude' : 'Codex'} model ID`}
              value={activeModel}
              disabled={saving}
              onInput={(e) => setActiveModel((e.target as HTMLInputElement).value)}
            />
          )}
          {(summaryAssistant === 'claude-code' ? customClaudeModels : customCodexModels).length > 0 && (
            <div class={styles.customToolChips} aria-label="Saved custom model IDs">
              {(summaryAssistant === 'claude-code' ? customClaudeModels : customCodexModels).map(model => (
                <span key={model} class={styles.customToolChip}>
                  <code>{model}</code>
                  <button
                    type="button"
                    class={styles.customToolRemove}
                    aria-label={`Remove ${model}`}
                    onClick={() => {
                      if (summaryAssistant === 'claude-code') {
                        setCustomClaudeModels(previous => previous.filter(value => value !== model))
                      } else {
                        setCustomCodexModels(previous => previous.filter(value => value !== model))
                      }
                      if (activeModel === model) {
                        setActiveModel(summaryAssistant === 'claude-code'
                          ? 'sonnet'
                          : customCodexModels.find(value => value !== model) ?? '')
                        setCustomModelSelected(false)
                      }
                    }}
                  >
                    &times;
                  </button>
                </span>
              ))}
            </div>
          )}
          <p class={styles.description}>
            Model used for {summaryAssistant === 'claude-code' ? 'Claude Code' : 'Codex CLI'}
            {' '}session summary jobs without an explicit pick. An explicit model in
            the summarize dialog or MCP call wins. Added IDs appear under Specific
            model IDs. Claude family names follow the current release; Codex
            names select the full IDs stored here.
          </p>
        </div>
      </div>

      {error && <div class={styles.error}>{error}</div>}
      {success && <div class={styles.success}>Settings saved successfully</div>}

      {hasChanges && (
        <div class={styles.actions}>
          <button class={styles.saveButton} onClick={handleSave} disabled={saving || (customModelSelected && !activeModel.trim())}>
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
          <span class={styles.shortcutHint}>⌘S</span>
        </div>
      )}
    </>
  )
}
