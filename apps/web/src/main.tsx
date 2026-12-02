import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CadReview } from './CadReview';
import { PeroAppearanceProvider } from './appearance';
import '@mantine/core/styles.css';
import './styles.css';
import './mantine-shell.css';

function reviewToken() {
  const values = new URLSearchParams(window.location.hash.slice(1));
  return values.get('review') ?? undefined;
}

function Site() {
  const [token, setToken] = useState(reviewToken);
  useEffect(() => {
    const changed = () => setToken(reviewToken());
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  return token === undefined ? <App /> : <CadReview key={token} token={token} />;
}

createRoot(document.querySelector('#root')!).render(<PeroAppearanceProvider><Site /></PeroAppearanceProvider>);
