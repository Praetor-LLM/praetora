import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './host-v1';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
