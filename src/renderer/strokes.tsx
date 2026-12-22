import { useId, type ReactNode } from 'react'
import type { DrawingStyle, StrokeWeight } from '../shared'
import type { project } from './geometry'

export const colors = {
  red: '#f03534', orange: '#f86c15', green: '#03965c', blue: '#1469ee', purple: '#8547ea',
  yellow: '#ffca0a', cyan: '#00cde4', pink: '#fa438d', white: '#ffffff', black: '#171922'
}

const weights = { fine: 0.65, regular: 1, bold: 1.5 }
const widths = { standard: 3, sketch: 2, marker: 7, brush: 4, neon: 4, dashed: 2.6, chalk: 4.5, minimal: 1.4 }

// Work along the local x axis so a longer stroke never magnifies its wobble.
function edge(style: DrawingStyle, w: number, scale: number) {
  if (style === 'sketch') {
    const bend = Math.min(1.6, w * 0.04)
    return <>
      <path d={`M0 0 Q${w*.24} ${-bend} ${w*.55} 0 T${w} 0`} />
      <path strokeWidth={scale} opacity=".74" d={`M${w*.05} ${bend} Q${w*.42} ${-bend} ${w*.92} ${bend}`} />
    </>
  }
  if (style === 'marker') {
    const tilt = Math.min(w / 4, 3 * scale)
    return <g transform={`scale(1 ${scale})`} fill="currentColor">
      <path d={`M0 4 L${tilt} -4 Q${w*.3} -3.2 ${w*.64} -4.1 T${w} -3.6
        L${w-tilt} 3.5 Q${w*.6} 3 ${w*.45} 4 T0 4 Z`}/>
      <path opacity=".48" d={`M${tilt} -4.7 Q${w*.38} -4.2 ${w*.83} -5 L${w*.68} -4 Z`}/>
    </g>
  }
  if (style === 'brush') {
    return <path fill="currentColor" transform={`scale(1 ${scale})`}
      d={`M0 1 Q0 -4 ${w*.1} -3 C${w*.4} -2 ${w*.68} -2.5 ${w} 0
          Q${w*.7} .5 ${w*.32} 2.5 Q${w*.05} 5 0 1 Z
          M${w*.36} 3.5 Q${w*.55} 1.3 ${w*.9} 1 Q${w*.6} 2 ${w*.36} 3.5 Z`} />
  }
  return <line x1={0} x2={w} y1={0} y2={0} />
}

function oval(style: DrawingStyle, w: number, h: number, scale: number) {
  const a = w / 2, b = h / 2
  const d = Math.min(scale, a / 6, b / 6)
  if (style === 'brush') {
    // Two counter-wound contours meet at a dry tip at the top of the loop.
    return <path fill="currentColor" d={`M${a} 0
      C${1.55*a} ${-d} ${w+d} ${.42*b} ${w+d} ${b}
      C${w+d} ${1.56*b} ${1.54*a} ${h+3*d} ${a} ${h+3*d}
      C${.44*a} ${h+3*d} ${-3*d} ${1.56*b} ${-3*d} ${b}
      C${-3*d} ${.43*b} ${.46*a} ${-d} ${a} 0
      C${.48*a} ${d} ${3*d} ${.46*b} ${3*d} ${b}
      C${3*d} ${1.53*b} ${.5*a} ${h-3*d} ${a} ${h-3*d}
      C${1.54*a} ${h-3*d} ${w-2*d} ${1.56*b} ${w-2*d} ${b}
      C${w-2*d} ${.46*b} ${1.56*a} ${d} ${a} 0 Z`} />
  }
  const ellipse = <ellipse cx={a} cy={b} rx={a} ry={b} />
  if (style !== 'sketch') return ellipse
  return <>
    {ellipse}
    <path strokeWidth={scale} opacity=".8" d={`M${a} ${-1.5*d}
      C${1.55*a} ${-d} ${w+2*d} ${.45*b} ${w+d} ${b}
      C${w-d} ${1.55*b} ${1.55*a} ${h+2*d} ${a} ${h+d}
      C${.45*a} ${h-d} ${-d} ${1.55*b} ${-1.5*d} ${b}
      C${-2*d} ${.45*b} ${.45*a} ${2*d} ${a} ${d}`} />
  </>
}

// A repeating tile avoids allocating a screen-sized noise filter for every mark.
const flecks = Array.from({ length: 84 }, (_, i) => {
  const x = ((i * 137) % 229) / 10
  const y = ((i * 71 + i * i) % 167) / 10
  return `M${x} ${y}l.6 -.2`
}).join('')

function Chalk({ color, width, children }: { color: string; width: number; children: ReactNode }) {
  const id = useId()
  return <>
    <defs>
      <pattern id={id} patternUnits="userSpaceOnUse" width={23} height={17}>
        <rect width={23} height={17} fill={color} fillOpacity=".44" />
        <path d={flecks} stroke={color} strokeLinecap="round" strokeWidth="1.5" />
      </pattern>
    </defs>
    <g stroke={color} strokeWidth={width + 1.8} opacity=".23" strokeDasharray=".4 7 1 10">{children}</g>
    <g stroke={`url(#${id})`} strokeWidth={width}>{children}</g>
  </>
}

interface Props {
  item: ReturnType<typeof project>
  height: number
  style: DrawingStyle
  weight?: StrokeWeight
}

export function Shape({ item, height, style, weight = 'regular' }: Props) {
  const { mark, x1, y1, x2, y2, bounds } = item
  const { x, y, width: w, height: h } = bounds
  const color = colors[mark.color]
  const scale = weights[weight]
  // Keep the contrasting outline inside the gap between tightly spaced lines.
  const standardLine = style === 'standard' && mark.type === 'underline'
  const lineWidth = h > 0 ? Math.max(1.2, Math.min(2.5, h / 10)) : 2.5
  const width = (standardLine ? lineWidth : widths[style]) * scale
  const marker = style === 'marker'
  const brush = style === 'brush'
  const highlight = mark.type === 'highlight'
  const filledStroke = brush || (marker && (mark.type === 'underline' || mark.type === 'arrow'))
  const contrast = mark.color === 'white' || mark.color === 'yellow' ? '#1e2330' : '#ffffff'

  function geometry() {
    switch (mark.type) {
      case 'highlight':
      case 'rect': {
        if (marker && highlight) {
          const tilt = Math.min(5 * scale, w / 5)
          const grain = Math.min(scale * 1.6, h / 5)
          return <g transform={`translate(${x} ${y})`} fill="currentColor">
            <path opacity=".8" d={`M0 ${h} L${tilt} 0 Q${w*.38} ${grain} ${w} 0
              L${w-tilt} ${h} Q${w*.6} ${h-grain} 0 ${h}Z`}/>
            <path opacity=".45" d={`M0 ${h} Q${w*.54} ${h-grain*2} ${w-tilt} ${h}
              L${w-tilt} ${h+grain} Q${w*.4} ${h-grain} 0 ${h+grain}Z`}/>
          </g>
        }
        if (!brush && style !== 'sketch') {
          const radius = marker || style === 'minimal' ? 2 : Math.min(9, h / 4)
          return <rect {...bounds} rx={radius} />
        }
        return <g transform={`translate(${x} ${y})`}>
          {edge(style, w, scale)}
          <g transform={`translate(${w} 0) rotate(90)`}>{edge(style, h, scale)}</g>
          <g transform={`translate(${w} ${h}) rotate(180)`}>{edge(style, w, scale)}</g>
          <g transform={`translate(0 ${h}) rotate(-90)`}>{edge(style, h, scale)}</g>
        </g>
      }
      case 'circle':
        return <g transform={`translate(${x} ${y})`}>{oval(style, w, h, scale)}</g>
      case 'underline': {
        const padding = Math.min(height / 2, (marker || brush ? 4 * scale : width / 2) + 1)
        const bottom = Math.max(padding, Math.min(height - padding, y + h))
        return <g transform={`translate(${x} ${bottom})`}>{edge(style, w, scale)}</g>
      }
      case 'arrow': {
        const length = Math.hypot(x2 - x1, y2 - y1)
        const angle = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI
        const head = Math.min((marker || brush ? 17 : style === 'minimal' ? 10 : 13) * Math.sqrt(scale), length / 2)
        const filled = marker || brush
        return <g transform={`translate(${x1} ${y1}) rotate(${angle})`}>
          {edge(style, filled ? length - head * .45 : length, scale)}
          <path strokeDasharray="none" fill={filled ? 'currentColor' : 'none'}
            d={`M${length-head} ${-head*.55} L${length} 0 L${length-head} ${head*.55} ${filled ? `L${length-head*.7} 0 Z` : ''}`} />
        </g>
      }
      default: return null
    }
  }

  const shape = geometry()
  if (!shape) return null
  const stroke = highlight ? width * .55 : width
  const outline = standardLine ? Math.max(.8, lineWidth * .5) : 2
  const dash = style === 'dashed' ? `${7*scale} ${7*scale}` : undefined
  return <g fill="none" color={color} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={dash}>
    {highlight && !marker && <rect {...bounds} rx={3} fill={color} fillOpacity={.17 + .09 * scale} />}
    {((!highlight && !marker) || mark.color === 'white') && <g color={contrast} stroke={contrast}
      opacity={highlight ? .35 : style === 'minimal' || standardLine ? .58 : .85} strokeWidth={filledStroke ? 1.7 : stroke + outline}>{shape}</g>}
    {style === 'neon' ? <>
      <g stroke={color} strokeWidth={stroke + 1} style={{ filter: `drop-shadow(0 0 ${3*scale}px ${color})` }}>{shape}</g>
      <g stroke={mark.color === 'white' ? '#d5f5ff' : '#fff'} strokeWidth={stroke * .35}>{shape}</g>
    </> : style === 'chalk' ? <Chalk width={stroke} color={color}>{shape}</Chalk> :
      <g stroke={filledStroke ? 'none' : color} strokeWidth={stroke}
        opacity={marker ? (highlight ? .43 : .62) : highlight ? .54 : 1}>{shape}</g>}
  </g>
}
