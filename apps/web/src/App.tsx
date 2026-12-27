import { ActionIcon, Alert, AppShell, Button, Card, Loader, Menu, NavLink, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Box, Check, CircleAlert, CircleHelp, Grid2X2, Home, LogIn, LogOut, Menu as MenuIcon, MessageSquare, Monitor, Moon, Ruler, Sun, Users } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { CadLabelLookup } from '../../../packages/web-model/src/cad-label-types';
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
import { useCompactWorkspace } from './ModelWorkspaceLayout';
import { readOfflineIdentity, setOfflineIdentity, useOfflineAssemblies, withOfflineRequestTimeout } from './offline-assembly';
import { forgetAssemblyPushBinding } from './pwa-assembly-push';
import { readAssemblyLabel, readOfflinePartLabel } from './offline-label';
import { offlineAssemblerIdentity, restoreOfflineAssembler, useOfflineAssemblyAccess } from './offline-session';
import { PwaHelp } from './PwaHelp';
import { Brand } from './ProjectList';
import { Workspace, loadModelView } from './Workspace';
import type { WorkspaceTab } from './Workspace';
import type { ChatSubmission, FailedTurn, Project, Session, UnconfirmedSend } from './types';

type Theme = ReturnType<typeof usePeroAppearance>['theme'];
type CompactAccountMenu = {
  theme: Theme;
  onTheme: (theme: Theme) => void;
  helpOpen: boolean;
  onHelp: () => void;
  accountBusy: boolean;
  onSignOut: () => void;
};
type MobilePane = 'workspace' | 'chat';
type ShellMode = 'home' | 'cad' | 'planner' | 'assemblers';
type Route = { project?: string; cad?: string; planner?: string; assemblers?: boolean; approval3d?: boolean;
  assignment?: string; revision?: string; label?: string; part?: string; sketch?: string; sketchProject?: string; help?: boolean };
type Recovery = { send?: UnconfirmedSend; retry?: FailedTurn };
const ApprovalSketches = lazy(() => import('./ApprovalSketches').then(module => ({ default: module.ApprovalSketches })));
const Approval3d = lazy(() => import('./Approval3d'));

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
const themeCheck = <Check size={14} aria-hidden="true" />;

function themeItems(theme: Theme, onTheme: (theme: Theme) => void) {
  return <Menu.RadioGroup value={theme}>
    {themes.map(({ id, name, icon: ModeIcon }) => <Menu.RadioItem key={id} value={id} closeMenuOnClick
      onChange={() => onTheme(id)} rightSection={<ModeIcon size={15} aria-hidden="true" />}>{name}</Menu.RadioItem>)}
  </Menu.RadioGroup>;
}

function followShellLink(event: MouseEvent, navigate: () => void) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate();
}

const shellLinks = [
  { id: 'home', title: 'Главная', label: 'Главная', href: '/', icon: Home },
  { id: 'cad', title: 'Просмотр', label: 'Просмотр', href: '/?cad=list', icon: Box },
  { id: 'planner', title: 'Конструктор', label: 'Конструктор', href: '/?planner=list', icon: Ruler },
  { id: 'assemblers', title: 'Сборщики', label: 'Сборщики', href: '/?assemblers=1', icon: Users },
] as const;

const mobilePanes = [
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
  if (params.get('approval3d') === '1') return { approval3d: true };
  const project = params.get('project') || undefined;
  if (project) return { project, revision };
  return params.get('archive') === '1' ? { cad: 'list' } : {};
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

  return <div className="pero-shell-account">
    {onHelp && <ActionIcon component="a" href="/?help=1" size={44} variant="default" className="pwa-help-header-link"
      title="Справка и установка" aria-label="Справка и установка"
      onClick={event => followShellLink(event, onHelp)}><CircleHelp size={18} aria-hidden="true" /></ActionIcon>}
    <Menu position="bottom-end" width={180} offset={8} shadow="md" radius="md" checkIcon={themeCheck}>
      <Menu.Target>
        <ActionIcon type="button" size={42} variant="default" title="Тема оформления" aria-label="Тема оформления"><Icon size={18} aria-hidden="true" /></ActionIcon>
      </Menu.Target>
      <Menu.Dropdown className="pero-theme-menu" aria-label="Тема оформления">
        {themeItems(theme, onTheme)}
      </Menu.Dropdown>
    </Menu>
    {showAccount && <Button type="button" variant={authenticated ? 'default' : 'filled'} className="pero-account-button"
      aria-label={label} disabled={accountBusy} onClick={authenticated ? onSignOut : onSignIn}
      leftSection={authenticated ? <LogOut size={16} aria-hidden="true" /> : <LogIn size={16} aria-hidden="true" />}>{label}</Button>}
  </div>;
}

export function ShellNavigation({ current, master, sysadmin, compact, account, onNavigate }: {
  current?: ShellMode;
  master: boolean;
  sysadmin: boolean;
  compact: boolean;
  account?: CompactAccountMenu;
  onNavigate: (mode: ShellMode) => void;
}) {
  const [returnMenuFocus, setReturnMenuFocus] = useState(true);
  const links = shellLinks.filter(({ id }) => id !== 'assemblers' || master);
  if (compact) return <Menu position="bottom-end" width={account ? 240 : 220} offset={8} shadow="md" radius="md"
    checkIcon={account ? themeCheck : undefined} returnFocus={returnMenuFocus} onOpen={() => setReturnMenuFocus(true)}>
    <Menu.Target>
      {account ? <Button type="button" variant="default" size="sm" className="pero-model-menu-trigger" aria-label="Меню PERO CAD"
        leftSection={<MenuIcon size={18} aria-hidden="true" />}>Меню</Button> :
        <ActionIcon type="button" size={44} variant="default" className="pero-model-menu-trigger"
          aria-label="Меню PERO CAD" title="Меню PERO CAD"><MenuIcon size={18} aria-hidden="true" /></ActionIcon>}
    </Menu.Target>
    <Menu.Dropdown className="pero-shell-menu" data-mobile-menu={account ? true : undefined} aria-label="Основная навигация">
      {links.map(({ id, title, href, icon: Icon }) => {
        const icon = <Icon size={16} aria-hidden="true" />;
        if (!sysadmin && id === 'planner') return <Menu.Item key={id} disabled leftSection={icon}>
          Конструктор в разработке
        </Menu.Item>;
        return <Menu.Item key={id} component="a" href={href} leftSection={icon} aria-label={title}
          aria-current={current === id ? 'page' : undefined}
          aria-describedby={id === 'planner' ? 'planner-nav-status' : undefined}
          onClick={event => followShellLink(event, () => onNavigate(id))}>
          {title}{id === 'planner' && <Text component="span" id="planner-nav-status" size="xs" c="dimmed" display="block">
            В разработке
          </Text>}
        </Menu.Item>;
      })}
      {account && <>
        <Menu.Divider />
        <Menu.Label>Тема оформления</Menu.Label>
        {themeItems(account.theme, account.onTheme)}
        <Menu.Divider />
        <Menu.Item component="a" href="/?help=1" aria-current={account.helpOpen ? 'page' : undefined}
          leftSection={<CircleHelp size={16} aria-hidden="true" />} onClick={event => followShellLink(event, () => {
            if (account.helpOpen) return;
            setReturnMenuFocus(false);
            account.onHelp();
          })}>
          Справка и установка
        </Menu.Item>
        <Menu.Item type="button" disabled={account.accountBusy} leftSection={<LogOut size={16} aria-hidden="true" />}
          onClick={account.onSignOut}>Выйти</Menu.Item>
      </>}
    </Menu.Dropdown>
  </Menu>;
  return <nav className="pero-shell-nav" aria-label="Основная навигация">
    {links.map(({ id, title, label, href, icon: Icon }) => {
      if (!sysadmin && id === 'planner') return <NavLink key={id} component="button" type="button" disabled aria-disabled="true" tabIndex={-1} className="pero-shell-link"
        aria-label="Конструктор в разработке" leftSection={<Icon size={16} aria-hidden="true" />}
        label={<><span className="pero-shell-link-full">Конструктор в разработке</span>
          <span className="pero-shell-link-compact">Конструктор<span className="pero-shell-link-status">В разработке</span></span></>} />;
      return <NavLink key={id} href={href} className="pero-shell-link"
        aria-label={title} aria-describedby={id === 'planner' ? 'planner-nav-status' : undefined}
        aria-current={current === id ? 'page' : undefined} active={current === id}
        leftSection={<Icon size={16} aria-hidden="true" />}
        label={<><span className="pero-shell-link-full">{title}</span><span className="pero-shell-link-compact">{label}</span>
          {id === 'planner' && <span className="pero-shell-link-status" id="planner-nav-status">В разработке</span>}</>}
        onClick={event => followShellLink(event, () => onNavigate(id))} />;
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
  const [project, setProject] = useState<Project>();
  const [route, setRoute] = useState<Route>(readRoute);
  const routeRef = useRef(route);
  const selectionVersion = useRef(0);
  const current = useRef<Project | undefined>(undefined);
  const recovery = useRef(new Map<string, Recovery>());
  const [recoveries, setRecoveries] = useState(() => new Map<string, Recovery>());
  const [restoredProject, setRestoredProject] = useState<string>();
  const mutations = useRef(new Set<string>());
  const workPoll = useRef<{ projectId: string; turnId?: string; refresh: () => void } | undefined>(undefined);
  const [tab, setTab] = useState<WorkspaceTab>('model');
  const [mobilePane, setMobilePane] = useState<MobilePane>('workspace');
  const [starting, setStarting] = useState(true);
  const [loadingProject, setLoadingProject] = useState<string>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [signInOpen, setSignInOpen] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [passwordChanged, setPasswordChanged] = useState(false);
  const changingAccount = useRef(false);
  const sessionVersion = useRef(0);
  const deniedOfflineLabels = useRef<{ accountKey?: string; keys: Set<string> }>({ keys: new Set() });
  const accountBusy = starting || switchingAccount;
  const confirming = confirmationToken !== undefined;
  const master = session?.role === 'master';
  const signedIn = !!session?.authenticated && !session.demoSession;
  const assembler = session?.role === 'assembler' && signedIn;
  const offlineIdentity = offlineAssemblerIdentity(session);
  const sysadmin = signedIn && session?.role === 'sysadmin';
  const legacyRequested = !!route.project;
  const legacyOpen = legacyRequested && !master && !assembler && !confirming;
  const active = legacyOpen && project?.id === route.project ? project : undefined;
  const revision = active?.revisions.find(item => item.id === route.revision) ??
    active?.revisions.find(item => item.id === active.activeRevisionId) ?? active?.revisions[0];
  const readOnly = !sysadmin;
  const activeRecovery = active ? recoveries.get(active.id) : undefined;
  const cadOpen = route.cad !== undefined || route.planner !== undefined || route.sketch !== undefined || route.approval3d;
  const assignmentOpen = route.assignment !== undefined;
  const labelOpen = route.label !== undefined;
  const helpOpen = route.help === true;
  const homeOpen = !cadOpen && !legacyRequested && !route.assemblers && !assignmentOpen && !labelOpen && !helpOpen;
  const teamLogin = !starting && !assembler && (cadOpen || route.assemblers || assignmentOpen || labelOpen ? !signedIn :
    legacyOpen && !session?.authenticated);
  const compactHeader = confirming || assembler || starting && !session;
  const compactWorkspace = useCompactWorkspace();
  const narrowNavigation = useMediaQuery('(max-width: 60em)', undefined, { getInitialValueInEffect: false });
  const mobileMenu = !compactHeader && compactWorkspace && signedIn && (master || sysadmin || route.approval3d === true);
  const compactModelHeader = !mobileMenu && !compactHeader && narrowNavigation && signedIn && (master || sysadmin) &&
    route.cad !== undefined && route.cad !== 'list';

  const selectRoute = useCallback((next: Route) => {
    if (routeRef.current.project !== next.project) selectionVersion.current++;
    routeRef.current = next;
    setRoute(next);
  }, []);

  const navigate = useCallback((next: Route, replace = false) => {
    const location = new URL(window.location.href);
    location.searchParams.delete('archive');
    if (next.project) location.searchParams.set('project', next.project);
    else location.searchParams.delete('project');
    if (next.cad) location.searchParams.set('cad', next.cad);
    else location.searchParams.delete('cad');
    if (next.planner) location.searchParams.set('planner', next.planner);
    else location.searchParams.delete('planner');
    if (next.assemblers) location.searchParams.set('assemblers', '1');
    else location.searchParams.delete('assemblers');
    if (next.approval3d) location.searchParams.set('approval3d', '1');
    else location.searchParams.delete('approval3d');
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
    selectRoute(next);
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
    if (routeRef.current.project !== next.id) return;
    if (previous?.id === next.id) {
      const revisions = new Map(previous.revisions.map(item => [item.id, item]));
      next = { ...next, revisions: next.revisions.map(item => revisions.get(item.id) ?? item) };
    }
    current.current = next;
    setProject(next);
  }, [updateRecovery]);

  const failRead = useCallback((failure: unknown, clearOffline = true) => {
    if (failure instanceof ApiError && failure.status === 401) {
      sessionVersion.current++;
      setSession(previous => ({ authenticated: false, demoAvailable: !!previous?.demoAvailable, registrationAvailable: previous?.registrationAvailable }));
      setOfflineAssemblyActive(false);
      if (clearOffline) void setOfflineIdentity(undefined).catch(() => undefined);
      current.current = undefined;
      setProject(undefined);
      resetRecovery();
    }
    setError(errorText(failure));
  }, [resetRecovery]);
  const failAssemblerLabel = useCallback((failure: ApiError) => failRead(failure, false), [failRead]);

  const offlineAccessDenied = useCallback((failure: ApiError) => {
    if (!changingAccount.current) failRead(new ApiError(401, failure.message));
  }, [failRead]);
  const offlineAssemblies = useOfflineAssemblies(offlineIdentity?.key,
    !offlineAssemblyActive && !starting && !switchingAccount, offlineAccessDenied);
  const assemblyAccess = useOfflineAssemblyAccess(offlineIdentity?.key);
  const loadOfflineLabel = useCallback((key: string, signal: AbortSignal) =>
    readOfflinePartLabel(key, offlineIdentity?.key, window.location.origin, signal, assemblyAccess.mayRead),
  [offlineIdentity?.key, assemblyAccess.mayRead]);
  const loadAssemblerLabel = useCallback((key: string, signal: AbortSignal) => {
    const accountKey = offlineIdentity?.key;
    if (!accountKey) throw new ApiError(403, 'Сеанс сборщика недоступен.');
    if (deniedOfflineLabels.current.accountKey !== accountKey) {
      deniedOfflineLabels.current = { accountKey, keys: new Set() };
    }
    return readAssemblyLabel(key, signal, { accountKey, offline: offlineAssemblyActive, denied: deniedOfflineLabels.current.keys, loadSaved: loadOfflineLabel });
  }, [offlineAssemblyActive, offlineIdentity?.key, loadOfflineLabel]);
  const canShowSavedLabel = useCallback(({ assignmentId, projectId, revisionId }: CadLabelLookup) =>
    assignmentId !== undefined && assemblyAccess.mayRead(assignmentId, revisionId) &&
      offlineAssemblies.packages.some(({ manifest: { assignment } }) =>
        assignment.id === assignmentId && assignment.projectId === projectId && assignment.revision.id === revisionId),
  [assemblyAccess.mayRead, offlineAssemblies.packages]);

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
    const hasArchiveParameter = () => new URLSearchParams(window.location.search).has('archive');
    const pop = () => {
      setSignInOpen(false);
      const next = readRoute();
      if (hasArchiveParameter()) navigate(next, true);
      else selectRoute(next);
    };
    if (hasArchiveParameter()) pop();
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [navigate, selectRoute]);

  useEffect(() => {
    if (!starting) return;
    const abort = new AbortController();
    const account = sessionVersion.current;
    const currentAccount = () => !abort.signal.aborted && account === sessionVersion.current;
    async function initialize() {
      try {
        const found = await withOfflineRequestTimeout(abort.signal, api.session, 10_000);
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
    window.addEventListener('offline', disconnected);
    return () => window.removeEventListener('offline', disconnected);
  }, [session]);

  useEffect(() => {
    if (!offlineAssemblyActive) return;
    const retryVisible = () => {
      if (navigator.onLine && !document.hidden && !changingAccount.current) setStarting(true);
    };
    window.addEventListener('online', retryVisible);
    window.addEventListener('focus', retryVisible);
    document.addEventListener('visibilitychange', retryVisible);
    const interval = window.setInterval(retryVisible, 45_000);
    return () => {
      window.removeEventListener('online', retryVisible);
      window.removeEventListener('focus', retryVisible);
      document.removeEventListener('visibilitychange', retryVisible);
      window.clearInterval(interval);
    };
  }, [offlineAssemblyActive]);

  // Загружаем код просмотра одновременно с данными проекта при открытии 3D.
  useEffect(() => {
    if (legacyOpen && session?.authenticated && tab === 'model') void loadModelView().catch(() => {});
  }, [legacyOpen, route.project, session?.authenticated, tab]);

  useEffect(() => {
    if (!legacyOpen || !route.project || !session?.authenticated) return;
    const id = route.project;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    setLoadingProject(id);
    api.project(id, abort.signal).then(({ project: found }) => {
      if (stillSelected()) storeProject(found);
    }).catch(failure => { if (stillSelected()) failRead(failure); })
      .finally(() => { if (stillSelected()) setLoadingProject(undefined); });
    return () => abort.abort();
  }, [legacyOpen, route.project, session, reload, storeProject, failRead, projectRead]);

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

  // Панель материалов сообщает о готовности редакции после локальной правки отделки.
  useEffect(() => {
    const id = route.project;
    if (!legacyOpen || !id || !session?.authenticated) return;
    const abort = new AbortController();
    const stillSelected = projectRead(id, abort.signal);
    const refresh = () => {
      api.project(id, abort.signal).then(({ project: found }) => {
        if (stillSelected()) storeProject(found);
      }).catch(() => {});
    };
    window.addEventListener('pero-project-refresh', refresh);
    return () => {
      abort.abort();
      window.removeEventListener('pero-project-refresh', refresh);
    };
  }, [legacyOpen, route.project, session?.authenticated, storeProject, projectRead]);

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

  function openSignIn() {
    if (!accountBusy) setSignInOpen(true);
  }

  function openEntry(next: Route) {
    setSignInOpen(false);
    setError('');
    navigate(next);
  }

  function goHome() { openEntry({}); }
  function openHelp() { openEntry({ help: true }); }

  function openCad(mode: 'cad' | 'planner') {
    if (!switchingAccount && !assembler && (sysadmin || mode === 'cad')) openEntry({ [mode]: 'list' });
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
      else if (demoId && demoId === routeRef.current.project) navigate({ cad: 'list' }, true);
      setPasswordChanged(false);
      setSignInOpen(false);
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
      setSignInOpen(true);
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
  const shellMode: ShellMode | undefined = helpOpen || legacyRequested || route.approval3d ? undefined : route.planner ? 'planner'
    : route.cad || route.sketch ? 'cad' : route.assemblers ? 'assemblers' : 'home';
  function navigateShell(mode: ShellMode) {
    if (switchingAccount || assembler) return;
    if (mode === 'home') goHome();
    else if (mode === 'assemblers') {
      if (master) openEntry({ assemblers: true });
    } else openCad(mode);
  }

  function closeConfirmation(signInAfter: boolean) {
    onCloseConfirmation();
    setError('');
    navigate({}, true);
    setSignInOpen(signInAfter);
  }

  const authForm = <AuthForm busy={accountBusy} registrationAvailable={!!session?.registrationAvailable}
    passwordChanged={passwordChanged} onSignIn={signIn} />;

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
  const popup = !confirming && !assembler && !teamLogin && signInOpen &&
    <Dialog title="Вход в PERO" onClose={() => {
      if (!switchingAccount) setSignInOpen(false);
    }}>{authForm}</Dialog>;

  let content: ReactNode;
  if (helpOpen && !confirming) {
    content = <PwaHelp onHome={goHome} />;
  } else if (starting && !session) {
    content = <main className="pero-access-layout" aria-busy="true"><div className="pero-access-loading" role="status">
      <Loader size="sm" /><Text size="sm">Загрузка…</Text>
    </div></main>;
  } else if (route.label !== undefined && signedIn && !confirming && !session?.mustChangePassword) {
    content = <CadLabelPage key={`${offlineIdentity?.key ?? ''}/${route.label}`} labelKey={route.label} onHome={goHome}
      onExpired={offlineIdentity?.key ? failAssemblerLabel : failRead}
      loadLabel={offlineIdentity?.key ? loadAssemblerLabel : undefined}
      canShowCached={offlineIdentity?.key ? canShowSavedLabel : undefined}
      onOpen={result => {
        const part = result.label.kind === 'part' ? result.label.partId : undefined;
        navigate({ ...(result.assignmentId ? { assignment: result.assignmentId } : { cad: result.projectId }),
          revision: result.revisionId, part });
      }} />;
  } else if (assembler) {
    content = session?.mustChangePassword
      ? <ChangeTemporaryPassword busy={accountBusy} onChangePassword={changeTemporaryPassword} />
      : <AssemblerWorkspace key={offlineIdentity?.key} assignmentId={route.assignment} dark={dark} trackRequest={assemblyRequest} onExpired={failRead}
        expectedRevisionId={route.revision} focusPartId={route.part}
        offline={{ active: offlineAssemblyActive, ...offlineAssemblies }} feedbackAccountKey={offlineIdentity?.key} access={assemblyAccess}
        onAssignment={id => navigate({ assignment: id })} onAssignments={goHome} />;
  } else if (confirming) {
    content = <ConfirmEmail key={confirmationToken} token={confirmationToken}
      onHome={() => closeConfirmation(false)} onSignIn={() => closeConfirmation(true)} />;
  } else if (homeOpen) {
    content = <CadHome onMode={openCad} onHelp={openHelp} plannerDisabled={!sysadmin}
      onApproval3d={signedIn ? () => openEntry({ approval3d: true }) : undefined} />;
  } else if (teamLogin) {
    content = <main className="pero-access-layout">
      <Card component="section" className="pero-access-card" withBorder aria-label="Вход в PERO">
        <Title order={1}>Вход для сотрудников</Title>
        <Text size="sm" className="pero-access-context">
          {labelOpen ? 'Открыть бирку' : assignmentOpen ? 'Просмотр назначения' : route.sketch ? 'Эскизы согласования'
            : route.cad ? 'Загрузить модель' : route.planner ? 'Создать проект'
            : route.assemblers ? 'Сборщики' : route.approval3d ? 'Мебель по фото' : 'Открыть проект'}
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
  } else if (master && legacyRequested) {
    content = <AccessDenied title="Проект недоступен" onHome={goHome} />;
  } else if (route.planner) {
    content = <CadPlanner projectId={route.planner === 'list' ? undefined : route.planner}
      account={null} dark={dark} onExpired={failRead} onHome={goHome}
      trackReviewRequest={trackOwnerReviewRequest}
      onLibrary={() => navigate({ planner: 'list' })} onProject={id => navigate({ planner: id })} />;
  } else if (route.approval3d && signedIn) {
    content = <Suspense fallback={<div className="pero-access-loading" role="status"><Loader size="sm" />Загружаем проекты…</div>}>
      <Approval3d key={session?.organization?.id} onExpired={failRead} />
    </Suspense>;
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
  } else if (legacyOpen && session?.authenticated) {
    content = <div className="app-shell pero-legacy-project-shell" data-mobile={mobilePane}>
      <nav className="mobile-nav pero-mobile-panes" aria-label="Панели проекта">
        {mobilePanes.map(({ id, name, icon: Icon }) => <NavLink component="button" key={id} type="button" className="pero-pane-link"
          active={mobilePane === id} aria-pressed={mobilePane === id} label={name} leftSection={<Icon size={16} aria-hidden="true" />}
          onClick={() => setMobilePane(id)} />)}
      </nav>
      <div className="app-content">
        <Workspace project={active} revision={revision} tab={tab} dark={dark} loading={starting || loadingProject === route.project} readOnly={readOnly} onTab={setTab}
          onRevision={selectedRevision} onChangeMaterial={changeMaterial} />
        <Chat key={active?.id ?? 'empty'} project={active} revision={revision} readOnly={readOnly}
          accountBusy={accountBusy || (!!active && !readOnly && restoredProject !== active.id)}
          onSignIn={signedIn ? undefined : openSignIn}
          unconfirmed={activeRecovery?.send} reconnecting={activeRecovery?.retry} onRestoreDraft={restoreDraft}
          onSend={send} onRetry={retry} onWorkDone={refreshCompletedTurn} onSelectRevision={selectedRevision}
          onRevision={id => { selectedRevision(id); setTab('model'); setMobilePane('workspace'); }} />
      </div>
    </div>;
  } else {
    content = <AccessDenied title="Проект недоступен" onHome={goHome} />;
  }

  const showAccount = assembler || !compactHeader && (homeOpen || !teamLogin && (!starting || !!session));
  const headerHeight = mobileMenu ? 52 : { base: compactHeader || compactModelHeader ? 52 : 104, sm: 64 };
  const onSignOut = () => { void signOut(); };
  return <AppShell mode="static" header={{ height: headerHeight }}
    className="pero-shell" transitionDuration={0}>
    <AppShell.Header className="pero-shell-header" data-compact={compactHeader || undefined}
      data-compact-model={compactModelHeader || undefined} data-mobile-menu={mobileMenu || undefined}>
      <Brand />
      {!compactHeader && <ShellNavigation current={shellMode} master={master} sysadmin={sysadmin} compact={mobileMenu || compactModelHeader}
        account={mobileMenu ? { theme, onTheme: setTheme, helpOpen, onHelp: openHelp, accountBusy, onSignOut } : undefined}
        onNavigate={navigateShell} />}
      {!mobileMenu && <AccountControls authenticated={signedIn} accountBusy={accountBusy} showAccount={showAccount} theme={theme} onTheme={setTheme}
        onHelp={!helpOpen && (!homeOpen || compactHeader) ? openHelp : undefined}
        onSignIn={openSignIn} onSignOut={onSignOut} />}
    </AppShell.Header>
    <AppShell.Section className="pero-shell-body">{!confirming && !helpOpen && notice}{content}</AppShell.Section>
    {popup}
  </AppShell>;
}
