import { ActionIcon, Alert, AppShell, Button, Card, Loader, Menu, NavLink, Text, TextInput, Title } from '@mantine/core';
import { Box, Check, CircleAlert, CircleHelp, Folder, FolderOpen, Grid2X2, Home, LogIn, LogOut, MessageSquare, Monitor, Moon, Ruler, Sun, Users } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { api, ApiError, errorText, unconfirmedResponse } from './api';
import { usePeroAppearance } from './appearance';
import { Assemblers } from './Assemblers';
import { AssemblerWorkspace, ChangeTemporaryPassword } from './AssemblerWorkspace';
import { AuthForm, ConfirmEmail } from './AuthForm';
import type { Credentials } from './AuthForm';
import { CadHome } from './CadHome';
import { CadImport, CadImportForSketch } from './CadImport';
import { CadLabelPage } from './CadLabelPage';
import { CadPlanner } from './CadPlanner';
import { Chat } from './Chat';
import { clearTabChatDrafts, loadChatDraft, removeChatDraft, saveChatDraft } from './chat-draft';
import { Dialog } from './Dialog';
import { readOfflineIdentity, setOfflineIdentity, useOfflineAssemblies } from './offline-assembly';
import { forgetAssemblyPushBinding } from './pwa-assembly-push';
import { readOfflinePartLabel } from './offline-label';
import { offlineAssemblerIdentity, restoreOfflineAssembler } from './offline-session';
import { PwaHelp } from './PwaHelp';
import { Brand, ProjectList } from './ProjectList';
import { Workspace, loadModelView } from './Workspace';
import type { WorkspaceTab } from './Workspace';
import type { ChatSubmission, FailedTurn, Project, ProjectSummary, Session, UnconfirmedSend } from './types';

type Theme = ReturnType<typeof usePeroAppearance>['theme'];
type MobilePane = 'projects' | 'workspace' | 'chat';
type ShellMode = 'home' | 'cad' | 'planner' | 'archive' | 'assemblers';
type Route = { archive?: boolean; project?: string; cad?: string; planner?: string; assemblers?: boolean;
  assignment?: string; revision?: string; label?: string; part?: string; sketch?: string; sketchProject?: string; help?: boolean };
type Recovery = { send?: UnconfirmedSend; retry?: FailedTurn };
const ApprovalSketches = lazy(() => import('./ApprovalSketches').then(module => ({ default: module.ApprovalSketches })));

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

const shellLinks = [
  { id: 'home', title: 'Главная', label: 'Главная', href: '/', icon: Home },
  { id: 'cad', title: 'Просмотр', label: 'Просмотр', href: '/?cad=list', icon: Box },
  { id: 'planner', title: 'Конструктор', label: 'Конструктор', href: '/?planner=list', icon: Ruler },
  { id: 'archive', title: 'Архив проектов', label: 'Архив', href: '/?archive=1', icon: FolderOpen },
  { id: 'assemblers', title: 'Сборщики', label: 'Сборщики', href: '/?assemblers=1', icon: Users },
] as const;

const mobilePanes = [
  { id: 'projects', name: 'Проекты', icon: Folder },
  { id: 'workspace', name: 'Модель', icon: Grid2X2 },
  { id: 'chat', name: 'Чат', icon: MessageSquare },
] as const;

function readRoute(): Route {
  const params = new URLSearchParams(window.location.search);
  if (params.get('help') === '1') return { help: true };
  const label = params.get('label');
  if (label !== null) return { label };
  const assignment = params.get('assignment');
  const revision = params.get('revision') ?? undefined;
  const part = revision ? params.get('part') ?? undefined : undefined;
  if (assignment !== null) return { assignment: assignment.toLowerCase(), revision, part };
  const sketch = params.get('sketch');
  if (sketch !== null) return { sketch: sketch || 'list', sketchProject: params.get('sketchProject') ?? undefined, revision };
  const planner = params.get('planner');
  if (planner) return { planner };
  const cad = params.get('cad') || undefined;
  if (cad) return { cad, revision, part };
  if (params.get('assemblers') === '1') return { assemblers: true };
  const archive = params.get('archive') === '1' ? true : undefined;
  const project = params.get('project') || undefined;
  return { archive, project, revision: project ? revision : undefined };
}

function archiveRoute(route: Route) {
  return !!(route.archive || route.project) && !route.cad && !route.planner && !route.assemblers && !route.sketch && route.assignment === undefined;
}

function dateOrder(left: ProjectSummary, right: ProjectSummary) {
  return right.updatedAt.localeCompare(left.updatedAt);
}

function AccountControls({ authenticated, accountBusy, showAccount, theme, onTheme, onHelp, onSignIn, onSignOut }: {
  authenticated: boolean;
  accountBusy: boolean;
  showAccount: boolean;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onHelp?: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const Icon = themes.find(mode => mode.id === theme)?.icon ?? Moon;
  const label = authenticated ? 'Выйти' : 'Войти';
  function openHelp(event: MouseEvent<HTMLAnchorElement>) {
    if (!onHelp || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onHelp();
  }

  return <div className="pero-shell-account">
    {onHelp && <ActionIcon component="a" href="/?help=1" size={44} variant="default" className="pwa-help-header-link"
      title="Справка и установка" aria-label="Справка и установка" onClick={openHelp}><CircleHelp size={18} aria-hidden="true" /></ActionIcon>}
    <Menu position="bottom-end" width={180} offset={8} shadow="md" radius="md" checkIcon={<Check size={14} aria-hidden="true" />}>
      <Menu.Target>
        <ActionIcon type="button" size={42} variant="default" title="Тема оформления" aria-label="Тема оформления"><Icon size={18} aria-hidden="true" /></ActionIcon>
      </Menu.Target>
      <Menu.Dropdown className="pero-theme-menu" aria-label="Тема оформления">
        <Menu.RadioGroup value={theme}>
          {themes.map(({ id, name, icon: ModeIcon }) => <Menu.RadioItem key={id} value={id} closeMenuOnClick
            onChange={() => onTheme(id)} rightSection={<ModeIcon size={15} aria-hidden="true" />}>{name}</Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Dropdown>
    </Menu>
    {showAccount && <Button type="button" variant={authenticated ? 'default' : 'filled'} className="pero-account-button"
      aria-label={label} disabled={accountBusy} onClick={authenticated ? onSignOut : onSignIn}
      leftSection={authenticated ? <LogOut size={16} aria-hidden="true" /> : <LogIn size={16} aria-hidden="true" />}>{label}</Button>}
  </div>;
}

function ShellNavigation({ current, master, sysadmin, onNavigate }: {
  current?: ShellMode;
  master: boolean;
  sysadmin: boolean;
  onNavigate: (mode: ShellMode) => void;
}) {
  const navigateFromLink = (event: MouseEvent, mode: ShellMode) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(mode);
  };
  return <nav className="pero-shell-nav" aria-label="Основная навигация">
    {shellLinks.map(({ id, title, label, href, icon: Icon }) => {
      if (master && id === 'archive') return null;
      if (!master && id === 'assemblers') return null;
      if (!sysadmin && id === 'planner') return <NavLink key={id} component="button" type="button" disabled className="pero-shell-link"
        aria-label="Конструктор · В разработке" leftSection={<Icon size={16} aria-hidden="true" />}
        label={<><span className="pero-shell-link-full">Конструктор · В разработке</span>
          <span className="pero-shell-link-compact">Конструктор<span className="pero-shell-link-status">В разработке</span></span></>} />;
      return <NavLink key={id} href={href} className="pero-shell-link"
        aria-label={title} aria-describedby={id === 'planner' ? 'planner-nav-status' : undefined}
        aria-current={current === id ? 'page' : undefined} active={current === id}
        leftSection={<Icon size={16} aria-hidden="true" />}
        label={<><span className="pero-shell-link-full">{title}</span><span className="pero-shell-link-compact">{label}</span>
          {id === 'planner' && <span className="pero-shell-link-status" id="planner-nav-status">В разработке</span>}</>}
        onClick={event => navigateFromLink(event, id)} />;
    })}
  </nav>;
}

function AccessDenied({ title, onHome }: { title: string; onHome: () => void }) {
  return <main className="pero-access-layout">
    <Card component="section" className="pero-access-card" withBorder aria-labelledby="access-denied-title">
      <Title order={1} id="access-denied-title">{title}</Title>
      <Text size="sm">Этот раздел недоступен для вашей учётной записи.</Text>
      <Button type="button" variant="default" onClick={onHome}>На главную</Button>
    </Card>
  </main>;
}

export function App({ confirmationToken, onCloseConfirmation }: {
  confirmationToken?: string;
  onCloseConfirmation: () => void;
}) {
  const { theme, setTheme, dark } = usePeroAppearance();
  const [session, setSession] = useState<Session>();
  const [offlineAssemblyActive, setOfflineAssemblyActive] = useState(false);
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
  const [passwordChanged, setPasswordChanged] = useState(false);
  const changingAccount = useRef(false);
  const sessionVersion = useRef(0);
  const accountBusy = starting || switchingAccount;
  const confirming = confirmationToken !== undefined;
  const master = session?.role === 'master';
  const signedIn = !!session?.authenticated && !session.demoSession;
  const assembler = session?.role === 'assembler' && signedIn;
  const offlineIdentity = offlineAssemblerIdentity(session);
  const sysadmin = signedIn && session?.role === 'sysadmin';
  const archiveRequested = archiveRoute(route);
  const archiveOpen = archiveRequested && !master && !assembler && !confirming;
  const active = archiveOpen && project?.id === route.project ? project : undefined;
  const revision = active?.revisions.find(item => item.id === route.revision) ??
    active?.revisions.find(item => item.id === active.activeRevisionId) ?? active?.revisions[0];
  const readOnly = !sysadmin;
  const activeRecovery = active ? recoveries.get(active.id) : undefined;
  const cadOpen = route.cad !== undefined || route.planner !== undefined || route.sketch !== undefined;
  const assignmentOpen = route.assignment !== undefined;
  const labelOpen = route.label !== undefined;
  const helpOpen = route.help === true;
  const homeOpen = !cadOpen && !archiveRequested && !route.assemblers && !assignmentOpen && !labelOpen && !helpOpen;
  const teamLogin = !starting && !assembler && (cadOpen || route.assemblers || assignmentOpen || labelOpen ? !signedIn :
    archiveOpen && !session?.authenticated && (!session?.demoAvailable || !!route.project));
  const compactHeader = confirming || assembler || starting && !session;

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
    if (next.assemblers) location.searchParams.set('assemblers', '1');
    else location.searchParams.delete('assemblers');
    if (next.assignment !== undefined) location.searchParams.set('assignment', next.assignment);
    else location.searchParams.delete('assignment');
    if (next.revision) location.searchParams.set('revision', next.revision);
    else location.searchParams.delete('revision');
    if (next.label !== undefined) location.searchParams.set('label', next.label);
    else location.searchParams.delete('label');
    if (next.part !== undefined) location.searchParams.set('part', next.part);
    else location.searchParams.delete('part');
    if (next.sketch) location.searchParams.set('sketch', next.sketch);
    else location.searchParams.delete('sketch');
    if (next.sketchProject) location.searchParams.set('sketchProject', next.sketchProject);
    else location.searchParams.delete('sketchProject');
    if (next.help) location.searchParams.set('help', '1');
    else location.searchParams.delete('help');
    window.history[replace ? 'replaceState' : 'pushState'](null, '', location);
    selectRoute({ ...next, archive });
  }, [selectRoute]);

  useEffect(() => {
    if (!assembler) return;
    if (!homeOpen && !assignmentOpen && !labelOpen && !helpOpen) navigate({}, true);
    if (confirming) onCloseConfirmation();
  }, [assembler, assignmentOpen, confirming, helpOpen, homeOpen, labelOpen, navigate, onCloseConfirmation]);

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
      setSession(previous => ({ authenticated: false, demoAvailable: !!previous?.demoAvailable, registrationAvailable: previous?.registrationAvailable }));
      setOfflineAssemblyActive(false);
      void setOfflineIdentity(undefined).catch(() => undefined);
      current.current = undefined;
      setProject(undefined);
      setProjects([]);
      resetRecovery();
    }
    setError(errorText(failure));
  }, [resetRecovery]);

  const offlineAccessDenied = useCallback((failure: ApiError) => {
    if (!changingAccount.current) failRead(new ApiError(401, failure.message));
  }, [failRead]);
  const offlineAssemblies = useOfflineAssemblies(offlineIdentity?.key,
    !offlineAssemblyActive && !starting && !switchingAccount, offlineAccessDenied);
  const loadOfflineLabel = useCallback((key: string, signal: AbortSignal) =>
    readOfflinePartLabel(key, offlineIdentity?.key, window.location.origin, signal), [offlineIdentity?.key]);

  const refreshCompletedTurn = useCallback((projectId: string, turnId: string) => {
    const poll = workPoll.current;
    if (routeRef.current.project === projectId && poll?.projectId === projectId && poll.turnId === turnId) poll.refresh();
  }, []);

  const accountRequest = useCallback((signal: AbortSignal) => {
    const account = sessionVersion.current;
    return () => !signal.aborted && account === sessionVersion.current;
  }, []);
  const assemblerRequest = useCallback((signal: AbortSignal) => {
    const isCurrent = accountRequest(signal);
    return () => isCurrent() && routeRef.current.assemblers === true;
  }, [accountRequest]);
  const assemblyRequest = useCallback((signal: AbortSignal) => {
    const isCurrent = accountRequest(signal);
    return () => isCurrent() && routeRef.current === route;
  }, [accountRequest, route]);
  const trackOwnerAssignmentRequest = useCallback((signal: AbortSignal) => {
    const ownerRoute = routeRef.current;
    const isCurrent = accountRequest(signal);
    return () => isCurrent() && routeRef.current === ownerRoute && !changingAccount.current;
  }, [accountRequest]);
  const trackOwnerReviewRequest = useCallback((signal: AbortSignal) => {
    const { cad, planner } = routeRef.current;
    const isCurrent = accountRequest(signal);
    return () => isCurrent() && routeRef.current.cad === cad && routeRef.current.planner === planner;
  }, [accountRequest]);
  const projectRead = useCallback((id: string, signal: AbortSignal) => {
    const selection = selectionVersion.current;
    const isCurrent = accountRequest(signal);
    return () => isCurrent() && selection === selectionVersion.current && routeRef.current.project === id;
  }, [accountRequest]);

  useEffect(() => {
    const pop = () => {
      setDialog(undefined);
      setFormValue('');
      setFormError('');
      selectRoute(readRoute());
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [selectRoute]);

  useEffect(() => {
    if (!starting) return;
    const abort = new AbortController();
    const account = sessionVersion.current;
    const currentAccount = () => !abort.signal.aborted && account === sessionVersion.current;
    async function initialize() {
      try {
        const found = await api.session(abort.signal);
        if (!currentAccount()) return;
        const identity = offlineAssemblerIdentity(found);
        await setOfflineIdentity(identity).catch(() => undefined);
        if (!currentAccount()) return;
        setSession(found);
        setOfflineAssemblyActive(!!identity && !navigator.onLine);
        setError('');
      } catch (failure) {
        if (!currentAccount()) return;
        if (unconfirmedResponse(failure)) {
          const cached = await readOfflineIdentity().catch(() => undefined);
          if (!currentAccount()) return;
          if (cached) {
            setSession(restoreOfflineAssembler(cached));
            setOfflineAssemblyActive(true);
            setError('');
            return;
          }
        } else {
          setOfflineAssemblyActive(false);
          await setOfflineIdentity(undefined).catch(() => undefined);
          if (!currentAccount()) return;
          setSession(undefined);
        }
        setError(errorText(failure));
      } finally {
        if (!abort.signal.aborted) setStarting(false);
      }
    }
    void initialize();
    return () => abort.abort();
  }, [starting]);

  useEffect(() => {
    const disconnected = () => { if (offlineAssemblerIdentity(session)) setOfflineAssemblyActive(true); };
    const connected = () => { if (offlineAssemblyActive) setStarting(true); };
    window.addEventListener('offline', disconnected);
    window.addEventListener('online', connected);
    return () => {
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('online', connected);
    };
  }, [session, offlineAssemblyActive]);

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
    if (archiveOpen && route.project && session?.authenticated && tab === 'model') void loadModelView().catch(() => {});
  }, [archiveOpen, route.project, session?.authenticated, tab]);

  useEffect(() => {
    if (!archiveOpen || !route.project || !session?.authenticated || current.current?.id === route.project) return;
    const id = route.project;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    setLoadingProject(id);
    api.project(id, abort.signal).then(({ project: found }) => {
      if (stillSelected()) storeProject(found);
    }).catch(failure => { if (stillSelected()) failRead(failure); })
      .finally(() => { if (stillSelected()) setLoadingProject(undefined); });
    return () => abort.abort();
  }, [archiveOpen, route.project, session, reload, storeProject, failRead, projectRead]);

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
    if (!archiveOpen || !id) return;
    const abort = new AbortController();
    const refresh = () => {
      api.project(id, abort.signal).then(({ project: found }) => storeProject(found)).catch(() => {});
    };
    window.addEventListener('pero-project-refresh', refresh);
    return () => {
      abort.abort();
      window.removeEventListener('pero-project-refresh', refresh);
    };
  }, [archiveOpen, route.project, storeProject]);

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
    if (accountBusy || next === 'new-project' && readOnly) return;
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
  function openHelp() { openEntry({ help: true }); }

  function openCad(mode: 'cad' | 'planner') {
    if (!switchingAccount && !assembler && (sysadmin || mode === 'cad')) openEntry({ [mode]: 'list' });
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
    if (readOnly || dialog !== 'new-project' || !formValue.trim() || submittingForm.current) return;
    const account = sessionVersion.current;
    const selection = selectionVersion.current;
    submittingForm.current = true;
    setFormBusy(true);
    setFormError('');
    try {
      const created = await api.create(formValue.trim());
      if (account !== sessionVersion.current) return;
      if (selection === selectionVersion.current && archiveRoute(routeRef.current)) {
        navigate({ project: created.project.id });
        setTab('model');
        setMobilePane('chat');
      }
      storeProject(created.project);
      setError('');
      setDialog(undefined);
      setFormValue('');
    } catch (failure) {
      if (account === sessionVersion.current) setFormError(errorText(failure));
    } finally {
      submittingForm.current = false;
      setFormBusy(false);
    }
  }

  function beginAccountChange() {
    if (accountBusy || changingAccount.current) return false;
    changingAccount.current = true;
    setSwitchingAccount(true);
    return true;
  }

  function endAccountChange() {
    changingAccount.current = false;
    setSwitchingAccount(false);
  }

  async function applyAccountSession(next: Session) {
    const nextOfflineIdentity = offlineAssemblerIdentity(next);
    if (offlineIdentity && offlineIdentity.key !== nextOfflineIdentity?.key) forgetAssemblyPushBinding(offlineIdentity.key);
    sessionVersion.current++;
    resetRecovery();
    current.current = undefined;
    setProjects([]);
    setProject(undefined);
    setSession(next);
    setOfflineAssemblyActive(false);
    setError('');
    await setOfflineIdentity(nextOfflineIdentity).catch(() => undefined);
  }

  async function signIn(credentials: Credentials) {
    if (!beginAccountChange()) return;
    const demoId = session?.demoSession && current.current?.demo ? current.current.id : undefined;
    try {
      const login = 'token' in credentials
        ? await api.signIn(credentials.token)
        : await api.signInWithPassword(credentials.email, credentials.password);
      await applyAccountSession(login);
      const { assignment, revision, part, label, help } = routeRef.current;
      if (login.role === 'assembler' && !help && label === undefined) navigate({ assignment, revision, part }, true);
      else if (demoId && demoId === routeRef.current.project) navigate({ archive: true }, true);
      setPasswordChanged(false);
      setDialog(undefined);
    } finally {
      endAccountChange();
    }
  }

  async function showDemo() {
    if (!archiveOpen || !archiveRoute(routeRef.current) || !beginAccountChange()) return;
    const account = sessionVersion.current;
    const selection = selectionVersion.current;
    setError('');
    try {
      const { project: demo } = await api.demo();
      if (account !== sessionVersion.current) return;
      if (!session?.authenticated) setSession({
        authenticated: true, demoAvailable: true, demoSession: true, registrationAvailable: session?.registrationAvailable,
      });
      if (selection !== selectionVersion.current || !archiveRoute(routeRef.current)) return;
      openProject(demo.id);
      storeProject(demo);
    } catch (failure) {
      if (account === sessionVersion.current && archiveRoute(routeRef.current)) failRead(failure);
    } finally {
      endAccountChange();
    }
  }

  async function signOut() {
    if (!beginAccountChange()) return;
    try {
      const next = await api.signOut();
      await applyAccountSession(next);
      setPasswordChanged(false);
      navigate({}, true);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      endAccountChange();
    }
  }

  async function changeTemporaryPassword(currentPassword: string, newPassword: string, signal: AbortSignal) {
    if (signal.aborted || !assembler || !beginAccountChange()) return;
    const isCurrent = accountRequest(signal);
    try {
      const next = await api.changeAccountPassword(currentPassword, newPassword, signal);
      if (!isCurrent()) return;
      await applyAccountSession(next);
      setPasswordChanged(true);
      const { assignment, revision, part, label } = routeRef.current;
      if (label === undefined) navigate({ assignment, revision, part }, true);
      setDialog('sign-in');
    } catch (failure) {
      if (isCurrent()) throw failure;
    } finally {
      endAccountChange();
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
    if (readOnly || !active || !revision) return;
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
  const shellMode: ShellMode | undefined = helpOpen ? undefined : route.planner ? 'planner' : route.cad || route.sketch ? 'cad'
    : route.assemblers ? 'assemblers' : archiveRequested ? 'archive' : 'home';
  function navigateShell(mode: ShellMode) {
    if (switchingAccount || assembler) return;
    if (mode === 'home') goHome();
    else if (mode === 'archive') {
      if (!master) openEntry({ archive: true });
    } else if (mode === 'assemblers') {
      if (master) openEntry({ assemblers: true });
    } else openCad(mode);
  }

  function closeConfirmation(signInAfter: boolean) {
    onCloseConfirmation();
    setError('');
    navigate({}, true);
    setDialog(signInAfter ? 'sign-in' : undefined);
  }

  const authForm = <AuthForm busy={accountBusy} registrationAvailable={!!session?.registrationAvailable}
    passwordChanged={passwordChanged} onSignIn={signIn} />;
  const projectForm = dialog === 'new-project' && <form className="pero-access-form" onSubmit={event => { event.preventDefault(); void submitForm(); }}>
    <TextInput autoFocus data-autofocus label="Название проекта" size="md"
      placeholder="Например, шкаф в прихожую" autoComplete="off" maxLength={120} required withAsterisk={false} value={formValue}
      onChange={event => setFormValue(event.target.value)} disabled={formBusy} />
    {formError && <p className="form-error" role="alert">{formError}</p>}
    <Button size="md" type="submit" disabled={!formValue.trim() || formBusy}>{formBusy ? 'Подождите…' : 'Создать проект'}</Button>
  </form>;

  const notice = error && <Alert className="pero-shell-alert" role="alert" color="red" icon={<CircleAlert size={18} aria-hidden="true" />}
    withCloseButton closeButtonLabel="Закрыть уведомление" onClose={() => setError('')}>
    <div className="pero-shell-alert-body"><span>{error}</span>
      <Button size="compact-sm" variant="default" type="button" onClick={() => {
        setError('');
        if (!session || homeOpen) setStarting(true);
        else setReload(value => value + 1);
      }}>Обновить</Button>
    </div>
  </Alert>;
  const popup = !confirming && !assembler && !teamLogin && dialog && (dialog === 'sign-in' || archiveOpen && !readOnly) &&
    <Dialog title={dialog === 'sign-in' ? 'Вход в PERO' : 'Новый проект'} onClose={() => {
      if (!formBusy && !switchingAccount) setDialog(undefined);
    }}>{dialog === 'sign-in' ? authForm : projectForm}</Dialog>;

  let content: ReactNode;
  if (helpOpen && !confirming) {
    content = <PwaHelp onHome={goHome} />;
  } else if (starting && !session) {
    content = <main className="pero-access-layout" aria-busy="true"><div className="pero-access-loading" role="status">
      <Loader size="sm" /><Text size="sm">Загрузка…</Text>
    </div></main>;
  } else if (route.label !== undefined && signedIn && !confirming && !session?.mustChangePassword) {
    content = <CadLabelPage key={route.label} labelKey={route.label} onHome={goHome} onExpired={failRead}
      loadLabel={offlineAssemblyActive ? loadOfflineLabel : undefined}
      onOpen={result => {
        const part = result.label.kind === 'part' ? result.label.partId : undefined;
        navigate({ ...(result.assignmentId ? { assignment: result.assignmentId } : { cad: result.projectId }),
          revision: result.revisionId, part });
      }} />;
  } else if (assembler) {
    content = session?.mustChangePassword
      ? <ChangeTemporaryPassword busy={accountBusy} onChangePassword={changeTemporaryPassword} />
      : <AssemblerWorkspace assignmentId={route.assignment} dark={dark} trackRequest={assemblyRequest} onExpired={failRead}
        expectedRevisionId={route.revision} focusPartId={route.part}
        offline={{ active: offlineAssemblyActive, ...offlineAssemblies }} feedbackAccountKey={offlineIdentity?.key}
        onAssignment={id => navigate({ assignment: id })} onAssignments={goHome} />;
  } else if (confirming) {
    content = <ConfirmEmail key={confirmationToken} token={confirmationToken}
      onHome={() => closeConfirmation(false)} onSignIn={() => closeConfirmation(true)} />;
  } else if (homeOpen) {
    content = <CadHome onMode={openCad} onHelp={openHelp} plannerDisabled={!sysadmin} />;
  } else if (teamLogin) {
    content = <main className="pero-access-layout">
      <Card component="section" className="pero-access-card" withBorder aria-label="Вход в PERO">
        <Title order={1}>Вход для сотрудников</Title>
        <Text size="sm" className="pero-access-context">
          {labelOpen ? 'Открыть бирку' : assignmentOpen ? 'Просмотр назначения' : route.sketch ? 'Эскизы согласования'
            : route.cad ? 'Загрузить модель' : route.planner ? 'Создать проект'
            : route.assemblers ? 'Сборщики' : 'Архив проектов'}
        </Text>
        {authForm}
        <Button type="button" variant="default" disabled={accountBusy} onClick={goHome}>На главную</Button>
      </Card>
    </main>;
  } else if (assignmentOpen) {
    content = <AccessDenied title="Назначение недоступно" onHome={goHome} />;
  } else if (route.assemblers) {
    content = master ? <Assemblers key={session?.organization?.id} onExpired={failRead} trackRequest={assemblerRequest} />
      : <AccessDenied title="Сборщики недоступны" onHome={goHome} />;
  } else if (route.planner && !sysadmin) {
    content = <AccessDenied title="Конструктор недоступен" onHome={goHome} />;
  } else if (master && archiveRequested) {
    content = <AccessDenied title="Архив проектов недоступен" onHome={goHome} />;
  } else if (route.planner) {
    content = <CadPlanner projectId={route.planner === 'list' ? undefined : route.planner}
      account={null} dark={dark} onExpired={failRead} onHome={goHome}
      trackReviewRequest={trackOwnerReviewRequest}
      onLibrary={() => navigate({ planner: 'list' })} onProject={id => navigate({ planner: id })} />;
  } else if (route.sketch && signedIn) {
    const sketchId = route.sketch === 'list' ? undefined : route.sketch;
    content = <Suspense fallback={<div className="pero-access-loading" role="status"><Loader size="sm" />Загружаем эскизы…</div>}>
      <ApprovalSketches key={route.sketch} id={sketchId} sourceProjectId={route.sketchProject} sourceRevisionId={route.revision}
        onExpired={failRead} onOpen={id => navigate({ sketch: id })} onList={() => navigate({ sketch: 'list' })}
        renderImport={({ onReady, onClose }) => <CadImportForSketch onReady={onReady} onClose={onClose}
          trackRequest={trackOwnerReviewRequest} onExpired={failRead} />} />
    </Suspense>;
  } else if (route.cad && signedIn) {
    content = <CadImport projectId={route.cad === 'list' ? undefined : route.cad}
      revisionId={route.revision} focusPartId={route.part} account={null} dark={dark} onExpired={failRead}
      assignmentsEnabled={master && !switchingAccount} trackAssignmentRequest={trackOwnerAssignmentRequest}
      trackReviewRequest={trackOwnerReviewRequest}
      onHome={goHome} onModels={() => navigate({ cad: 'list' })}
      onSketches={() => navigate({ sketch: 'list' })}
      onSketch={(projectId, revisionId) => navigate({ sketch: 'new', sketchProject: projectId, revision: revisionId })}
      onProject={id => navigate({ cad: id })}
      onRevision={id => { if (id !== route.revision) navigate({ cad: route.cad, revision: id }); }} />;
  } else {
    content = <div className="app-shell pero-archive-shell" data-mobile={mobilePane}>
      <nav className="mobile-nav pero-mobile-panes" aria-label="Панели проекта">
        {mobilePanes.map(({ id, name, icon: Icon }) => <NavLink component="button" key={id} type="button" className="pero-pane-link"
          active={mobilePane === id} aria-pressed={mobilePane === id} label={name} leftSection={<Icon size={16} aria-hidden="true" />}
          onClick={() => setMobilePane(id)} />)}
      </nav>
      <div className="app-content">
        <ProjectList projects={projects} loading={starting || loadingList} accountBusy={accountBusy} account={null} active={route.project} demoAvailable={!!session?.demoAvailable}
          onOpen={openProject} onCreate={readOnly ? undefined : () => openDialog('new-project')}
          onHome={goHome} onDemo={() => { void showDemo(); }} />
        <Workspace project={active} revision={revision} tab={tab} dark={dark} loading={starting || loadingList || !!(route.project && loadingProject === route.project && session?.authenticated)} readOnly={readOnly} onTab={setTab}
          onRevision={selectedRevision} onChangeMaterial={changeMaterial} />
        <Chat key={active?.id ?? 'empty'} project={active} revision={revision} readOnly={readOnly}
          accountBusy={accountBusy || (!!active && !readOnly && restoredProject !== active.id)}
          onSignIn={signedIn ? undefined : () => openDialog('sign-in')}
          unconfirmed={activeRecovery?.send} reconnecting={activeRecovery?.retry} onRestoreDraft={restoreDraft}
          onSend={send} onRetry={retry} onWorkDone={refreshCompletedTurn} onSelectRevision={selectedRevision}
          onRevision={id => { selectedRevision(id); setTab('model'); setMobilePane('workspace'); }} />
      </div>
    </div>;
  }

  const showAccount = assembler || !compactHeader && (homeOpen || !teamLogin && (!starting || !!session));
  return <AppShell mode="static" header={{ height: { base: compactHeader ? 52 : 104, sm: 64 } }} className="pero-shell" transitionDuration={0}>
    <AppShell.Header className="pero-shell-header" data-compact={compactHeader || undefined}>
      <Brand />
      {!compactHeader && <ShellNavigation current={shellMode} master={master} sysadmin={sysadmin} onNavigate={navigateShell} />}
      <AccountControls authenticated={signedIn} accountBusy={accountBusy} showAccount={showAccount} theme={theme} onTheme={setTheme}
        onHelp={!helpOpen && (!homeOpen || compactHeader) ? openHelp : undefined}
        onSignIn={() => openDialog('sign-in')} onSignOut={() => { void signOut(); }} />
    </AppShell.Header>
    <AppShell.Section className="pero-shell-body">{!confirming && !helpOpen && notice}{content}</AppShell.Section>
    {popup}
  </AppShell>;
}
