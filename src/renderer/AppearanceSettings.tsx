import { useState } from 'react'
import { Moon, RotateCcw, Sun } from 'lucide-react'
import { drawingEffects, drawingStyles, markTypes, strokeWeights, type Appearance, type Mark } from '../shared'
import { messages, type Language } from '../i18n'
import { Scene, StyleSample } from './Overlay'

const size = { width: 408, height: 108 }
type Example = Mark['type'] | 'demo'

function Preview({ appearance, language }: { appearance: Appearance; language: Language }) {
  const t = messages[language]
  const [tool, setTool] = useState<Example>('demo')
  const [night, setNight] = useState<boolean>()
  const [replay, setReplay] = useState(0)
  const dark = night ?? (appearance.style === 'neon' || appearance.style === 'chalk')
  const privacy = tool === 'mosaic' || tool === 'redact'
  const base: Mark = {
    type: 'rect', x1: 669, y1: 290, x2: 935, y2: 720,
    color: dark ? 'cyan' : 'red'
  }
  const arrow: Mark = { ...base, type: 'arrow', x1: 480, y1: 760, x2: 645, y2: 535 }
  const underline: Mark = { ...base, type: 'underline', x1: 66, y1: 310, x2: language === 'en' ? 391 : 253, y2: 525 }
  function sample(): Mark[] {
    switch (tool) {
      case 'demo': return [underline, arrow, { ...base, type: 'circle' }]
      case 'arrow': return [arrow]
      case 'underline': return [underline]
      case 'highlight': return [{ ...base, type: tool, color: 'yellow', x1: 700, y1: 370, x2: 900, y2: 640 }]
      case 'text': return [{ ...base, type: tool, label: t.sampleNote, x1: 392, y1: 106 }]
      case 'number': return [{ ...base, type: tool, label: '1', x1: 636, y1: 500, x2: 636, y2: 500 }]
      case 'mosaic': case 'redact': return [{ ...base, type: tool, x1: 503, x2: 960, y1: 350, y2: 650 }]
      default: return [{ ...base, type: tool }]
    }
  }
  const marks = sample()
  const key = [tool, appearance.style, appearance.weight, appearance.effect, dark, language, replay].join('-')
  return <div className="preview">
    <div className="preview-tools">
      <label>{t.preview}
        <select value={tool} onChange={event => setTool(event.target.value as Example)}>
          <option value="demo">{t.demo}</option>
          {markTypes.map(type => <option key={type} value={type}>{t.tools[type]}</option>)}
        </select>
      </label>
      <button className="icon end" type="button" onClick={() => setNight(!dark)} aria-label={t.theme} title={t.theme}>
        {dark ? <Sun size={15}/> : <Moon size={15}/>}
      </button>
      <button className="icon" type="button" disabled={privacy || appearance.effect === 'none'}
        onClick={() => setReplay(n => n+1)} aria-label={t.replay} title={t.replay}><RotateCcw size={15}/></button>
    </div>
    <svg className={dark ? 'demo night' : 'demo'} viewBox="0 0 408 108" aria-hidden="true">
      <text x={27} y={49} fill="currentColor" fontSize={18} fontWeight={650}>{t.sampleTitle}</text>
      <text x={28} y={74} fill="currentColor" opacity=".68" fontSize={13}>{privacy ? t.sampleContact : t.sampleDetail}</text>
      <text x={privacy ? 298 : 327} y={61} fill="currentColor" fontWeight={600} fontSize={privacy ? 16 : 18}
        textAnchor="middle">{privacy ? 'alex@example.com' : t.sampleDate}</text>
      <Scene key={key} {...appearance} marks={marks} animate={marks.map((_, i) => i)} size={size}/>
    </svg>
    <p className={privacy ? 'mask-hint' : ''}>{privacy ? t.maskWarning : t.styleHint}</p>
  </div>
}

export default function AppearanceSettings({ appearance, onChange, language, disabled }: {
  appearance: Appearance; onChange: (appearance: Appearance) => void; language: Language; disabled: boolean
}) {
  const t = messages[language]
  return <fieldset className="appearance" disabled={disabled}>
    <legend>{t.styleTitle}</legend>
    <div className="swatches">
      {drawingStyles.map(style => <label key={style} data-pen={style}>
        <input type="radio" name="style" value={style} checked={appearance.style === style}
          onChange={() => onChange({ ...appearance, style })}/>
        <StyleSample style={style} weight={appearance.weight}/>
        {t.styles[style]}
      </label>)}
    </div>
    <div className="pen-options">
      <label>{t.weight}
        <select value={appearance.weight} onChange={e => onChange({ ...appearance, weight: e.target.value as Appearance['weight'] })}>
          {strokeWeights.map(id => <option key={id} value={id}>{t.weights[id]}</option>)}
        </select>
      </label>
      <label>{t.effect}
        <select value={appearance.effect} onChange={e => onChange({ ...appearance, effect: e.target.value as Appearance['effect'] })}>
          {drawingEffects.map(id => <option key={id} value={id}>{t.effects[id]}</option>)}
        </select>
      </label>
    </div>
    <Preview appearance={appearance} language={language}/>
  </fieldset>
}
