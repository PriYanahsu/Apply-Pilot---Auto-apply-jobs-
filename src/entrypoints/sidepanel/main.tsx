/**
 * FILE: entrypoints/sidepanel/main.tsx
 * WHAT: Reads the selected job site, then mounts the React side panel.
 * CALLED BY: sidepanel/index.html
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { loadStartPlatform } from './usePlatform';
import './style.css';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Side panel: #root element missing in index.html');
// Know the selected site (and its colours) before the first paint, so nothing flashes and then switches.
loadStartPlatform().finally(() => {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
