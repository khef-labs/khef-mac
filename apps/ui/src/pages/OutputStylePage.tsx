import { AssistantToolPage } from './AssistantToolPage'

interface Props {
  assistantHandle: string
  styleName: string
}

export function OutputStylePage({ assistantHandle, styleName }: Props) {
  return (
    <AssistantToolPage
      assistantHandle={assistantHandle}
      itemName={styleName}
      kind="output-style"
      routeSection="output-styles"
    />
  )
}
