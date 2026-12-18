import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/index.css'
import { startUpdateWatcher } from './lib/updateWatcher'
import { startDimDecimals } from './lib/dimDecimals'

document.addEventListener('wheel', () => {
  if (document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'number') {
    document.activeElement.blur()
  }
}, { passive: true })

startUpdateWatcher()
startDimDecimals()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
