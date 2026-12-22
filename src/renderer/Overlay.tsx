import { useEffect, useId, useState, type ReactNode } from 'react'
import { isMask, type Drawing, type DrawingStyle, type StrokeWeight } from '../shared'
import { maskBounds } from '../masking'
import { colors, Shape } from './strokes'
import { layoutLabel, project } from './geometry'
import { Reveal } from './Reveal'

const family = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })
type Size = ReturnType<typeof viewport>

export function StyleSample({ style, weight }: { style: DrawingStyle; weight?: StrokeWeight }) {
  const size = { width: 68, height: 22 }
  const item = project({ type: 'underline', color: style === 'neon' ? 'cyan' : 'red', x1: 80, y1: 0, x2: 920, y2: 500 }, size)
  return <svg aria-hidden="true" {...size} viewBox="0 0 68 22">
    <Shape item={item} height={size.height} style={style} weight={weight} />
  </svg>
}

// This opaque tile never includes pixels from the underlying desktop.
const tiles = Array.from({ length: 64 }, (_, i) => {
  const shade = 47 + ((i * 17 + i * i * 13) % 67)
  return <rect key={i} x={i % 8 * 7} y={Math.floor(i / 8) * 7} width={7} height={7}
    fill={`rgb(${shade},${shade+5},${shade+14})`} />
})

function Caption({ label, style, color, weight }: {
  label: NonNullable<ReturnType<typeof layoutLabel>>; style: DrawingStyle; color: string; weight: StrokeWeight
}) {
  const { box, lines } = label
  const dark = style === 'chalk' || style === 'neon' || color === colors.white
  const ink = color === colors.black && dark ? '#c9d4dc' : color
  const thickness = { fine: 1, regular: 1.75, bold: 2.5 }[weight]
  const radius = { standard: 7, sketch: 10, marker: 2, brush: 3, chalk: 4, neon: 7, minimal: 3, dashed: 6 }[style]
  const outline = style === 'minimal' || style === 'marker' ? 'none' : ink
  return <g transform={`translate(${box.x} ${box.y})`} style={{
    filter: style === 'neon' ? `drop-shadow(0 0 4px ${ink})` : 'drop-shadow(0 1px 2px #07152547)'
  }}>
    <rect width={box.width} height={box.height} rx={radius} fill={dark ? '#14222b' : '#fffefa'}
      stroke={outline} strokeWidth={thickness} strokeDasharray={style === 'dashed' ? '5 4' : undefined}/>
    {style === 'sketch' && <rect x={1} y={1.5} width={box.width-1} height={box.height-1} rx={8}
      stroke={ink} opacity=".65" fill="none" transform="rotate(-.6)"/>}
    {style === 'marker' && <path fill={ink} opacity=".25" d={`M4 3 H${box.width} l-4 ${box.height-6} H0Z`}/>}
    {style === 'minimal' && <rect width={thickness+1} height={box.height} fill={ink} rx={1}/>}
    {style === 'brush' && <path fill={ink} d={`M0 0 Q10 ${box.height/2} 2 ${box.height} H0Z`}/>}
    <text fill={dark ? '#f5fbff' : '#17242e'} fontFamily={family} fontSize={14} fontWeight={600}>
      {lines.map((line, i) => <tspan key={i} x={12} y={20+i*20}>{line}</tspan>)}
    </text>
  </g>
}

export function Scene({ marks, style, weight, effect, animate = [], size }: Drawing & { size: Size }) {
  const id = useId()
  const [context] = useState(() => {
    const ctx = document.createElement('canvas').getContext('2d')!
    ctx.font = '600 14px ' + family
    return ctx
  })
  const items = marks.map(mark => project(mark, size))
  const spotlights = items.filter(item => item.mark.type === 'spotlight')
  const obstacles = items.filter(item => item.mark.type !== 'text').map(item => item.bounds)
  const labels: ReactNode[] = []
  const masks: ReactNode[] = []
  let number = 0
  const shapes = items.map((item, index) => {
    const { mark, bounds } = item
    if (isMask(mark)) {
      const box = maskBounds(mark, size)
      masks.push(<g key={index}>
        <rect {...box} fill="#000"/>
        {mark.type === 'mosaic' && <rect {...box} fill={`url(#${id}-pixels)`}/>}
      </g>)
      return null
    }
    const pen = mark.style ?? style
    const thickness = mark.weight ?? weight
    const order = animate.indexOf(index)
    const motion = order < 0 ? 'none' : mark.effect ?? effect
    const delay = Math.max(order, 0) * Math.min(motion === 'draw' ? 280 : 85, 2200 / Math.max(1, animate.length))
    const color = colors[mark.color]
    const key = index + JSON.stringify(mark)
    if (mark.type === 'number') {
      number++
      const r = { fine: 10, regular: 13, bold: 16 }[thickness]
      const cx = Math.max(r+2, Math.min(size.width-r-2, bounds.x + bounds.width/2))
      const cy = Math.max(r+2, Math.min(size.height-r-2, bounds.y + bounds.height/2))
      const ink = ['white', 'yellow', 'cyan'].includes(mark.color) ? '#111827' : '#fff'
      return <Reveal key={key} item={item} effect={motion} delay={delay}>
        <g transform={`translate(${cx} ${cy})`} style={{ filter: `drop-shadow(0 1px 3px ${pen === 'neon' ? color : '#07152566'})` }}>
          <circle r={r} fill={color} stroke={ink} strokeWidth={1.6} strokeDasharray={pen === 'dashed' ? '4 3' : undefined}/>
          <text textAnchor="middle" y={r*.36} fontFamily={family} fontWeight={750} fontSize={r} fill={ink}>{mark.label ?? number}</text>
        </g>
      </Reveal>
    }
    const label = layoutLabel(item, size, obstacles, text => context.measureText(text).width)
    if (label) {
      obstacles.push(label.box)
      labels.push(<Reveal key={key} item={item} effect={motion === 'none' ? 'none' : 'fade'}
        delay={delay + (motion === 'draw' && mark.type !== 'text' ? 240 : 0)}>
        <Caption label={label} style={pen} weight={thickness} color={color}/>
      </Reveal>)
    }
    if (mark.type === 'text') return null
    const shape = mark.type === 'spotlight' ? { ...item, mark: { ...mark, type: 'rect' as const } } : item
    return <Reveal key={key} item={shape} effect={motion} delay={delay}>
      <Shape item={shape} height={size.height} style={pen} weight={thickness}/>
    </Reveal>
  })
  return <>
    {spotlights.length > 0 && <>
      <mask id={id + '-light'} maskUnits="userSpaceOnUse" x={0} y={0} {...size}>
        <rect {...size} fill="white"/>
        {spotlights.map(({ bounds }, i) => <rect key={i} {...bounds} rx={Math.min(8, bounds.height/4)} fill="black"/>)}
      </mask>
      <rect {...size} fill="#060d19" opacity=".62" mask={`url(#${id}-light)`}/>
    </>}
    {shapes}
    {labels}
    {masks.length > 0 && <>
      <defs>
        <pattern id={id + '-pixels'} patternUnits="userSpaceOnUse" width={56} height={56}>
          <rect width={56} height={56} fill="#3a4250"/>
          {tiles}
        </pattern>
      </defs>
      {masks}
    </>}
  </>
}

export default function Overlay(drawing: Drawing) {
  const [screen, setScreen] = useState(viewport)
  useEffect(() => {
    const resize = () => setScreen(viewport())
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  return (
    <svg aria-hidden="true" data-style={drawing.style} {...screen}
      style={{ position: 'fixed', inset: 0, pointerEvents: 'none', overflow: 'hidden' }}>
      <Scene {...drawing} size={screen}/>
    </svg>
  )
}
