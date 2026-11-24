import { Check, CircleAlert, Folder, Grid2X2, LogIn, LogOut, MessageSquare, Monitor, Moon, Sun, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorText } from './api';
import { Chat } from './Chat';
import { Dialog } from './Dialog';
import { Brand, ProjectList } from './ProjectList';
import { Workspace } from './Workspace';
import type { WorkspaceTab } from './Workspace';
import type { FailedTurn, Project, ProjectSummary, Session } from './types';

type Theme = 'dark' | 'light' | 'system';
type MobilePane = 'projects' | 'workspace' | 'chat';
type Route = { project?: string; revision?: string };

const themes = [
  { id: 'dark', name: 'Тёмная', icon: Moon },
  { id: 'light', name: 'Светлая', icon: Sun },
  { id: 'system', name: 'Системная', icon: Monitor },
] as const;

function initialTheme(): Theme {
  try {
    const value = localStorage.getItem('pero-theme');
    if (value === 'light' || value === 'system') return value;
  } catch { /* Storage may be unavailable in private windows. */ }
  return 'dark';
}

function readRoute(): Route {
  const params = new URLSearchParams(window.location.search);
  return { project: params.get('project') ?? undefined, revision: params.get('revision') ?? undefined };
}

function dateOrder(left: ProjectSummary, right: ProjectSummary) {
  return right.updatedAt.localeCompare(left.updatedAt);
}

function AccountControls({ authenticated, accountBusy, theme, onTheme, onSignIn, onSignOut }: {
  authenticated: boolean;
  accountBusy: boolean;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const scope = useRef<HTMLDivElement>(null);
  const Icon = themes.find(mode => mode.id === theme)?.icon ?? Moon;
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!scope.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape); };
  }, [open]);
  return <div className="header-actions">
      <div className="theme-control" ref={scope}>
        <button className="icon-button theme-button" type="button" title="Тема оформления" aria-label="Тема оформления" aria-expanded={open} onClick={() => setOpen(!open)}><Icon size={18} /></button>
        {open && <div className="theme-popover" aria-label="Тема оформления">{themes.map(({ id, name, icon: ModeIcon }) => <button type="button" key={id} aria-pressed={id === theme} onClick={() => { onTheme(id); setOpen(false); }}><ModeIcon size={16} />{name}{id === theme && <Check size={15} />}</button>)}</div>}
      </div>
      {authenticated ? <button className="button secondary account-button" type="button" disabled={accountBusy} onClick={onSignOut}><LogOut size={16} /><span>Выйти</span></button> :
        <button className="button secondary account-button" type="button" disabled={accountBusy} onClick={onSignIn}><LogIn size={16} /><span>Войти</span></button>}
  </div>;
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const [session, setSession] = useState<Session>();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<Project>();
  const [route, setRoute] = useState<Route>(readRoute);
  const routeRef = useRef(route);
  const current = useRef<Project | undefined>(undefined);
  const workPoll = useRef<{ projectId: string; turnId?: string; refresh: () => void } | undefined>(undefined);
  const [tab, setTab] = useState<WorkspaceTab>('model');
  const [mobilePane, setMobilePane] = useState<MobilePane>('workspace');
  const [starting, setStarting] = useState(true);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingProject, setLoadingProject] = useState<string>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<'sign-in' | 'new-project'>();
  const [formValue, setFormValue] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const sessionVersion = useRef(0);
  const accountBusy = starting || switchingAccount;
  const dark = theme === 'dark' || theme === 'system' && systemDark;
  const active = project?.id === route.project ? project : undefined;
  const revision = active?.revisions.find(item => item.id === route.revision) ??
    active?.revisions.find(item => item.id === active.activeRevisionId) ?? active?.revisions[0];
  const readOnly = !session?.authenticated || !!session.demoSession;
  const teamLogin = !starting && session?.authenticated === false && !session.demoAvailable;
  const formKind = teamLogin ? 'sign-in' : dialog;

  const navigate = useCallback((next: Route, replace = false) => {
    const location = new URL(window.location.href);
    if (next.project) location.searchParams.set('project', next.project);
    else location.searchParams.delete('project');
    if (next.revision) location.searchParams.set('revision', next.revision);
    else location.searchParams.delete('revision');
    window.history[replace ? 'replaceState' : 'pushState'](null, '', location);
    routeRef.current = next;
    setRoute(next);
  }, []);

  const storeProject = useCallback((next: Project) => {
    setProjects(previous => [...previous.filter(item => item.id !== next.id), {
      id: next.id, name: next.name, updatedAt: next.updatedAt, demo: next.demo,
    }].sort(dateOrder));
    if (routeRef.current.project !== next.id) return;
    const previous = current.current;
    if (previous?.id === next.id) {
      const revisions = new Map(previous.revisions.map(item => [item.id, item]));
      next = { ...next, revisions: next.revisions.map(item => revisions.get(item.id) ?? item) };
    }
    current.current = next;
    setProject(next);
  }, []);

  const failRead = useCallback((failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) {
      sessionVersion.current++;
      setSession(previous => ({ authenticated: false, demoAvailable: !!previous?.demoAvailable }));
      current.current = undefined;
      setProject(undefined);
      setProjects([]);
    }
    setError(errorText(failure));
  }, []);

  const refreshCompletedTurn = useCallback((projectId: string, turnId: string) => {
    const poll = workPoll.current;
    if (routeRef.current.project === projectId && poll?.projectId === projectId && poll.turnId === turnId) poll.refresh();
  }, []);

  useEffect(() => {
    function pop() {
      const next = readRoute();
      routeRef.current = next;
      setRoute(next);
    }
    const preference = matchMedia('(prefers-color-scheme: dark)');
    const change = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    window.addEventListener('popstate', pop);
    preference.addEventListener('change', change);
    return () => { window.removeEventListener('popstate', pop); preference.removeEventListener('change', change); };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#14181c' : '#eff2f4');
    try { localStorage.setItem('pero-theme', theme); } catch { /* Theme still applies to this tab. */ }
  }, [theme, dark]);

  useEffect(() => {
    if (!starting) return;
    const abort = new AbortController();
    async function initialize() {
      try {
        const found = await api.session(abort.signal);
        if (!found.authenticated && found.demoAvailable) {
          const demo = await api.demo();
          if (abort.signal.aborted) return;
          navigate({ project: demo.project.id }, true);
          storeProject(demo.project);
          setSession({ authenticated: true, demoAvailable: true, demoSession: true });
        } else {
          setSession(found);
        }
      } catch (failure) {
        if (!abort.signal.aborted) setError(errorText(failure));
      } finally {
        if (!abort.signal.aborted) setStarting(false);
      }
    }
    void initialize();
    return () => abort.abort();
  }, [starting, navigate, storeProject]);

  useEffect(() => {
    if (!session?.authenticated) { setLoadingList(false); return; }
    const abort = new AbortController();
    setLoadingList(true);
    api.list(abort.signal).then(({ projects: list }) => {
      if (abort.signal.aborted) return;
      const ordered = list.sort(dateOrder);
      setProjects(ordered);
      if (!routeRef.current.project || !ordered.some(item => item.id === routeRef.current.project)) {
        navigate({ project: ordered[0]?.id }, true);
      }
    }).catch(failure => { if (!abort.signal.aborted) failRead(failure); })
      .finally(() => { if (!abort.signal.aborted) setLoadingList(false); });
    return () => abort.abort();
  }, [session, navigate, reload, failRead]);

  useEffect(() => {
    if (!route.project || !session?.authenticated || current.current?.id === route.project) return;
    const abort = new AbortController();
    setLoadingProject(route.project);
    api.project(route.project, abort.signal).then(({ project: found }) => {
      if (!abort.signal.aborted) storeProject(found);
    }).catch(failure => { if (!abort.signal.aborted) failRead(failure); })
      .finally(() => { if (!abort.signal.aborted) setLoadingProject(undefined); });
    return () => abort.abort();
  }, [route.project, session, reload, storeProject, failRead]);

  useEffect(() => {
    const id = active?.id;
    if (!id || active.status !== 'pending') return;
    const turnId = active.activeTurnId;
    const abort = new AbortController();
    let timer: number;
    let hadFailure = false;
    let inFlight = false;
    let refreshRequested = false;
    async function poll() {
      if (!id || abort.signal.aborted || routeRef.current.project !== id) return;
      inFlight = true;
      try {
        const { project: found } = await api.project(id, abort.signal);
        if (abort.signal.aborted) return;
        storeProject(found);
        if (hadFailure) setError('');
        if (found.status === 'pending') timer = window.setTimeout(poll, refreshRequested ? 0 : 1250);
      } catch (failure) {
        if (abort.signal.aborted) return;
        failRead(failure);
        hadFailure = true;
        if (!(failure instanceof ApiError && failure.status === 401)) timer = window.setTimeout(poll, 2500);
      } finally {
        inFlight = false;
        refreshRequested = false;
      }
    }
    const refresh = () => {
      if (inFlight) refreshRequested = true;
      else { window.clearTimeout(timer); void poll(); }
    };
    workPoll.current = { projectId: id, turnId, refresh };
    timer = window.setTimeout(poll, 950);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      if (workPoll.current?.refresh === refresh) workPoll.current = undefined;
    };
  }, [active?.id, active?.status, active?.activeTurnId, storeProject, failRead]);

  function openDialog(next: 'sign-in' | 'new-project') {
    if (accountBusy) return;
    setFormValue('');
    setFormError('');
    setDialog(next);
  }

  function openProject(id: string) {
    setError('');
    if (id !== route.project) {
      navigate({ project: id });
      setTab('model');
    }
    setMobilePane('workspace');
  }

  async function submitForm() {
    if (!formKind || !formValue.trim() || formBusy) return;
    setFormBusy(true);
    setFormError('');
    try {
      if (formKind === 'sign-in') {
        const login = await api.signIn(formValue.trim());
        sessionVersion.current++;
        current.current = undefined;
        setProjects([]);
        setProject(undefined);
        if (!teamLogin || !route.project) navigate({}, true);
        setSession(login);
        setError('');
      } else {
        const created = await api.create(formValue.trim());
        navigate({ project: created.project.id });
        storeProject(created.project);
        setTab('model');
        setMobilePane('chat');
      }
      setDialog(undefined);
      setFormValue('');
    } catch (failure) {
      setFormError(errorText(failure));
    } finally {
      setFormBusy(false);
    }
  }

  async function showDemo() {
    if (accountBusy) return;
    setSwitchingAccount(true);
    setError('');
    try {
      const { project: demo } = await api.demo();
      if (!session?.authenticated) setSession({ authenticated: true, demoAvailable: true, demoSession: true });
      openProject(demo.id);
      storeProject(demo);
    } catch (failure) {
      failRead(failure);
    } finally {
      setSwitchingAccount(false);
    }
  }

  async function signOut() {
    if (accountBusy) return;
    setSwitchingAccount(true);
    try {
      const next = await api.signOut();
      sessionVersion.current++;
      setSession(next);
      current.current = undefined;
      setProjects([]);
      setProject(undefined);
      setError('');
      navigate({}, true);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSwitchingAccount(false);
    }
  }

  async function send(text: string, files: File[], key: string, modelId?: string) {
    if (!active || (revision && revision.id !== active.activeRevisionId)) return;
    const version = sessionVersion.current;
    const { project: updated } = await api.send(active.id, text, files, key, modelId);
    if (version !== sessionVersion.current) return;
    if (routeRef.current.project === active.id && routeRef.current.revision) navigate({ project: active.id }, true);
    storeProject(updated);
  }

  async function changeMaterial(from: string, to: string, key: string) {
    if (!active || !revision) return;
    const version = sessionVersion.current;
    const { project: updated } = await api.changeMaterial(active.id, revision.id, from, to, key);
    if (version !== sessionVersion.current) return;
    if (routeRef.current.project === active.id && routeRef.current.revision) navigate({ project: active.id }, true);
    storeProject(updated);
  }

  async function retry(turn: FailedTurn) {
    if (!active || (revision && revision.id !== active.activeRevisionId)) return;
    const version = sessionVersion.current;
    const { project: updated } = await api.retryTurn(active.id, turn);
    if (version !== sessionVersion.current) return;
    if (routeRef.current.project === active.id && routeRef.current.revision) navigate({ project: active.id }, true);
    storeProject(updated);
  }

  const selectedRevision = (id: string) => navigate({ project: route.project, revision: id === active?.activeRevisionId ? undefined : id });
  const mobileNav = [{ id: 'projects', name: 'Проекты', icon: Folder }, { id: 'workspace', name: 'Модель', icon: Grid2X2 }, { id: 'chat', name: 'Чат', icon: MessageSquare }] as const;
  const account = <AccountControls authenticated={!readOnly} accountBusy={accountBusy} theme={theme} onTheme={setTheme} onSignIn={() => openDialog('sign-in')} onSignOut={() => { void signOut(); }} />;

  const form = formKind && <form className="stack-form" onSubmit={event => { event.preventDefault(); void submitForm(); }}>
    <label>{formKind === 'sign-in' ? 'Код приглашения' : 'Название проекта'}
      <input autoFocus type={formKind === 'sign-in' ? 'password' : 'text'} placeholder={formKind === 'sign-in' ? 'Введите код' : 'Например, шкаф в прихожую'}
        autoComplete={formKind === 'sign-in' ? 'one-time-code' : 'off'} maxLength={formKind === 'sign-in' ? 256 : 120} required value={formValue}
        onChange={event => setFormValue(event.target.value)} disabled={formBusy} />
    </label>
    {formError && <p className="form-error" role="alert">{formError}</p>}
    <button className="button primary" type="submit" disabled={!formValue.trim() || formBusy}>{formBusy ? 'Подождите…' : formKind === 'sign-in' ? 'Войти' : 'Создать проект'}</button>
  </form>;

  if (starting && !session) return <main className="team-access" aria-busy="true"><Brand /></main>;
  if (teamLogin) return <main className="team-access">
    <section className="team-access-card" aria-label="Вход в PERO">
      <Brand /><h1>Вход для сотрудников</h1>{form}
    </section>
  </main>;

  return <div className="app-shell" data-mobile={mobilePane}>
    <header className="mobile-header"><Brand />{account}</header>
    <nav className="mobile-nav" aria-label="Панели проекта">{mobileNav.map(({ id, name, icon: Icon }) => <button type="button" key={id} aria-pressed={mobilePane === id} onClick={() => setMobilePane(id)}><Icon size={16} />{name}</button>)}</nav>
    {error && <div className="app-error" role="alert"><CircleAlert size={17} /><span>{error}</span>
      <button className="button small secondary" type="button" onClick={() => { setError(''); if (!session) setStarting(true); else setReload(value => value + 1); }}>Обновить</button>
      <button className="icon-button" type="button" aria-label="Закрыть уведомление" onClick={() => setError('')}><X size={16} /></button>
    </div>}
    <div className="app-content">
      <ProjectList projects={projects} loading={starting || loadingList} accountBusy={accountBusy} account={account} active={route.project} demoAvailable={!!session?.demoAvailable}
        onOpen={openProject} onCreate={() => openDialog(readOnly ? 'sign-in' : 'new-project')} onDemo={() => { void showDemo(); }} />
      <Workspace project={active} revision={revision} tab={tab} dark={dark} loading={starting || loadingList || !!(route.project && loadingProject === route.project && session?.authenticated)} readOnly={readOnly} onTab={setTab}
        onRevision={selectedRevision} onChangeMaterial={changeMaterial} />
      <Chat key={active?.id ?? 'empty'} project={active} revision={revision} readOnly={readOnly} accountBusy={accountBusy} onSignIn={() => openDialog('sign-in')}
        onSend={send} onRetry={retry} onWorkDone={refreshCompletedTurn} onSelectRevision={selectedRevision}
        onRevision={id => { selectedRevision(id); setTab('model'); setMobilePane('workspace'); }} />
    </div>
    {dialog && <Dialog title={dialog === 'sign-in' ? 'Вход в PERO' : 'Новый проект'} onClose={() => { if (!formBusy) setDialog(undefined); }}>
      {form}
    </Dialog>}
  </div>;
}
