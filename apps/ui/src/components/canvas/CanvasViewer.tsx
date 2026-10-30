import { useState, useCallback, useEffect, useRef } from 'preact/hooks'
import { Maximize, Minimize } from 'lucide-preact'
import clsx from 'clsx'
import styles from './CanvasViewer.module.css'

interface CanvasViewerProps {
  content: string
  className?: string
  presentation?: boolean
  presentationActive?: boolean
  startRevealed?: boolean
  stepCommand?: { id: number; direction: 'next' | 'prev' } | null
  onPageNavigate?: (direction: 'next' | 'prev') => void
  onPresentationNavigate?: (direction: 'next' | 'prev' | 'close') => void
  onPresentationReady?: () => void
}

const HEIGHT_REPORTER = `<script>
(function(){
  var maxH = 0;
  var timer = null;
  var settled = false;
  function report(){
    if (settled || timer) return;
    timer = setTimeout(function(){
      timer = null;
      var h = document.documentElement.scrollHeight;
      if (h > maxH + 2) {
        maxH = h;
        parent.postMessage({type:'canvas-height',height:h},'*');
      }
    }, 150);
  }
  new MutationObserver(report).observe(document.body,{childList:true,subtree:true});
  window.addEventListener('load',report);
  report();
  setTimeout(report,300);
  setTimeout(function(){ settled=true; },5000);
})();
</script>`

function injectHeightReporter(html: string): string {
  const idx = html.lastIndexOf('</body>')
  if (idx !== -1) return html.slice(0, idx) + HEIGHT_REPORTER + html.slice(idx)
  return html + HEIGHT_REPORTER
}

function injectPageNavigationBridge(html: string, nonce: string): string {
  const bridge = `<script>
    window.addEventListener('keydown', function (event) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (!document.querySelector('[data-khef-slide]')) return;
      var target = event.target;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      var direction = event.key === 'ArrowRight' ? 'next' : event.key === 'ArrowLeft' ? 'prev' : null;
      if (!direction) return;
      event.preventDefault();
      parent.postMessage({ type: 'khef-canvas-page-nav', nonce: ${JSON.stringify(nonce)}, direction: direction }, '*');
    });
  </script>`
  const idx = html.toLowerCase().lastIndexOf('</body>')
  return idx === -1 ? html + bridge : html.slice(0, idx) + bridge + html.slice(idx)
}

function injectPresentationBridge(html: string, nonce: string, startRevealed: boolean): string {
  const bridge = `<style>
    html, body { min-height: 100%; margin: 0; }
    [data-khef-slide] { display: none; }
    [data-khef-slide].khef-active-slide { display: block; }
    [data-khef-slide] > :not([data-khef-reveal]), [data-khef-fade] { opacity: 0; }
    .khef-content-enter [data-khef-slide].khef-active-slide > :not([data-khef-reveal]),
    .khef-content-enter [data-khef-fade] { animation: khef-content-fade .45s ease both; }
    @keyframes khef-content-fade { from { opacity: 0; } to { opacity: 1; } }
    [data-khef-reveal] { opacity: 0; visibility: hidden; transform: translateY(12px); transition: opacity .45s ease, transform .45s ease, visibility .45s; }
    [data-khef-reveal].khef-revealed { opacity: 1; visibility: visible; transform: none; }
    @media (prefers-reduced-motion: reduce) {
      [data-khef-reveal] { transition: none; transform: none; }
      [data-khef-slide] > :not([data-khef-reveal]), [data-khef-fade] { opacity: 1; animation: none !important; }
    }
  </style><script>
  (function () {
    var nonce = ${JSON.stringify(nonce)};
    var slides = Array.prototype.slice.call(document.querySelectorAll('[data-khef-slide]'));
    if (!slides.length) slides = [document.body];
    var active = ${startRevealed ? 'slides.length - 1' : '0'};
    var visible = ${startRevealed ? "slides[active].querySelectorAll('[data-khef-reveal]').length" : '0'};
    function currentReveals() { return Array.prototype.slice.call(slides[active].querySelectorAll('[data-khef-reveal]')); }
    function paint() {
      slides.forEach(function (slide, index) {
        if (slide !== document.body) slide.classList.toggle('khef-active-slide', index === active);
        Array.prototype.forEach.call(slide.querySelectorAll('[data-khef-reveal]'), function (el, revealIndex) {
          el.classList.toggle('khef-revealed', index === active && revealIndex < visible);
        });
      });
    }
    function step(direction) {
      if (direction === 'next') {
        if (visible < currentReveals().length) { visible++; paint(); return; }
        if (active < slides.length - 1) { active++; visible = 0; paint(); return; }
      }
      if (direction === 'prev') {
        if (visible > 0) { visible--; paint(); return; }
        if (active > 0) { active--; visible = currentReveals().length; paint(); return; }
      }
      parent.postMessage({ type: 'khef-slide-boundary', nonce: nonce, direction: direction }, '*');
    }
    paint();
    window.addEventListener('message', function (event) {
      if (event.source !== parent || !event.data || event.data.type !== 'khef-slide-step' || event.data.nonce !== nonce) return;
      step(event.data.direction);
    });
    window.addEventListener('message', function (event) {
      if (event.source !== parent || !event.data || event.data.type !== 'khef-slide-activate' || event.data.nonce !== nonce) return;
      document.body.classList.add('khef-content-enter');
    });
    window.addEventListener('keydown', function (event) {
      var target = event.target;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      var direction = event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ' ? 'next'
        : event.key === 'ArrowLeft' || event.key === 'PageUp' ? 'prev' : null;
      if (direction) { event.preventDefault(); event.stopImmediatePropagation(); step(direction); }
      else if (event.key === 'Escape' || event.key.toLowerCase() === 'q') {
        event.preventDefault(); parent.postMessage({ type: 'khef-slide-boundary', nonce: nonce, direction: 'close' }, '*');
      }
    }, true);
  })();
  </script>`
  const idx = html.toLowerCase().lastIndexOf('</body>')
  return idx === -1 ? html + bridge : html.slice(0, idx) + bridge + html.slice(idx)
}

export function CanvasViewer({ content, className, presentation = false, presentationActive = false, startRevealed = false, stepCommand, onPageNavigate, onPresentationNavigate, onPresentationReady }: CanvasViewerProps) {
  const [fullscreen, setFullscreen] = useState(false)
  const [contentHeight, setContentHeight] = useState<number | null>(null)
  const [presentationReady, setPresentationReady] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const bridgeNonce = useRef(crypto.randomUUID())

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => !prev)
  }, [])

  // Close fullscreen on Escape
  useEffect(() => {
    if (!fullscreen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [fullscreen])

  // Listen for height messages from the iframe (with threshold to prevent resize loops)
  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      if (!presentation && !fullscreen && e.data?.type === 'khef-canvas-page-nav' && e.data.nonce === bridgeNonce.current &&
          iframeRef.current && e.source === iframeRef.current.contentWindow &&
          ['next', 'prev'].includes(e.data.direction)) {
        onPageNavigate?.(e.data.direction)
        return
      }
      if (presentation && e.data?.type === 'khef-slide-boundary' && e.data.nonce === bridgeNonce.current &&
          iframeRef.current && e.source === iframeRef.current.contentWindow &&
          ['next', 'prev', 'close'].includes(e.data.direction)) {
        onPresentationNavigate?.(e.data.direction)
        return
      }
      if (e.data?.type === 'canvas-height' && typeof e.data.height === 'number') {
        if (iframeRef.current && e.source === iframeRef.current.contentWindow) {
          setContentHeight((prev) => {
            if (prev !== null && Math.abs(e.data.height - prev) <= 2) return prev
            return e.data.height
          })
        }
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [presentation, fullscreen, onPageNavigate, onPresentationNavigate])

  useEffect(() => {
    if (!presentation || !presentationReady || !stepCommand) return
    iframeRef.current?.contentWindow?.postMessage({
      type: 'khef-slide-step', nonce: bridgeNonce.current, direction: stepCommand.direction,
    }, '*')
  }, [presentation, presentationReady, stepCommand?.id])

  useEffect(() => {
    if (!presentation || !presentationReady || !presentationActive) return
    iframeRef.current?.contentWindow?.postMessage({
      type: 'khef-slide-activate', nonce: bridgeNonce.current,
    }, '*')
  }, [presentation, presentationReady, presentationActive])

  const srcDoc = presentation
    ? injectPresentationBridge(injectHeightReporter(content), bridgeNonce.current, startRevealed)
    : onPageNavigate
      ? injectPageNavigationBridge(injectHeightReporter(content), bridgeNonce.current)
      : injectHeightReporter(content)
  const iframeStyle = !presentation && !fullscreen && contentHeight ? { height: `${contentHeight}px` } : undefined

  return (
    <div class={clsx(styles.wrapper, fullscreen && styles.fullscreen, presentation && styles.presentation, className)}>
      {!presentation && <div class={styles.controls}>
        <button
          class={styles.controlButton}
          onClick={toggleFullscreen}
          title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        >
          {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
      </div>}
      <iframe
        ref={iframeRef}
        class={styles.iframe}
        srcDoc={srcDoc}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
        title="Canvas content"
        style={iframeStyle}
        onLoad={() => {
          setPresentationReady(true)
          if (presentation) requestAnimationFrame(() => requestAnimationFrame(() => onPresentationReady?.()))
        }}
      />
    </div>
  )
}
