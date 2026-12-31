import { terminalApi } from './client'
import { TerminalController } from './controller'

// One for the app: the glasses and the phone page show the same state.
export const terminal = new TerminalController(terminalApi)
