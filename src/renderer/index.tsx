import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUp, Check, CircleX, Eraser, Eye, EyeOff, GripVertical, LoaderCircle,
  PenLine, ShieldCheck, Undo2, Redo2, Languages, X, Cable, MousePointerClick, Search, ArrowRight
} from 'lucide-react'
import { approvalModes, defaultAppearance, promptOverhang, type Appearance, type Bridge, type PanelState, type Drawing } from '../shared'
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
  const [tab, setTab] = useState<'appearance' | 'model' | 'permissions'>(config.configured ? 'appearance' : 'model')
  const [approvalMode, setApprovalMode] = useState(config.approvalMode)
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
      const msg = await api.configure(mode, { baseUrl, model, apiKey, ...appearance, language, approvalMode }, keep)
      if (msg) setTab('model')
      setError(msg)
      if (mode === 'test') setPassed(!msg)
    } catch { setTab('model'); setError(t.errors.operation) }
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
      <button type="button" disabled={!!work} aria-pressed={tab === 'appearance'} onClick={() => setTab('appearance')}>{t.appearance}</button>
      <button type="button" disabled={!!work} aria-pressed={tab === 'model'} onClick={() => setTab('model')}>{t.vision}</button>
      {state.computerAvailable && <button type="button" disabled={!!work} aria-pressed={tab === 'permissions'}
        onClick={() => setTab('permissions')}>{t.permissions.title}</button>}
    </div>
    <section hidden={tab !== 'appearance'}>
      <AppearanceSettings appearance={appearance} language={language} onChange={setAppearance} disabled={!!work}/>
    </section>
    <section hidden={tab !== 'model'}>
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
      {state.computerAvailable && <p className="task-hint"><MousePointerClick size={16}/>{t.computer.hint}</p>}
    </section>
    {state.computerAvailable && <section hidden={tab !== 'permissions'}>
      <fieldset className="approval-modes" disabled={!!work}>
        <legend>{t.permissions.heading}</legend>
        {approvalModes.map(mode => <label key={mode}>
          <input type="radio" name="approvalMode" value={mode} checked={approvalMode === mode}
            onChange={() => setApprovalMode(mode)}/>
          <span>{t.permissions[mode].label}<small>{t.permissions[mode].description}</small></span>
        </label>)}
      </fieldset>
      <p className="permission-note" role="status">
        {approvalMode === 'full' && <strong>{t.permissions.warning}</strong>}
        {t.permissions.limits}
      </p>
    </section>}
    <footer>
      {tab === 'model' && <button type="button" disabled={!!work} onClick={() => void run('test')}>{work === 'test' ? spinner : <Cable size={16}/>}{t.test}</button>}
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
  const canSubmit = !state.busy && !!instruction.trim()
  const sendLabel = state.computerAvailable ? t.computer.run : state.count ? t.update : t.annotate
  const settingsLabel = state.computerAvailable
    ? [t.settings, t.permissions.title, t.permissions[state.config.approvalMode].label].join(' · ')
    : t.modelStyle
  const placeholder = state.computerAvailable ? t.computer.prompt : state.count ? t.continuePrompt : t.prompt
  useEffect(() => {
    const focus = () => { input.current?.focus() }
    focus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [state.revision])
  return <form className="card prompt" onSubmit={e => {
    e.preventDefault()
    if (!canSubmit) return
    if (state.computerAvailable) api.runTask(instruction)
    else api.submit(instruction)
  }}>
    <div className="row">
      <span className="prompt-grip drag" role="img" aria-label={t.drag} title={t.drag}>
        <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
          <circle cx="2.5" cy="3" r="1.35"/><circle cx="7.5" cy="3" r="1.35"/>
          <circle cx="2.5" cy="8" r="1.35"/><circle cx="7.5" cy="8" r="1.35"/>
          <circle cx="2.5" cy="13" r="1.35"/><circle cx="7.5" cy="13" r="1.35"/>
        </svg>
      </span>
      <button type="button" className="prompt-settings" aria-label={settingsLabel} title={settingsLabel} onClick={() => api.action('settings')}>
        {logo}
      </button>
      <input aria-label={state.computerAvailable ? t.computer.prompt : t.instruction} ref={input} value={instruction} maxLength={1200} onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if (!state.computerAvailable || e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          e.preventDefault()
          if (!canSubmit || e.repeat) return
          if (e.shiftKey) api.submit(instruction)
          else e.currentTarget.form?.requestSubmit()
        }}
        placeholder={placeholder} autoComplete="off"/>
      {!instruction && <svg className="current" aria-hidden="true" viewBox="0 0 120 28" fill="none">
        <path d="M0 16 C44 17 46 -2 79 13 S111 22 135 6"/>
        <path d="M0 15 C35 7 64 26 88 14 S112 6 138 19"/>
        <path d="M0 14 C48 22 58 4 87 15 S113 16 138 9"/>
      </svg>}
      {state.computerAvailable && <button type="button" className="annotate" aria-label={t.computer.annotate} title={t.computer.annotate}
        disabled={!canSubmit} onClick={() => api.submit(instruction)}><PenLine size={15}/></button>}
      {instruction.trim() && <button type="submit" aria-label={sendLabel} title={sendLabel} className="send" disabled={state.busy}><ArrowUp size={15} strokeWidth={2.4}/></button>}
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
    {state.message && <div className={state.completed ? 'warning completed' : 'warning error'} role={state.completed ? 'status' : 'alert'}><span>{state.message}</span>
      {state.permission && <button type="button" className="link" onClick={() => api.action('permission')}>{t.systemSettings}</button>}
      {state.accessibility && <button type="button" className="link" onClick={() => api.action('accessibility')}>{t.systemSettings}</button>}
    </div>}
  </form>
}

type TaskProps = { task: NonNullable<PanelState['task']>; language: Language }

function Choices({ task, language }: TaskProps) {
  const t = messages[language].computer
  const [answer, setAnswer] = useState('')
  const choices = task.choices ?? []
  const question = task.purpose || (choices.length === 2 ? t.chooseTwo : t.chooseMany)
  function choose(value: string) {
    if (!task.token || !value.trim()) return
    api.chooseTask(task.token, value.trim())
    setAnswer('')
  }
  return <div className="choices">
    <div className="choice-question" id="choice-question"><bdi>{question}</bdi></div>
    <div className="choice-options">
      {choices.map((label, i) => <button key={i} type="button" title={label} onClick={() => choose(String(i + 1))}>
        <strong>{i + 1}</strong><bdi>{label}</bdi>
      </button>)}
    </div>
    <div className="choice-answer">
      <input autoFocus autoComplete="off" aria-labelledby="choice-question" maxLength={120}
        readOnly={task.readingChoice} aria-invalid={!!task.invalidChoice}
        placeholder={task.readingChoice ? t.readingChoice : task.invalidChoice ? t.invalidChoice : t.answer}
        value={answer} onChange={e => setAnswer(e.target.value)} onKeyDown={e => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.repeat) return
          e.preventDefault()
          choose(answer)
        }}/>
      <button type="button" disabled={!answer.trim()} aria-label={t.choose} title={t.choose} onClick={() => choose(answer)}><ArrowUp size={15}/></button>
    </div>
  </div>
}

function AppSearch({ task }: Pick<TaskProps, 'task'>) {
  return <div className="app-search" aria-live="polite">
    <Search size={17} aria-hidden="true"/>
    <bdi title={task.app}>{task.app}</bdi>
    {task.target && <div key={task.target} className="app-match">
      <ArrowRight size={16} aria-hidden="true"/>
      {task.appIcon && <img width="32" height="32" src={task.appIcon} alt="" draggable={false}/>}
      <bdi title={task.target}>{task.target}</bdi>
    </div>}
  </div>
}

function Task({ task, language }: TaskProps) {
  const t = messages[language].computer
  const [approved, setApproved] = useState<string>()
  const token = task.phase === 'confirm' ? task.token : undefined
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!token) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [token])
  const remaining = Math.min(45, Math.max(0, Math.ceil(((task.expiresAt ?? 0) - now) / 1000)))
  const value = task.kind === 'scroll' && task.value
    ? `${Number(task.value) > 0 ? t.scrollUp : t.scrollDown} ${Math.abs(Number(task.value))} px`
    : task.value
  return <section className="card task">
    <header className="drag">
      {token ? <ShieldCheck size={17}/> : task.phase === 'choosing' ? <MousePointerClick size={17}/> : spinner}
      <strong role="status">{t.phases[task.phase]}</strong>
      <span>{t.step} {task.step} / {task.limit}</span>
      {task.iconReview && <span className="ai-match">{t[task.iconReview]}</span>}
      <button type="button" className="end" onClick={() => api.action('cancel')}><X size={14}/>{t.stop} · Esc</button>
    </header>
    {task.phase === 'choosing' ? <Choices key={task.token} task={task} language={language}/>
      : task.phase === 'searchApps' || task.phase === 'opening' ? <AppSearch task={task}/>
      : <div key={task.step} className="task-detail">
        {task.app && <bdi>{task.app}</bdi>} {task.kind && <strong>{t.actions[task.kind]}</strong>} <bdi>{task.target}</bdi>
        {task.iconName && task.iconName !== task.target && <div className="ai-match">{t.secondLook} <bdi>{task.iconName}</bdi></div>}
        {value && <div className="task-value"><bdi>{value}</bdi></div>}
        {task.purpose && <p><bdi>{task.purpose}</bdi></p>}
      </div>}
    {token && <footer>
      <span>{t.review}</span>
      <button type="button" key={token} disabled={approved === token || !remaining} onClick={() => {
        setApproved(token)
        api.approveTask(token)
      }}>{t.approve} · {remaining}s</button>
    </footer>}
  </section>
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
  if (state.view === 'task' && state.task) return <main className="task-view">
    <Task task={state.task} language={state.config.language}/>
  </main>
  return <main className={state.view === 'prompt' ? 'compact' : undefined}
    style={{ '--overhang': promptOverhang + 'px' } as CSSProperties}>
    {state.view === 'settings' ? <Settings state={state}/> :
      state.view === 'prompt' ? <Prompt state={state} instruction={instruction} setText={setText}/> : <Toolbar state={state}/>}
  </main>
}

createRoot(document.getElementById('root')!).render(location.hash === '#overlay' ? <Layer/> : <Panel/>)
