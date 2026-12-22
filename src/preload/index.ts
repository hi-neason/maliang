import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from '../shared'

function listen<T>(channel: string, fn: (value: T) => void) {
  const listener = (_event: Electron.IpcRendererEvent, value: T) => fn(value)
  ipcRenderer.on(channel, listener)
  ipcRenderer.send('ready', channel)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

const bridge: Bridge = {
  action: action => ipcRenderer.send('action', action),
  submit: instruction => ipcRenderer.send('submit', instruction),
  runTask: goal => ipcRenderer.send('run-task', goal),
  chooseTask: (token, answer) => ipcRenderer.send('choose-task', token, answer),
  approveTask: token => ipcRenderer.send('approve-task', token),
  configure: (mode, config, reuse) => ipcRenderer.invoke('configure', mode, config, reuse),
  onState: fn => listen('state', fn),
  onMarks: fn => listen('marks', fn)
}
contextBridge.exposeInMainWorld('maliang', bridge)
