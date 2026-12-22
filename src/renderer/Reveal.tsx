import { useId, type CSSProperties, type ReactNode } from 'react'
import { isMask, type DrawingEffect } from '../shared'
import type { project } from './geometry'

type Item = ReturnType<typeof project>

interface Props {
  item: Item
  effect: DrawingEffect
  delay: number
  children: ReactNode
}

// Reveal the finished artwork through a moving stencil. This works on fills,
// broken lines and textured edges without changing the pen's own dash pattern.
function penPath({ bounds, mark, x1, x2, y1, y2 }: Item) {
  const { x, y, width: w, height: h } = bounds
  const right = x + w
  const bottom = y + h
  const r = Math.min(w / 4, h / 4, 8)
  switch (mark.type) {
    case 'rect':
      return {
        d: `M${x+r} ${y} H${right-r} Q${right} ${y} ${right} ${y+r}
            V${bottom-r} Q${right} ${bottom} ${right-r} ${bottom}
            H${x+r} Q${x} ${bottom} ${x} ${bottom-r} V${y+r} Q${x} ${y} ${x+r} ${y} Z`,
        distance: 2 * (w + h), width: 24
      }
    case 'circle': {
      const cx = x + w / 2
      const arc = `A${w/2} ${h/2} 0 0 1`
      return {
        d: `M${cx} ${y} ${arc} ${cx} ${bottom} ${arc} ${cx} ${y}`,
        distance: Math.PI * Math.hypot(w, h) / Math.SQRT2, width: 24
      }
    }
    case 'underline':
      return { d: `M${x-12} ${bottom} H${right+12}`, distance: w, width: 32 }
    case 'highlight':
      return { d: `M${x-10} ${y+h/2} H${right+10}`, distance: w, width: h + 24 }
    case 'arrow': {
      // Follow the actual direction, including upward and left-pointing arrows.
      const distance = Math.hypot(x2 - x1, y2 - y1)
      if (!distance) return
      const dx = (x2 - x1) / distance
      const dy = (y2 - y1) / distance
      return { d: `M${x1-12*dx} ${y1-12*dy} L${x2+12*dx} ${y2+12*dy}`, distance, width: 48 }
    }
  }
}

export function Reveal({ item, effect, delay, children }: Props) {
  const id = useId()
  if (effect === 'none' || isMask(item.mark)) return <>{children}</>
  const pen = effect === 'draw' && penPath(item)
  if (!pen) {
    return <g className="mark-fade" style={{ animationDelay: delay + 'ms' }}>{children}</g>
  }
  const { x, y, width, height } = item.bounds
  const timing = {
    '--ink-delay': delay + 'ms',
    '--ink-time': Math.min(640, 220 + pen.distance * .44) + 'ms'
  } as CSSProperties
  return <g style={timing}>
    <defs>
      <mask id={id} maskUnits="userSpaceOnUse" x={x-32} y={y-32} width={width+64} height={height+64}>
        <path className="ink-path" d={pen.d} fill="none" stroke="white" strokeWidth={pen.width}
          strokeLinejoin="round" pathLength={100} strokeDasharray="100 100" />
      </mask>
    </defs>
    <g className="ink-art" mask={`url(#${id})`}>{children}</g>
  </g>
}
