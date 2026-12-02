import { useEffect, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CadReview } from './CadReview';
import { PeroAppearanceProvider } from './appearance';
import '@mantine/core/styles.css';
import './styles.css';
import './mantine-shell.css';

function readFragment(): { confirmationToken?: string; reviewToken?: string } {
  const values = new URLSearchParams(window.location.hash.slice(1));
  const confirmationToken = values.get('confirm-email') ?? undefined;
  return confirmationToken !== undefined ? { confirmationToken } : { reviewToken: values.get('review') ?? undefined };
}

function Site() {
  const [fragment, setFragment] = useState(readFragment);
  useLayoutEffect(() => {
    if (fragment.confirmationToken === undefined || readFragment().confirmationToken !== fragment.confirmationToken) return;
    const address = new URL(window.location.href);
    address.hash = '';
    window.history.replaceState(window.history.state, '', address);
  }, [fragment]);
  useEffect(() => {
    const changed = () => setFragment(readFragment());
    const returned = () => { if (!window.location.hash) setFragment({}); };
    window.addEventListener('hashchange', changed);
    window.addEventListener('popstate', returned);
    return () => {
      window.removeEventListener('hashchange', changed);
      window.removeEventListener('popstate', returned);
    };
  }, []);
  return fragment.reviewToken === undefined
    ? <App confirmationToken={fragment.confirmationToken} onCloseConfirmation={() => setFragment({})} />
    : <CadReview key={fragment.reviewToken} token={fragment.reviewToken} />;
}

createRoot(document.querySelector('#root')!).render(<PeroAppearanceProvider><Site /></PeroAppearanceProvider>);
