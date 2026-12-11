import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import remarkRehype from 'remark-rehype'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import rehypeHighlight from 'rehype-highlight'
import rehypeStringify from 'rehype-stringify'

export { rehypeSanitize }

export const htmlSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames || []),
    'img',
    'span',
    'video',
    'source',
  ],
  attributes: {
    ...(defaultSchema.attributes || {}),
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'style'],
    video: ['src', 'controls', 'preload', 'poster', 'width', 'height', 'style', 'playsInline'],
    source: ['src', 'type'],
    code: ['className'],
    pre: ['className', 'dataLang'],
    span: ['className', 'style'],
    div: ['style'],
    hr: ['style'],
    h1: ['id'],
    h2: ['id'],
    h3: ['id'],
    h4: ['id'],
    h5: ['id'],
    h6: ['id'],
  },
}

function createMarkdownProcessor(preserveLineBreaks: boolean, mentionOffset?: number) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
  if (preserveLineBreaks) processor.use(remarkBreaks)
  const html = processor
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeSanitize, htmlSanitizeSchema)
  // Add trusted navigation markers AFTER sanitization. Transcript HTML cannot
  // spoof a target attribute and divert focus to an unrelated link.
  if (mentionOffset != null) html.use(() => (tree: any) => {
    const visit = (node: any) => {
      if (node.tagName === 'a' && node.position?.start?.offset <= mentionOffset && node.position?.end?.offset > mentionOffset) {
        node.properties = { ...node.properties, dataUrlMentionTarget: 'true', tabIndex: -1 }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree)
  })
  return html
    .use(rehypeHighlight)
    .use(rehypeStringify)
}

export const markdownProcessor = createMarkdownProcessor(false)
const markdownWithBreaksProcessor = createMarkdownProcessor(true)

export async function renderMarkdown(content: string, options?: { preserveLineBreaks?: boolean; mentionOffset?: number }): Promise<string> {
  const processor = options?.mentionOffset != null ? createMarkdownProcessor(Boolean(options.preserveLineBreaks), options.mentionOffset)
    : options?.preserveLineBreaks ? markdownWithBreaksProcessor : markdownProcessor
  const file = await processor.process(content)
  return String(file)
}
