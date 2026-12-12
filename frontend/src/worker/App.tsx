import { useCallback, useRef, useState } from "react";
import { useSession } from "./hooks/useSession";
import { useHealth } from "./hooks/useHealth";
import { emptyComposer, type ComposerState } from "./hooks/useComposer";
import { latestHistory, useHistoryView } from "./hooks/useMessages";
import { useTheme } from "../hooks/useTheme";
import { useRouting } from "../hooks/useRouting";
import { Messages } from "./Messages";
import { SendMessage } from "./SendMessage";
import { Targets } from "./Targets";
import { Connection } from "./Connection";
import { Login } from "./components/Login";
import { ThemePicker } from "../components/ThemePicker";
import { HeraldMark, Icon } from "../components/Icon";
import { Feedback } from "../components/Feedback";

type View = "messages" | "send" | "targets" | "connection";
const destinations = [
  { view: "messages", label: "Messages", icon: "inbox" },
  { view: "send", label: "Send message", icon: "send" },
  { view: "targets", label: "Targets", icon: "target" },
  { view: "connection", label: "Connection", icon: "connection" },
] as const;

interface WorkspaceProps {
  readonly session: ReturnType<typeof useSession>;
}

function Workspace({ session }: WorkspaceProps) {
  const routing = useRouting(session.token, session.report);
  const health = useHealth();
  // Drafts and history position survive moving between views until disconnect.
  const [composer, setComposer] = useState<ComposerState>(emptyComposer);
  const { history, setHistory, onTargetMissing, reconcileTargets } = useHistoryView();
  const [location, setLocation] = useState<{ view: View; version: number }>({ view: "messages", version: 0 });
  const currentVersion = useRef(0);

  const { reloadTargets } = session;
  const refreshTargets = useCallback((signal?: AbortSignal) =>
    reconcileTargets(reloadTargets(signal)), [reconcileTargets, reloadTargets]);
  const refreshResources = () => void reconcileTargets(session.reloadResources());

  const { view, version } = location;
  const navigate = (next: View, receipt: string | null = null) => {
    if (view === next || currentVersion.current !== version) return;
    const nextVersion = ++currentVersion.current;
    // A new receipt opens on the latest history, not on a filtered or older page.
    if (receipt) setHistory({ ...latestHistory, selectedId: receipt, detailOpen: true, focusDetail: true });
    // Returning to a kept receipt focuses the page heading once, not the detail again.
    else if (next === "messages") setHistory((previous) => ({ ...previous, focusDetail: false }));
    setLocation({ view: next, version: nextVersion });
    window.scrollTo({ top: 0 });
    if (!receipt) {
      requestAnimationFrame(() => {
        if (currentVersion.current === nextVersion) {
          document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
        }
      });
    }
  };
  return (
    <>
      <nav className="main-navigation" aria-label="Main navigation">
        {destinations.map((item) => (
          <button
            key={item.view}
            aria-current={view === item.view ? "page" : undefined}
            onClick={() => navigate(item.view)}
          >
            <Icon name={item.icon} />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="work-sheet">
        {session.resourceError && (
          <Feedback tone="error" onRetry={refreshResources}>
            Couldn’t load targets or connection settings.{" "}
            {session.resourceError}
          </Feedback>
        )}
        {view === "messages" ? (
          <Messages
            token={session.token}
            report={session.report}
            targets={session.targets}
            reloadTargets={refreshTargets}
            onTargetMissing={onTargetMissing}
            routing={routing}
            health={health}
            view={history}
            setView={setHistory}
            onCompose={() => navigate("send")}
          />
        ) : view === "send" ? (
          <SendMessage
            token={session.token}
            targets={session.targets}
            draft={composer}
            setDraft={setComposer}
            reloadTargets={refreshTargets}
            loading={session.resourcesLoading}
            report={session.report}
            onTargets={() => navigate("targets")}
            onStored={(id) => navigate("messages", id)}
          />
        ) : view === "targets" ? (
          <Targets
            routing={routing}
            token={session.token}
            targets={session.targets}
            reload={refreshTargets}
            onTargetMissing={onTargetMissing}
            report={session.report}
            loading={session.resourcesLoading}
            onRefresh={refreshResources}
          />
        ) : (
          <Connection
            token={session.token}
            settings={session.settings}
            health={health}
            report={session.report}
            onDisconnect={session.disconnect}
          />
        )}
      </div>
    </>
  );
}

export function App() {
  const session = useSession();
  const theme = useTheme();
  return (
    <div className={session.authenticated ? "app-shell" : "auth-shell"}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <div className="brand">
        <HeraldMark />
        <span>
          Herald<small>Notification ledger</small>
        </span>
      </div>
      <header className="workspace-topbar">
        <span className="workspace-context">
          Single-user workspace <span>/</span> Receive. Store. Forward.
        </span>
        <div className="topbar-actions">
          <ThemePicker value={theme.preference} onChange={theme.choose} />
          {session.authenticated && (
            <button
              className="ghost disconnect"
              aria-label="Disconnect"
              onClick={session.disconnect}
            >
              <Icon name="logout" />
              <span>Disconnect</span>
            </button>
          )}
        </div>
      </header>
      {session.authenticated ? (
        <Workspace session={session} />
      ) : (
        <Login
          checking={session.checking}
          error={session.error}
          onConnect={session.connect}
        />
      )}
      {session.authenticated && (
        <div className="sidebar-foot">
          <span className="small">Single-user · Durable delivery</span>
          <p>Receive. Store. Forward.</p>
        </div>
      )}
    </div>
  );
}
