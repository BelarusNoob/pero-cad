import { Check, CircleAlert, Folder, Grid2X2, Home, LogIn, LogOut, MessageSquare, Monitor, Moon, Sun, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorText, unconfirmedResponse } from './api';
import { CadHome } from './CadHome';
import { CadImport } from './CadImport';
import { CadPlanner } from './CadPlanner';
import { Chat } from './Chat';
import { clearTabChatDrafts, loadChatDraft, removeChatDraft, saveChatDraft } from './chat-draft';
import { Dialog } from './Dialog';
import { Brand, ProjectList } from './ProjectList';
import { Workspace, loadModelView } from './Workspace';
import type { WorkspaceTab } from './Workspace';
import type { ChatSubmission, FailedTurn, Project, ProjectSummary, Session, UnconfirmedSend } from './types';

type Theme = 'dark' | 'light' | 'system';
type MobilePane = 'projects' | 'workspace' | 'chat';
type Route = { archive?: boolean; project?: string; cad?: string; planner?: string; revision?: string };
type Recovery = { send?: UnconfirmedSend; retry?: FailedTurn };

function matchesSubmission(project: Project, key: string) {
  return project.messages.some(message => message.role === 'user' && message.requestKey === key);
}

function stillFailed(project: Project, retry: FailedTurn) {
  if (project.activeTurnId === retry.turnId) return false;
  const message = project.messages.find(message => message.role === 'user' && message.id === retry.turnId);
  const failed = message?.retry ?? (project.retry?.turnId === retry.turnId ? project.retry : undefined);
  return failed?.generation === retry.generation;
}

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
  const planner = params.get('planner');
  if (planner) return { planner };
  const cad = params.get('cad') || undefined;
  const revision = params.get('revision') ?? undefined;
  if (cad) return { cad, revision };
  const archive = params.get('archive') === '1' ? true : undefined;
  const project = params.get('project') || undefined;
  return { archive, project, revision: project ? revision : undefined };
}

function archiveRoute(route: Route) { return !!(route.archive || route.project) && !route.cad && !route.planner; }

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
      {authenticated ? <button className="button secondary account-button" type="button" aria-label="Выйти" disabled={accountBusy} onClick={onSignOut}><LogOut size={16} /><span>Выйти</span></button> :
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
  const selectionVersion = useRef(0);
  const current = useRef<Project | undefined>(undefined);
  const recovery = useRef(new Map<string, Recovery>());
  const [recoveries, setRecoveries] = useState(() => new Map<string, Recovery>());
  const [restoredProject, setRestoredProject] = useState<string>();
  const mutations = useRef(new Set<string>());
  const summaryUpdates = useRef(new Map<string, number>());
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
  const submittingForm = useRef(false);
  const [formError, setFormError] = useState('');
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const sessionVersion = useRef(0);
  const accountBusy = starting || switchingAccount;
  const dark = theme === 'dark' || theme === 'system' && systemDark;
  const active = project?.id === route.project ? project : undefined;
  const revision = active?.revisions.find(item => item.id === route.revision) ??
    active?.revisions.find(item => item.id === active.activeRevisionId) ?? active?.revisions[0];
  const readOnly = !session?.authenticated || !!session.demoSession;
  const activeRecovery = active ? recoveries.get(active.id) : undefined;
  const cadOpen = route.cad !== undefined || route.planner !== undefined;
  const archiveOpen = archiveRoute(route);
  const homeOpen = !cadOpen && !archiveOpen;
  const teamLogin = !starting && (cadOpen ? readOnly :
    archiveOpen && !session?.authenticated && (!session?.demoAvailable || !!route.project));
  const formKind = teamLogin ? 'sign-in' : dialog;

  const selectRoute = useCallback((next: Route) => {
    if (routeRef.current.project !== next.project || archiveRoute(routeRef.current) !== archiveRoute(next)) {
      selectionVersion.current++;
    }
    routeRef.current = next;
    setRoute(next);
  }, []);

  const navigate = useCallback((next: Route, replace = false) => {
    const location = new URL(window.location.href);
    const archive = next.archive ?? (next.project ? routeRef.current.archive : undefined);
    if (archive) location.searchParams.set('archive', '1');
    else location.searchParams.delete('archive');
    if (next.project) location.searchParams.set('project', next.project);
    else location.searchParams.delete('project');
    if (next.cad) location.searchParams.set('cad', next.cad);
    else location.searchParams.delete('cad');
    if (next.planner) location.searchParams.set('planner', next.planner);
    else location.searchParams.delete('planner');
    if (next.revision) location.searchParams.set('revision', next.revision);
    else location.searchParams.delete('revision');
    window.history[replace ? 'replaceState' : 'pushState'](null, '', location);
    selectRoute({ ...next, archive });
  }, [selectRoute]);

  const updateRecovery = useCallback((id: string, patch: Recovery) => {
    const next = { ...recovery.current.get(id), ...patch };
    if (next.send || next.retry) recovery.current.set(id, next);
    else recovery.current.delete(id);
    setRecoveries(new Map(recovery.current));
  }, []);

  const resetRecovery = useCallback(() => {
    recovery.current.clear();
    summaryUpdates.current.clear();
    setRecoveries(new Map());
    setRestoredProject(undefined);
    void clearTabChatDrafts();
  }, []);

  const storeProject = useCallback((next: Project) => {
    const previous = current.current;
    if (previous?.id === next.id && previous.updatedAt > next.updatedAt) return;
    const saved = recovery.current.get(next.id);
    if (saved?.send && matchesSubmission(next, saved.send.submission.key)) {
      updateRecovery(next.id, { send: undefined });
      void removeChatDraft(next.id, saved.send.submission.key);
    }
    if (saved?.retry && !stillFailed(next, saved.retry)) updateRecovery(next.id, { retry: undefined });
    summaryUpdates.current.set(next.id, performance.now());
    setProjects(previous => [...previous.filter(item => item.id !== next.id), {
      id: next.id, name: next.name, updatedAt: next.updatedAt, demo: next.demo, pending: next.pending ?? next.status === 'pending',
    }].sort(dateOrder));
    if (routeRef.current.project !== next.id) return;
    if (previous?.id === next.id) {
      const revisions = new Map(previous.revisions.map(item => [item.id, item]));
      next = { ...next, revisions: next.revisions.map(item => revisions.get(item.id) ?? item) };
    }
    current.current = next;
    setProject(next);
  }, [updateRecovery]);

  const failRead = useCallback((failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) {
      sessionVersion.current++;
      setSession(previous => ({ authenticated: false, demoAvailable: !!previous?.demoAvailable }));
      current.current = undefined;
      setProject(undefined);
      setProjects([]);
      resetRecovery();
    }
    setError(errorText(failure));
  }, [resetRecovery]);

  const refreshCompletedTurn = useCallback((projectId: string, turnId: string) => {
    const poll = workPoll.current;
    if (routeRef.current.project === projectId && poll?.projectId === projectId && poll.turnId === turnId) poll.refresh();
  }, []);

  const projectRead = useCallback((id: string, signal: AbortSignal) => {
    const selection = selectionVersion.current;
    const account = sessionVersion.current;
    return () => !signal.aborted && account === sessionVersion.current &&
      selection === selectionVersion.current && routeRef.current.project === id;
  }, []);

  useEffect(() => {
    const pop = () => {
      setDialog(undefined);
      setFormValue('');
      setFormError('');
      selectRoute(readRoute());
    };
    const preference = matchMedia('(prefers-color-scheme: dark)');
    const change = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    window.addEventListener('popstate', pop);
    preference.addEventListener('change', change);
    return () => { window.removeEventListener('popstate', pop); preference.removeEventListener('change', change); };
  }, [selectRoute]);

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
        if (!abort.signal.aborted) setSession(found);
      } catch (failure) {
        if (!abort.signal.aborted) setError(errorText(failure));
      } finally {
        if (!abort.signal.aborted) setStarting(false);
      }
    }
    void initialize();
    return () => abort.abort();
  }, [starting]);

  useEffect(() => {
    if (!session?.authenticated || !archiveOpen) { setLoadingList(false); return; }
    const abort = new AbortController();
    let timer: number;
    let inFlight = false;
    let bootstrap = routeRef.current.project ? undefined : selectionVersion.current;
    let pendingRead: { selection: number } | undefined;
    const account = sessionVersion.current;
    const validAccount = () => !abort.signal.aborted && account === sessionVersion.current && archiveRoute(routeRef.current);
    setLoadingList(true);

    async function pollList(initial = false) {
      if (inFlight || !validAccount()) return;
      inFlight = true;
      const requested = performance.now();
      let delay = 5000;
      try {
        const { projects: list } = await api.list(abort.signal);
        if (!validAccount()) return;
        const ordered = list.sort(dateOrder);
        const remoteIds = new Set(ordered.map(item => item.id));
        const selectedId = routeRef.current.project;
        const activeSummary = ordered.find(item => item.id === selectedId);
        setProjects(previous => {
          const summaries = new Map(previous.map(item => [item.id, item]));
          const fresher = (id: string) => (summaryUpdates.current.get(id) ?? 0) > requested;
          return [...ordered.map(item => fresher(item.id) ? summaries.get(item.id) ?? item : item),
            ...previous.filter(item => (fresher(item.id) || item.id === routeRef.current.project) && !remoteIds.has(item.id))].sort(dateOrder);
        });
        // Выбираем проект по умолчанию только при входе в архив без точной ссылки.
        if (bootstrap !== undefined && bootstrap === selectionVersion.current && !selectedId && ordered[0]) {
          navigate({ archive: true, project: ordered[0].id }, true);
        }
        bootstrap = undefined;
        if (!session?.demoSession && activeSummary?.pending && current.current?.id === activeSummary.id &&
          current.current.status !== 'pending' && !mutations.current.has(activeSummary.id) &&
          pendingRead?.selection !== selectionVersion.current) {
          const read = { selection: selectionVersion.current };
          pendingRead = read;
          const stillSelected = projectRead(activeSummary.id, abort.signal);
          void api.project(activeSummary.id, abort.signal).then(({ project: found }) => {
            if (stillSelected()) storeProject(found);
          }).catch(failure => {
            if (stillSelected() && failure instanceof ApiError && failure.status === 401) failRead(failure);
          }).finally(() => { if (pendingRead === read) pendingRead = undefined; });
        }
        if (ordered.some(item => item.pending)) delay = 1800;
      } catch (failure) {
        if (validAccount() && (initial || failure instanceof ApiError && failure.status === 401)) failRead(failure);
      } finally {
        inFlight = false;
        if (validAccount()) {
          if (initial) setLoadingList(false);
          if (!session?.demoSession) timer = window.setTimeout(pollList, delay);
        }
      }
    }

    const connected = () => { if (!inFlight) { window.clearTimeout(timer); void pollList(); } };
    window.addEventListener('online', connected);
    void pollList(true);
    return () => { abort.abort(); window.clearTimeout(timer); window.removeEventListener('online', connected); };
  }, [session, archiveOpen, navigate, reload, failRead, storeProject, projectRead]);

  // Fetch the viewer code alongside the project data on a cold entry into 3D.
  useEffect(() => {
    if (route.project && session?.authenticated && tab === 'model') void loadModelView().catch(() => {});
  }, [route.project, session?.authenticated, tab]);

  useEffect(() => {
    if (!route.project || !session?.authenticated || current.current?.id === route.project) return;
    const id = route.project;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    setLoadingProject(id);
    api.project(id, abort.signal).then(({ project: found }) => {
      if (stillSelected()) storeProject(found);
    }).catch(failure => { if (stillSelected()) failRead(failure); })
      .finally(() => { if (stillSelected()) setLoadingProject(undefined); });
    return () => abort.abort();
  }, [route.project, session, reload, storeProject, failRead, projectRead]);

  useEffect(() => {
    const id = active?.id;
    if (!id || active.status !== 'pending') return;
    const turnId = active.activeTurnId;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    let timer: number;
    let hadFailure = false;
    let inFlight = false;
    let refreshRequested = false;
    async function poll() {
      if (!id || !stillSelected()) return;
      inFlight = true;
      try {
        const { project: found } = await api.project(id, abort.signal);
        if (!stillSelected()) return;
        storeProject(found);
        if (hadFailure) setError('');
        if (found.status === 'pending') timer = window.setTimeout(poll, refreshRequested ? 0 : 1250);
      } catch (failure) {
        if (!stillSelected()) return;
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
  }, [active?.id, active?.status, active?.activeTurnId, storeProject, failRead, projectRead]);

  // Локальная правка отделки собирает новую редакцию отдельной задачей; панель
  // материалов сообщает о готовности, и проект перечитывается без ожидания общего опроса.
  useEffect(() => {
    const id = route.project;
    if (!id) return;
    const abort = new AbortController();
    const refresh = () => {
      api.project(id, abort.signal).then(({ project: found }) => storeProject(found)).catch(() => {});
    };
    window.addEventListener('pero-project-refresh', refresh);
    return () => {
      abort.abort();
      window.removeEventListener('pero-project-refresh', refresh);
    };
  }, [route.project, storeProject]);

  useEffect(() => {
    const id = active?.id;
    if (!id || readOnly) return;
    if (recovery.current.get(id)?.send || mutations.current.has(id)) { setRestoredProject(id); return; }
    let disposed = false;
    void loadChatDraft(id).then(submission => {
      const snapshot = current.current;
      if (disposed || !submission || snapshot?.id !== id || recovery.current.get(id)?.send || mutations.current.has(id)) return;
      if (matchesSubmission(snapshot, submission.key)) void removeChatDraft(id, submission.key);
      else updateRecovery(id, { send: { submission, durable: true } });
    }).finally(() => { if (!disposed) setRestoredProject(id); });
    return () => { disposed = true; };
  }, [active?.id, readOnly, updateRecovery]);

  useEffect(() => {
    const id = active?.id;
    if (!id || readOnly || (!activeRecovery?.send && !activeRecovery?.retry)) return;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    let timer: number;
    let inFlight = false;
    async function confirm() {
      if (!id || inFlight || !stillSelected()) return;
      inFlight = true;
      try {
        if (!mutations.current.has(id)) {
          const { project: found } = await api.project(id, abort.signal);
          if (stillSelected()) storeProject(found);
        }
      } catch (failure) {
        if (stillSelected() && failure instanceof ApiError && failure.status === 401) failRead(failure);
      } finally {
        inFlight = false;
        if (stillSelected() && (recovery.current.get(id)?.send || recovery.current.get(id)?.retry))
          timer = window.setTimeout(confirm, 3500);
      }
    }
    const connected = () => { if (!inFlight) { window.clearTimeout(timer); void confirm(); } };
    window.addEventListener('online', connected);
    void confirm();
    return () => { abort.abort(); window.clearTimeout(timer); window.removeEventListener('online', connected); };
  }, [active?.id, activeRecovery?.send?.submission.key, activeRecovery?.retry, readOnly, storeProject, failRead, projectRead]);

  function openDialog(next: 'sign-in' | 'new-project') {
    if (accountBusy) return;
    setFormValue('');
    setFormError('');
    setDialog(next);
  }

  function openEntry(next: Route) {
    setDialog(undefined);
    setFormValue('');
    setFormError('');
    setError('');
    navigate(next);
  }

  function goHome() { openEntry({}); }

  function openCad(mode: 'cad' | 'planner') {
    if (!switchingAccount) openEntry({ [mode]: 'list' });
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
    if (!formKind || !formValue.trim() || submittingForm.current) return;
    const account = sessionVersion.current;
    const selection = selectionVersion.current;
    const demoId = session?.demoSession && current.current?.demo ? current.current.id : undefined;
    submittingForm.current = true;
    setFormBusy(true);
    setFormError('');
    try {
      if (formKind === 'sign-in') {
        const login = await api.signIn(formValue.trim());
        if (account !== sessionVersion.current) return;
        sessionVersion.current++;
        resetRecovery();
        current.current = undefined;
        setProjects([]);
        setProject(undefined);
        if (demoId && demoId === routeRef.current.project) navigate({ archive: true }, true);
        setSession(login);
        setError('');
      } else {
        const created = await api.create(formValue.trim());
        if (account !== sessionVersion.current) return;
        if (selection === selectionVersion.current && archiveRoute(routeRef.current)) {
          navigate({ project: created.project.id });
          setTab('model');
          setMobilePane('chat');
        }
        storeProject(created.project);
        setError('');
      }
      setDialog(undefined);
      setFormValue('');
    } catch (failure) {
      if (account === sessionVersion.current) setFormError(errorText(failure));
    } finally {
      submittingForm.current = false;
      setFormBusy(false);
    }
  }

  async function showDemo() {
    if (accountBusy || !archiveRoute(routeRef.current)) return;
    const account = sessionVersion.current;
    const selection = selectionVersion.current;
    setSwitchingAccount(true);
    setError('');
    try {
      const { project: demo } = await api.demo();
      if (account !== sessionVersion.current) return;
      if (!session?.authenticated) setSession({ authenticated: true, demoAvailable: true, demoSession: true });
      if (selection !== selectionVersion.current || !archiveRoute(routeRef.current)) return;
      openProject(demo.id);
      storeProject(demo);
    } catch (failure) {
      if (account === sessionVersion.current && archiveRoute(routeRef.current)) failRead(failure);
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
      resetRecovery();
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

  async function catchUp(id: string, version: number) {
    if (version !== sessionVersion.current) return;
    try {
      const { project: found } = await api.project(id);
      if (version === sessionVersion.current) { storeProject(found); return found; }
    } catch (failure) {
      if (version === sessionVersion.current && routeRef.current.project === id && failure instanceof ApiError && failure.status === 401) failRead(failure);
    }
  }

  async function send(submission: ChatSubmission) {
    if (!active || readOnly || (revision && revision.id !== active.activeRevisionId)) throw new ApiError(409, 'Откройте текущую редакцию.');
    const id = active.id;
    const prior = recovery.current.get(id)?.send;
    if (mutations.current.has(id) || prior && prior.submission.key !== submission.key)
      throw new ApiError(409, 'Сначала завершите предыдущую отправку.');
    const version = sessionVersion.current;
    mutations.current.add(id);
    try {
      const durable = prior?.durable || await saveChatDraft(id, submission);
      if (version !== sessionVersion.current) return;
      try {
        const { project: updated } = await api.send(id, submission.text, submission.files, submission.key, submission.modelId, submission.review);
        if (version !== sessionVersion.current) return;
        if (routeRef.current.project === id && routeRef.current.revision) navigate({ project: id }, true);
        storeProject(updated);
        if (prior) updateRecovery(id, { send: undefined });
        await removeChatDraft(id, submission.key);
      } catch (failure) {
        if (version !== sessionVersion.current) return;
        if (!unconfirmedResponse(failure) && !prior && !(failure instanceof ApiError && failure.status === 409)) {
          await removeChatDraft(id, submission.key);
          throw failure;
        }
        const found = await catchUp(id, version);
        if (version !== sessionVersion.current) return;
        if (found && matchesSubmission(found, submission.key)) {
          await removeChatDraft(id, submission.key);
        } else if (unconfirmedResponse(failure) || prior) {
          const rejected = failure instanceof ApiError && ([400, 413, 415, 422].includes(failure.status) ||
            Boolean(submission.review && failure.status === 409));
          updateRecovery(id, { send: { submission, durable, error: !unconfirmedResponse(failure) ? errorText(failure) : undefined, rejected } });
        } else {
          await removeChatDraft(id, submission.key);
          throw failure;
        }
      }
    } finally { mutations.current.delete(id); }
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
    if (!active || readOnly || (revision && revision.id !== active.activeRevisionId)) throw new ApiError(409, 'Откройте текущую редакцию.');
    const id = active.id;
    if (mutations.current.has(id)) throw new ApiError(409, 'Отправка уже выполняется.');
    const version = sessionVersion.current;
    mutations.current.add(id);
    try {
      const { project: updated } = await api.retryTurn(id, turn);
      if (version !== sessionVersion.current) return;
      updateRecovery(id, { retry: undefined });
      if (routeRef.current.project === id && routeRef.current.revision) navigate({ project: id }, true);
      storeProject(updated);
    } catch (failure) {
      if (version !== sessionVersion.current) return;
      if (unconfirmedResponse(failure)) updateRecovery(id, { retry: turn });
      const found = await catchUp(id, version);
      if (version !== sessionVersion.current || found && !stillFailed(found, turn)) return;
      throw failure;
    } finally { mutations.current.delete(id); }
  }

  function restoreDraft(submission: ChatSubmission) {
    if (!active || recovery.current.get(active.id)?.send?.submission.key !== submission.key) return;
    updateRecovery(active.id, { send: undefined });
    void removeChatDraft(active.id, submission.key);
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

  const notice = error && <div className="app-error" role="alert"><CircleAlert size={17} /><span>{error}</span>
    <button className="button small secondary" type="button" onClick={() => {
      setError('');
      if (!session || homeOpen) setStarting(true);
      else setReload(value => value + 1);
    }}>Обновить</button>
    <button className="icon-button" type="button" aria-label="Закрыть уведомление" onClick={() => setError('')}><X size={16} /></button>
  </div>;
  const popup = dialog && <Dialog title={dialog === 'sign-in' ? 'Вход в PERO' : 'Новый проект'} onClose={() => {
    if (!formBusy) setDialog(undefined);
  }}>{form}</Dialog>;

  if (homeOpen) return <><CadHome account={account} notice={notice} onMode={openCad} onArchive={() => openEntry({ archive: true })} />
    {dialog === 'sign-in' && popup}</>;
  if (starting && !session) return <main className="team-access" aria-busy="true"><Brand /></main>;
  if (teamLogin) return <main className="team-access">
    <section className="team-access-card" aria-label="Вход в PERO">
      <Brand />
      <h1>Вход для сотрудников</h1>
      <p className="muted entry-sign-in-target">{route.cad ? 'Загрузить модель' : route.planner ? 'Создать проект' : 'Архив проектов'}</p>
      {form}
      <button className="button secondary cad-sign-in-back" type="button" disabled={formBusy} onClick={goHome}>На главную</button>
    </section>
  </main>;

  if (route.planner && !readOnly) return <CadPlanner projectId={route.planner === 'list' ? undefined : route.planner}
    account={account} dark={dark} onExpired={failRead} onArchive={goHome}
    onLibrary={() => navigate({ planner: 'list' })} onProject={id => navigate({ planner: id })} />;

  if (route.cad && !readOnly) return <CadImport projectId={route.cad === 'list' ? undefined : route.cad}
    revisionId={route.revision} account={account} dark={dark} onExpired={failRead}
    onArchive={goHome} onModels={() => navigate({ cad: 'list' })}
    onProject={id => navigate({ cad: id })}
    onRevision={id => { if (id !== route.revision) navigate({ cad: route.cad, revision: id }); }} />;

  return <div className="app-shell" data-mobile={mobilePane}>
    <header className="mobile-header"><Brand />{account}</header>
    <nav className="mobile-nav" aria-label="Панели проекта">{mobileNav.map(({ id, name, icon: Icon }) => <button type="button" key={id} aria-pressed={mobilePane === id} onClick={() => setMobilePane(id)}><Icon size={16} />{name}</button>)}
      <button type="button" aria-label="На главную" onClick={goHome}><Home size={16} />Главная</button>
    </nav>
    {notice}
    <div className="app-content">
      <ProjectList projects={projects} loading={starting || loadingList} accountBusy={accountBusy} account={account} active={route.project} demoAvailable={!!session?.demoAvailable}
        onOpen={openProject} onCreate={() => openDialog(readOnly ? 'sign-in' : 'new-project')}
        onHome={goHome} onDemo={() => { void showDemo(); }} />
      <Workspace project={active} revision={revision} tab={tab} dark={dark} loading={starting || loadingList || !!(route.project && loadingProject === route.project && session?.authenticated)} readOnly={readOnly} onTab={setTab}
        onRevision={selectedRevision} onChangeMaterial={changeMaterial} />
      <Chat key={active?.id ?? 'empty'} project={active} revision={revision} readOnly={readOnly}
        accountBusy={accountBusy || (!!active && !readOnly && restoredProject !== active.id)} onSignIn={() => openDialog('sign-in')}
        unconfirmed={activeRecovery?.send} reconnecting={activeRecovery?.retry} onRestoreDraft={restoreDraft}
        onSend={send} onRetry={retry} onWorkDone={refreshCompletedTurn} onSelectRevision={selectedRevision}
        onRevision={id => { selectedRevision(id); setTab('model'); setMobilePane('workspace'); }} />
    </div>
    {popup}
  </div>;
}
