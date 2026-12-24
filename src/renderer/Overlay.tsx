import { useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react'
import { isMask, type AgentCursor, type Drawing, type DrawingStyle, type StrokeWeight, type TargetPoint } from '../shared'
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

// Keep numbers beside the target so the original icon or label stays visible.
function ChoicePins({ targets, size }: { targets: TargetPoint[]; size: Size }) {
  const points = targets.map(({ x, y }) => ({ x: x * size.width / 1000, y: y * size.height / 1000 }))
  const placed: TargetPoint[] = []
  return <g style={{ filter: 'drop-shadow(0 2px 4px #07172480)' }}>
    {points.map(({ x, y }, index) => {
      const clamp = (v: number, max: number) => Math.max(16, Math.min(max - 16, v))
      const offsets = [[32, -32], [-32, -32], [32, 32], [-32, 32], [0, -48], [0, 48], [56, 0], [-56, 0]]
      const positions = offsets.map(([dx, dy]) => ({ x: clamp(x + dx, size.width), y: clamp(y + dy, size.height) }))
      const pin = positions.find(p => [...points, ...placed].every(q => Math.hypot(p.x - q.x, p.y - q.y) > 31)) ?? positions[0]
      placed.push(pin)
      const angle = Math.atan2(pin.y - y, pin.x - x)
      return <g key={index}>
        <line x1={x + Math.cos(angle) * 16} y1={y + Math.sin(angle) * 16} x2={pin.x} y2={pin.y}
          stroke="#133246" strokeWidth={4}/>
        <line x1={x + Math.cos(angle) * 16} y1={y + Math.sin(angle) * 16} x2={pin.x} y2={pin.y}
          stroke="#92f6ff" strokeWidth={2}/>
        <circle cx={x} cy={y} r={16} fill="none" stroke="#092331" strokeWidth={4}/>
        <circle cx={x} cy={y} r={16} fill="none" stroke="#92f6ff" strokeWidth={2}/>
        <circle cx={pin.x} cy={pin.y} r={13} fill="#92f6ff" stroke="#0c2e40" strokeWidth={2}/>
        <text x={pin.x} y={pin.y + 5} fontSize={14} fontWeight={750} fontFamily={family} textAnchor="middle" fill="#092331">
          {index + 1}
        </text>
      </g>
    })}
  </g>
}

function AgentPointer({ cursor, size }: { cursor: AgentCursor; size: Size }) {
  const id = useId()
  const { phase } = cursor
  const [from] = useState(cursor.from)
  const x = cursor.x * size.width / 1000
  const y = cursor.y * size.height / 1000
  const offset = {
    transform: `translate(${x}px, ${y}px)`,
    '--cursor-x': from.x * size.width / 1000 + 'px',
    '--cursor-y': from.y * size.height / 1000 + 'px'
  } as CSSProperties
  const amber = phase === 'confirm'
  const accent = amber ? '#ffda71' : '#69f5ff'
  // Mirror near the viewport edges while keeping the tip at the exact hit point.
  const flip = `scale(${x > size.width - 30 ? -1 : 1} ${y > size.height - 30 ? -1 : 1})`
  const arrow = 'M0 0 L22 11 Q24 12 21 13 L13 15 L9 23 Q8 25 7 22 Z'
  return <g pointerEvents="none">
    <g data-agent-cursor={phase} style={offset}>
      <defs>
        <linearGradient id={id} x1="15%" y1="0%" x2="75%" y2="95%">
          <stop stopColor={accent}/>
          <stop offset="1" stopColor={amber ? '#ff842b' : '#5855e8'}/>
        </linearGradient>
      </defs>
      {phase !== 'move' && <g key={cursor.sequence} className={phase === 'click' ? 'cursor-pulse' : undefined} fill="none">
        <circle r={14} stroke="#102134" strokeWidth={3.5} opacity=".65"/>
        <circle r={14} stroke={accent} strokeWidth={2}/>
      </g>}
      <g transform={flip} strokeLinejoin="round" style={{ filter: 'drop-shadow(0 2px 2px #07152570)' }}>
        <path d={arrow} stroke="#101d42" strokeWidth={4}/>
        <path d={arrow} fill={`url(#${id})`} stroke="white" strokeWidth={2}/>
      </g>
    </g>
  </g>
}

export function Scene({ marks, labelGaps, style, weight, effect, animate = [], targets, cursor, size }: Drawing & { size: Size }) {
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
    const label = layoutLabel(item, size, obstacles, text => context.measureText(text).width, labelGaps?.[index])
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
    {targets && <ChoicePins targets={targets} size={size}/>}
    {cursor && <AgentPointer cursor={cursor} size={size}/>}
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
