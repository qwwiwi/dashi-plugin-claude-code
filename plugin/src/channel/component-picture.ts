// A component as ONE self-contained html document meant for a screenshot: the
// markup and the stylesheet are the vendored ones, unchanged. What differs from
// the widget is only what a still picture needs:
//
// - no size budget: the widget version of long data is cut to a text preview
//   («…ещё N», 600 px), a picture is as high as its content;
// - nothing waits for a tap: job details are open, the edge list and the value
//   table the widget hides behind the drawing are shown, buttons are hidden;
// - nothing moves: css animations are off (they all run FROM a start state TO
//   the plain style, so «off» is the final state) and the 3d packs keep their
//   first frame;
// - no network: a CSP on top of the browser's own resolver rule.

import { readFileSync } from 'fs'

import { escape, templates, validate } from '../../vendor/html-components/index.mjs'
import type { ComponentName } from '../schemas.js'

export type ComponentPicture =
  | { ok: true; html: string }
  | { ok: false; reason: string; badData: boolean }

const VENDOR_DIR = new URL('../../vendor/html-components/telegram/', import.meta.url)
const stylesheet = (file: string): string => readFileSync(new URL(file, VENDOR_DIR), 'utf8')

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"

const PICTURE_CSS = `
:root{hyphens:auto}
*{animation:none!important;transition:none!important}
main{max-width:none!important;max-height:none!important;overflow:visible!important}
#stage{max-height:none!important;overflow:visible}
#stage button{display:none!important}
#stage svg,#stage canvas{max-height:none!important}
.ledger li{height:auto!important}
:is(.flowchart,.architecture,.network3d) .ledger li{min-height:31px;padding:5px 0}
.timeline-roadmap .ledger li{min-height:48px;padding:15px 0;align-items:flex-start}
.timeline-roadmap .ledger b{line-height:18px}
.timeline-roadmap .ledger li:before{flex:none;margin-top:2px}
.timeline-roadmap .ledger li+li:after{display:none}
.timeline-roadmap .ledger li:not(:last-child):after{display:block;content:'';position:absolute;left:13px;top:33px;bottom:-15px;height:auto;border-left:1px solid var(--line)}
.ledger li>*{white-space:normal!important;overflow:visible!important;overflow-wrap:anywhere}
.ledger b{text-align:right}
:is(.flowchart,.architecture,.network3d) .ledger{display:block!important}
#matrix{display:table!important;margin-top:8px}
#matrix th,#matrix td{height:auto;line-height:16px;padding:4px 3px;white-space:normal;overflow:visible;overflow-wrap:anywhere;vertical-align:bottom}
.number,.bars strong{white-space:nowrap}
.bars section{grid-template-columns:minmax(0,1fr) minmax(0,1fr) minmax(4ch,max-content)}
`

// Runs before the pack's own script. The 3d packs turn on a timer: without it
// the first frame stays, the same on every render. Their canvas is 2x, half of
// what a sharp picture needs, so its backing store is doubled.
const BEFORE = `
window.setInterval=()=>0;
const proto=HTMLCanvasElement.prototype,original=proto.getContext;
proto.getContext=function(kind){
  this.width*=2;this.height*=2;
  const ctx=original.call(this,kind);
  if(ctx)ctx.scale(2,2);
  return ctx;
};`

// Status jobs: every job that has details is open (as a widget they are an
// accordion, one at a time). A long number shrinks instead of breaking into two
// lines that read as two numbers; a long label shrinks into its node instead of
// running over the next one (the list below the drawing has it in full size).
// Donut: the gap of a sector's dash is made longer than the ring; one that ends
// exactly at the seam leaves a small triangle there.
const AFTER = `
for(const job of document.querySelectorAll('details')){
  job.removeAttribute('name');
  if(job.querySelector('.detail').textContent!=='нет данных')job.open=true;
}
for(const ring of document.querySelectorAll('.sweep'))
  ring.setAttribute('stroke-dasharray',ring.getAttribute('stroke-dasharray').split(' ')[0]+' 200');
for(const number of document.querySelectorAll('.number')){
  const size=parseFloat(getComputedStyle(number).fontSize),fit=number.clientWidth/number.scrollWidth;
  if(fit<1)number.style.fontSize=size*fit*.97+'px';
}
for(const label of document.querySelectorAll('.flowchart svg text,.architecture svg text')){
  const node=label.previousElementSibling;
  if(!node||!/^(rect|polygon)$/.test(node.tagName))continue;
  const room=node.getBBox().width*(node.tagName==='rect'?.92:.8),length=label.getComputedTextLength();
  if(length>room)label.setAttribute('font-size',Math.max(6,14*room/length));
}`

function stylesheetFor(name: ComponentName, data: Record<string, unknown>, visual: boolean): string {
  if (visual) return stylesheet('visuals.css')
  return stylesheet(name === 'status' && data.m !== undefined ? 'status.css' : 'widgets.css')
}

function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const item of value) yield* strings(item)
  else if (typeof value === 'object' && value !== null) yield* strings(Object.values(value))
}

// Builds the document. A picture cannot be redacted after the fact, so the
// redaction is a gate here, fail-closed like the one for widget code: if it
// would change any text of the data or anything in the final document, there
// is no picture (the plain-text version goes out, redacted). The raw texts are
// checked too: escaping (`&` -> `&amp;`) could hide a configured secret from a
// check of the html alone.
export function componentPicture(
  name: ComponentName,
  data: Record<string, unknown>,
  redact: (text: string) => string,
): ComponentPicture {
  const template = templates[name]
  if (template === undefined || !validate(name, data)) {
    return { ok: false, reason: 'INVALID_DATA: data does not match the component schema', badData: true }
  }
  let html: string
  try {
    const title = typeof data.title === 'string' ? `<h1>${escape(data.title)}</h1>` : ''
    html =
      `<!doctype html><html lang="ru"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">` +
      `<style>${stylesheetFor(name, data, template.visual === true)}</style><style>${PICTURE_CSS}</style>` +
      `<script>{${BEFORE}}</script><main class="${name}">${title}${template.body(data)}</main><script>{${AFTER}}</script></html>`
  } catch (err) {
    return { ok: false, reason: `RENDER_ERROR: ${err instanceof Error ? err.message : String(err)}`, badData: true }
  }
  for (const text of [...strings(data), html]) {
    if (redact(text) !== text) {
      return { ok: false, reason: 'the data contains something that looks like a secret', badData: false }
    }
  }
  return { ok: true, html }
}
