import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import './viewer-fullscreen.css';

type NativeViewer = { phase: 'requesting' | 'open' | 'closing' };
type ViewerSession = {
  model: Element;
  listeners: AbortController;
  native?: NativeViewer;
  restoreBackground: () => void;
  release: () => void;
};

const activeViewers = new WeakMap<Document, ViewerSession>();
const nativeViewers = new WeakMap<Document, NativeViewer>();

function pauseBackground(model: Element) {
  const changed = new Set<Element>();
  const branches = new Map<Node, Element>();
  function pause(sibling: Element, branch: Element) {
    if (sibling === branch || sibling.matches('[inert], [data-portal], [data-mantine-shared-portal-node], script, style, link')) return;
    sibling.setAttribute('inert', '');
    changed.add(sibling);
  }
  // При смене ширины боковая панель может смонтироваться заново, пока модель развёрнута.
  const observer = new MutationObserver(records => {
    for (const { target, addedNodes } of records) {
      const branch = branches.get(target);
      if (!branch) continue;
      for (const sibling of addedNodes) if (sibling instanceof Element) pause(sibling, branch);
    }
  });
  let branch = model;
  for (let parent = branch.parentElement; parent && branch !== model.ownerDocument.body; parent = branch.parentElement) {
    // В общем контейнере Mantine соседняя ветка может быть диалогом поверх просмотра.
    if (!parent.hasAttribute('data-mantine-shared-portal-node')) {
      branches.set(parent, branch);
      observer.observe(parent, { childList: true });
      for (const sibling of parent.children) pause(sibling, branch);
    }
    branch = parent;
  }
  return () => {
    observer.disconnect();
    for (const sibling of changed) sibling.removeAttribute('inert');
  };
}

function guardParentDialogEscape(model: Element, signal: AbortSignal) {
  if (!model.parentElement?.closest('[role="dialog"], [role="alertdialog"]')) return;
  const doc = model.ownerDocument;
  const attribute = 'data-mantine-stop-propagation';
  let protectedFocus: { element: Element; previous: string | null } | undefined;
  function restore() {
    if (!protectedFocus) return;
    const { element, previous } = protectedFocus;
    if (previous === null) element.removeAttribute(attribute);
    else element.setAttribute(attribute, previous);
    protectedFocus = undefined;
  }
  function protect(target: EventTarget | null) {
    if (target === protectedFocus?.element) return;
    restore();
    if (!(target instanceof Element) || !model.contains(target)) return;
    // Mantine проверяет сам элемент в фокусе до обработки Escape просмотром.
    protectedFocus = { element: target, previous: target.getAttribute(attribute) };
    target.setAttribute(attribute, 'true');
  }
  protect(doc.activeElement);
  doc.addEventListener('focusin', event => protect(event.target), { capture: true, signal });
  signal.addEventListener('abort', restore, { once: true });
}

async function exitNative(doc: Document, native: NativeViewer) {
  if (nativeViewers.get(doc) !== native || native.phase !== 'open') return;
  native.phase = 'closing';
  try {
    if (doc.fullscreenElement === doc.documentElement) await doc.exitFullscreen();
  } catch {
    // У браузера остаётся системный выход из полноэкранного режима.
  } finally {
    if (nativeViewers.get(doc) === native) nativeViewers.delete(doc);
  }
}

export function useViewerFullscreen() {
  const [active, setActive] = useState(false);
  const current = useRef<ViewerSession>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const close = useCallback((restoreFocus: boolean, updateView = true) => {
    const session = current.current;
    if (!session) return;
    current.current = null;
    const { model, listeners, native, restoreBackground } = session;
    const doc = model.ownerDocument;
    if (activeViewers.get(doc) === session) activeViewers.delete(doc);
    listeners.abort();
    restoreBackground();
    if (native) void exitNative(doc, native);
    if (updateView) setActive(false);
    if (restoreFocus) doc.defaultView?.requestAnimationFrame(() => {
      const dialog = doc.activeElement?.closest('[role="dialog"], [role="alertdialog"]');
      if (activeViewers.has(doc) || (dialog && dialog !== model.closest('[role="dialog"]'))) return;
      triggerRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const exit = useCallback(() => close(true), [close]);

  useLayoutEffect(() => () => close(false, false), [close]);
  useLayoutEffect(() => {
    if (current.current && !triggerRef.current?.isConnected) close(false);
  });

  const toggle = useCallback(() => {
    if (current.current) {
      exit();
      return;
    }
    const model = triggerRef.current?.closest('.model-body');
    if (!model) return;
    const doc = model.ownerDocument;
    const root = doc.documentElement;
    activeViewers.get(doc)?.release();
    const native: NativeViewer | undefined = doc.fullscreenEnabled && !doc.fullscreenElement &&
      typeof root.requestFullscreen === 'function' && typeof doc.exitFullscreen === 'function' && !nativeViewers.has(doc)
      ? { phase: 'requesting' } : undefined;
    const listeners = new AbortController();
    guardParentDialogEscape(model, listeners.signal);
    const session = { model, listeners, native, restoreBackground: pauseBackground(model), release: () => close(false) };
    current.current = session;
    activeViewers.set(doc, session);
    setActive(true);

    doc.defaultView?.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || doc.fullscreenElement) return;
      const modelDialog = model.closest('[role="dialog"]');
      if (event.composedPath().some(node => node instanceof Element && node !== modelDialog &&
          node.matches('input, textarea, select, [contenteditable], [role="dialog"], [role="alertdialog"], [role="menu"], .viewer-popover'))) return;
      event.preventDefault();
      exit();
    }, { signal: listeners.signal });

    if (native) {
      nativeViewers.set(doc, native);
      doc.addEventListener('fullscreenchange', () => {
        if (nativeViewers.get(doc) !== native) return;
        if (doc.fullscreenElement === root) {
          if (native.phase === 'requesting') native.phase = 'open';
        } else if (native.phase === 'open') {
          nativeViewers.delete(doc);
          exit();
        }
      }, { signal: listeners.signal });
      void (async () => {
        try {
          await root.requestFullscreen();
          if (nativeViewers.get(doc) !== native || native.phase !== 'requesting') return;
          if (doc.fullscreenElement !== root) {
            nativeViewers.delete(doc);
            if (current.current === session) exit();
            return;
          }
          native.phase = 'open';
          if (current.current !== session) await exitNative(doc, native);
        } catch {
          // При запрете браузера модель остаётся развёрнутой в текущем окне.
          if (nativeViewers.get(doc) === native && native.phase === 'requesting') nativeViewers.delete(doc);
        }
      })();
    }
  }, [close, exit]);

  return { active, toggle, exit, triggerRef };
}
