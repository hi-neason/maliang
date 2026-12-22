import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUp, Check, CircleX, Eraser, Eye, EyeOff, GripVertical, LoaderCircle,
  PenLine, ShieldCheck, Undo2, Redo2, Languages, X, Cable
} from 'lucide-react'
import { defaultAppearance, promptOverhang, type Appearance, type Bridge, type PanelState, type Drawing } from '../shared'
import { languages, messages, type Language } from '../i18n'
import Overlay from './Overlay'
import AppearanceSettings from './AppearanceSettings'
import './reveal.css'
import brush from '../../resources/brush.svg'
import './style.css'

declare global { interface Window { maliang: Bridge } }
const api = window.maliang
const logo = <img className="logo" src={brush} alt="" draggable={false} />
const spinner = <LoaderCircle className="spin" size={16} />

function Layer() {
  const [drawing, setDrawing] = useState<Drawing>({ marks: [], ...defaultAppearance })
  useEffect(() => api.onMarks(setDrawing), [])
  return <Overlay {...drawing}/>
}

function Settings({ state }: { state: PanelState }) {
  const { config } = state
  const [language, setLanguage] = useState(config.language)
  const t = messages[language]
  const [baseUrl, setUrl] = useState(config.baseUrl)
  const [model, setModel] = useState(config.model)
  const [appearance, setAppearance] = useState<Appearance>({
    style: config.style, weight: config.weight, effect: config.effect
  })
  const [showModel, setShowModel] = useState(!config.configured)
  const [apiKey, setKey] = useState('')
  const [reveal, setReveal] = useState(false)
  const [reuse, setReuse] = useState(config.hasKey)
  const [error, setError] = useState(state.message)
  const [passed, setPassed] = useState(false)
  const [work, setWork] = useState('')
  const keep = reuse && baseUrl.trim() === config.baseUrl
  async function run(mode: 'save' | 'test') {
    if (work) return
    setWork(mode)
    setError('')
    setPassed(false)
    try {
      const msg = await api.configure(mode, { baseUrl, model, apiKey, ...appearance, language }, keep)
      if (msg) setShowModel(true)
      setError(msg)
      if (mode === 'test') setPassed(!msg)
    } catch { setShowModel(true); setError(t.errors.operation) }
    finally { setWork('') }
  }
  return <form className="card settings" lang={language} noValidate onChange={() => { setPassed(false); setError('') }}
    onSubmit={e => { e.preventDefault(); void run('save') }}>
    <header className="drag">
      {logo}<b>{t.settingsTitle}</b>
      <label className="language end" title={t.language}>
        <Languages size={16} aria-hidden="true"/>
        <select aria-label={t.language} value={language} disabled={!!work}
          onChange={event => setLanguage(event.target.value as Language)}>
          {languages.map(id => <option key={id} value={id} lang={id}>{messages[id].languageName}</option>)}
        </select>
      </label>
      <button type="button" className="icon" aria-label={t.close} onClick={() => api.action(config.configured ? 'prompt' : 'hide')}><X size={17}/></button>
    </header>
    <div className="settings-switch">
      <button type="button" disabled={!!work} aria-pressed={!showModel} onClick={() => setShowModel(false)}>{t.appearance}</button>
      <button type="button" disabled={!!work} aria-pressed={showModel} onClick={() => setShowModel(true)}>{t.vision}</button>
    </div>
    <section hidden={showModel}>
      <AppearanceSettings appearance={appearance} language={language} onChange={setAppearance} disabled={!!work}/>
    </section>
    <section hidden={!showModel}>
      <h1>{t.vision}</h1>
      <p>{t.modelHelp}</p>
      <fieldset className="model-fields" disabled={!!work}>
        <label>{t.baseUrl}<input type="url" spellCheck={false} required placeholder="https://api.openai.com/v1"
          value={baseUrl} onChange={e => setUrl(e.target.value)}/></label>
        <label>{t.model}<input required spellCheck={false} placeholder={t.modelHint}
          value={model} onChange={e => setModel(e.target.value)}/></label>
        <label htmlFor="key">{t.apiKey}
          {keep ? <button type="button" className="link end" onClick={() => { setReuse(false); setPassed(false) }}>{t.removeKey}</button>
            : <small className="end">{t.optionalKey}</small>}
        </label>
        <div className="secret">
          <input id="key" autoComplete="off" spellCheck={false} type={reveal ? 'text' : 'password'} value={apiKey}
            placeholder={keep ? t.keepKey : t.keyHint} onChange={e => setKey(e.target.value)}/>
          <button type="button" className="icon" aria-label={reveal ? t.hideKey : t.showKey} onClick={() => setReveal(!reveal)}>
            {reveal ? <EyeOff size={16}/> : <Eye size={16}/>}
          </button>
        </div>
      </fieldset>
      <div className={'notice ' + (error ? 'error' : passed ? 'good' : '')} role="status">
        {error || (passed ? <><Check size={16}/>{t.passed}</> :
          work === 'test' ? t.testing :
          <><ShieldCheck size={16}/>{t.privacy}</>)}
      </div>
    </section>
    <footer>
      {showModel && <button type="button" disabled={!!work} onClick={() => void run('test')}>{work === 'test' ? spinner : <Cable size={16}/>}{t.test}</button>}
      <button className="primary" type="submit" disabled={!!work}>{work === 'save' && spinner}{config.configured ? t.save : t.start}</button>
    </footer>
  </form>
}

function Prompt({ state, instruction, setText }: {
  state: PanelState; instruction: string; setText: (value: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const t = messages[state.config.language]
  const hasSession = state.count > 0 || state.canUndo || state.canRedo
  const closeLabel = hasSession ? t.collapse : t.closeInput
  useEffect(() => {
    const focus = () => { input.current?.focus() }
    focus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [state.revision])
  return <form className="card prompt" onSubmit={e => {
    e.preventDefault()
    if (!state.busy && instruction.trim()) api.submit(instruction)
  }}>
    <div className="row">
      <span className="prompt-grip drag" role="img" aria-label={t.drag} title={t.drag}>
        <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
          <circle cx="2.5" cy="3" r="1.35"/><circle cx="7.5" cy="3" r="1.35"/>
          <circle cx="2.5" cy="8" r="1.35"/><circle cx="7.5" cy="8" r="1.35"/>
          <circle cx="2.5" cy="13" r="1.35"/><circle cx="7.5" cy="13" r="1.35"/>
        </svg>
      </span>
      <button type="button" className="prompt-settings" aria-label={t.modelStyle} title={t.modelStyle} onClick={() => api.action('settings')}>
        {logo}
      </button>
      <input aria-label={t.instruction} ref={input} value={instruction} maxLength={1200} onChange={e => setText(e.target.value)}
        placeholder={state.count ? t.continuePrompt : t.prompt} autoComplete="off"/>
      {!instruction && <svg className="current" aria-hidden="true" viewBox="0 0 120 28" fill="none">
        <path d="M0 16 C44 17 46 -2 79 13 S111 22 135 6"/>
        <path d="M0 15 C35 7 64 26 88 14 S112 6 138 19"/>
        <path d="M0 14 C48 22 58 4 87 15 S113 16 138 9"/>
      </svg>}
      {instruction.trim() && <button type="submit" aria-label={state.count ? t.update : t.annotate} className="send" disabled={state.busy}><ArrowUp size={15} strokeWidth={2.4}/></button>}
      {hasSession && <div className="mark-actions">
        <button type="button" aria-label={t.undo} title={t.undo} disabled={!state.canUndo}
          onClick={() => { api.action('undo'); input.current?.focus() }}><Undo2 size={15}/></button>
        <button type="button" aria-label={t.redo} title={t.redo} disabled={!state.canRedo}
          onClick={() => { api.action('redo'); input.current?.focus() }}><Redo2 size={15}/></button>
        <button type="button" className="clear" aria-label={t.clearAll} title={t.clearAll + ' ' + state.clearShortcut}
          onClick={() => api.action('clear')}><Eraser size={15}/></button>
      </div>}
    </div>
    <button type="button" className="prompt-close" aria-label={closeLabel} title={closeLabel + ' (Esc)'}
      onClick={() => api.action('hide')}><CircleX size={20} strokeWidth={2.2}/></button>
    {state.message && <div className="warning error" role="alert">{state.message}
      {state.permission && <button type="button" className="link" onClick={() => api.action('permission')}>{t.systemSettings}</button>}
    </div>}
  </form>
}

function Toolbar({ state }: { state: PanelState }) {
  const t = messages[state.config.language]
  return <div className="card toolbar drag">
    <GripVertical size={15} className="grip"/>
    {state.busy ? <>{spinner}<span>{state.count ? t.updating : t.analyzing}</span>
      <button className="end" onClick={() => api.action('cancel')}><X size={15}/>{t.cancel}</button></> :
      <>{logo}<span>{state.count === 1 ? t.oneMark : t.manyMarks.replace('{count}', String(state.count))}</span>
      <button aria-label={t.editMarks} className="icon end" title={t.editMarks} onClick={() => api.action('prompt')}><PenLine size={16}/></button>
      <button className="clear" title={t.clearAll + ' ' + state.clearShortcut} onClick={() => api.action('clear')}><Eraser size={16}/>{t.clear}</button></>}
  </div>
}

function Panel() {
  const [state, setState] = useState<PanelState>()
  const [instruction, setText] = useState('')
  const revision = useRef(0)
  useEffect(() => api.onState(next => {
    if (next.revision !== revision.current) setText('')
    revision.current = next.revision
    document.documentElement.lang = next.config.language
    document.title = messages[next.config.language].appName
    setState(next)
  }), [])
  if (!state) return null
  return <main className={state.view === 'prompt' ? 'compact' : undefined}
    style={{ '--overhang': promptOverhang + 'px' } as CSSProperties}>
    {state.view === 'settings' ? <Settings state={state}/> :
      state.view === 'prompt' ? <Prompt state={state} instruction={instruction} setText={setText}/> : <Toolbar state={state}/>}
  </main>
}

createRoot(document.getElementById('root')!).render(location.hash === '#overlay' ? <Layer/> : <Panel/>)
