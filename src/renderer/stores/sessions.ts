import { create } from 'zustand';
import type {
  AuthPromptRequest,
  HostKeyPromptRequest,
  SessionProtocol,
  SessionStatus,
  SshTargetInput,
} from '@shared/types.js';
import type { Host, SerialConfig } from '@shared/config.js';
import { useConfig } from './config.js';
import { viewAfterLastSession, type SidebarSection } from './pane.js';
import { useTransfers } from './transfers.js';
import { terminals } from '@renderer/terminals/registry.js';

export type { SidebarSection };

export interface SessionTab {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
  status: SessionStatus;
  protocol: SessionProtocol;
  detail?: string;
  negotiationSummary?: string;
  /** Set once main has the log file open — drives the status bar indicator. */
  logPath?: string;
  /**
   * Whether this session is recording. Starts from the host's setting and follows the
   * toolbar toggle from there; the saved host is not changed by toggling it.
   */
  logging: boolean;
}

interface SessionState {
  tabs: SessionTab[];
  activeId: string | null;
  section: SidebarSection;
  hostKeyPrompt: HostKeyPromptRequest | null;
  authPrompts: Record<string, AuthPromptRequest | undefined>;

  setSection: (section: SidebarSection) => void;
  /**
   * Selects an entry in the left-hand column and shows its screen. One action rather
   * than two, because the selection and the pane have to agree — a card on Home that
   * moved only the pane left the column pointing somewhere the user was not, and the
   * selection is what closing the last session now returns to.
   */
  openSection: (section: SidebarSection) => void;
  connect: (target: SshTargetInput) => Promise<void>;
  connectTelnet: (target: { name: string; address: string; port: number }) => Promise<void>;
  connectSerial: (name: string, config: SerialConfig) => Promise<void>;
  connectHost: (host: Host) => Promise<void>;
  /** Opens a shell on this computer in a new tab. */
  connectLocal: () => Promise<void>;
  /**
   * Dials the tab's target again in place. The tab, its terminal and its scrollback are
   * kept — main reuses the session id — so this is both "the link dropped, try again"
   * and "this session is wedged, redial it".
   */
  reconnect: (sessionId: string, options?: { background?: boolean }) => Promise<void>;
  /** Whether the find bar is open over the active session. */
  findOpen: boolean;
  setFindOpen: (open: boolean) => void;
  sendBreak: (sessionId: string) => Promise<void>;
  /** Starts or stops logging for one session. Returns the state it ended up in. */
  setLogging: (sessionId: string, logging: boolean) => Promise<boolean>;
  connectError: string | null;
  clearConnectError: () => void;
  setActive: (id: string) => void;
  closeTab: (id: string) => void;
  applyStatus: (
    id: string,
    status: SessionStatus,
    detail?: string,
    summary?: string,
    logPath?: string,
  ) => void;
  applyLogging: (sessionId: string, logging: boolean, logPath: string | null) => void;
  setHostKeyPrompt: (request: HostKeyPromptRequest | null) => void;
  setAuthPrompt: (sessionId: string, request: AuthPromptRequest | null) => void;
}

/**
 * Who a tab says it is connected as. A saved credential is sent to main as an id alone,
 * so its username is looked up from the configuration the renderer already has — the
 * name is not a secret, and only the password ever needed keeping out of here.
 */
function usernameFor(target: SshTargetInput): string {
  const auth = target.auth;
  if (auth.kind !== 'saved') return auth.username;
  const saved = useConfig
    .getState()
    .snapshot.credentials.credentials.find((entry) => entry.id === auth.credentialId);
  return saved?.username ?? '';
}

export const useSessions = create<SessionState>((set, get) => ({
  tabs: [],
  activeId: null,
  section: 'home',
  hostKeyPrompt: null,
  authPrompts: {},
  connectError: null,
  findOpen: false,
  setFindOpen: (findOpen) => set({ findOpen }),

  setSection: (section) => set({ section }),

  openSection: (section) => {
    set({ section });
    useConfig.getState().setView({ kind: section });
  },
  clearConnectError: () => set({ connectError: null }),

  connectTelnet: async (target) => {
    try {
      const { sessionId, logging } = await window.ns3h.session.openTelnet(target);
      useConfig.getState().setView({ kind: 'sessions' });
      set((state) => ({
        connectError: null,
        tabs: [
          ...state.tabs,
          {
            id: sessionId,
            name: target.name || target.address,
            address: target.address,
            port: target.port,
            username: '',
            status: 'connecting',
            protocol: 'telnet',
            logging,
          },
        ],
        activeId: sessionId,
      }));
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  connectLocal: async () => {
    try {
      const { sessionId, logging } = await window.ns3h.session.openLocal();
      useConfig.getState().setView({ kind: 'sessions' });
      set((state) => ({
        connectError: null,
        tabs: [
          ...state.tabs,
          {
            id: sessionId,
            name: 'Terminal',
            address: 'localhost',
            port: 0,
            username: '',
            status: 'connecting',
            protocol: 'local',
            logging,
          },
        ],
        activeId: sessionId,
      }));
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  connectSerial: async (name, config) => {
    try {
      const { sessionId, logging } = await window.ns3h.session.openSerial(name, config);
      useConfig.getState().setView({ kind: 'sessions' });
      set((state) => ({
        connectError: null,
        tabs: [
          ...state.tabs,
          {
            id: sessionId,
            name: name || config.path,
            address: config.path,
            port: config.baudRate,
            username: '',
            status: 'connecting',
            protocol: 'serial',
            logging,
          },
        ],
        activeId: sessionId,
      }));
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  reconnect: async (sessionId, options) => {
    if (!get().tabs.some((tab) => tab.id === sessionId)) return;

    // Put back to how the tab looked when it was first opened, before main answers: the
    // status bar must not still claim the old connection, and clearing the negotiation
    // summary is what lets the new one announce itself in the terminal.
    set((state) => ({
      connectError: null,
      // An automatic retry leaves the user on whichever tab they are looking at.
      activeId: options?.background ? state.activeId : sessionId,
      tabs: state.tabs.map((tab) =>
        tab.id === sessionId
          ? {
              ...tab,
              status: 'connecting',
              detail: undefined,
              negotiationSummary: undefined,
              logPath: undefined,
            }
          : tab,
      ),
    }));

    try {
      await window.ns3h.session.reconnect(sessionId);
      // The connection underneath is a new one, and it starts at the protocol default of
      // 80x24. Nothing on screen changed, so the terminal would never mention its size
      // again on its own — and the device would draw recalled lines to the wrong width.
      terminals.invalidateSize(sessionId);
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  sendBreak: async (sessionId) => {
    try {
      await window.ns3h.session.sendBreak(sessionId);
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  connectHost: async (host) => {
    try {
      const { sessionId, logging } = await window.ns3h.session.openHost(host.id);
      useConfig.getState().setView({ kind: 'sessions' });
      // Counted once the session exists, so a host that cannot be opened does not climb
      // the sidebar for being tried repeatedly.
      useConfig.getState().recordConnection(host.id);
      set((state) => ({
        connectError: null,
        tabs: [
          ...state.tabs,
          {
            id: sessionId,
            name: host.name,
            address: host.protocol === 'serial' ? (host.serial?.path ?? '') : (host.address ?? ''),
            port: host.protocol === 'serial' ? (host.serial?.baudRate ?? 9600) : (host.port ?? 22),
            username: '',
            status: 'connecting',
            protocol: host.protocol,
            logging,
          },
        ],
        activeId: sessionId,
      }));
    } catch (cause) {
      set({ connectError: (cause as Error).message });
    }
  },

  connect: async (target) => {
    // Read before the connection is made, so a tab always has a name to show: a saved
    // credential is resolved in main, and the username never comes back from there.
    const { sessionId, logging } = await window.ns3h.session.openSsh(target);
    useConfig.getState().setView({ kind: 'sessions' });
    set((state) => ({
      tabs: [
        ...state.tabs,
        {
          id: sessionId,
          name: target.name || target.address,
          address: target.address,
          port: target.port,
          username: usernameFor(target),
          status: 'connecting',
          protocol: 'ssh',
          logging,
        },
      ],
      activeId: sessionId,
    }));
  },

  setActive: (id) => set({ activeId: id }),

  closeTab: (id) => {
    void window.ns3h.session.close(id);
    // A transfer riding on this session goes with it: the channel is the session's, and
    // a tab pointing at a closed session is a dead end.
    useTransfers.getState().close(id);
    const { tabs, activeId } = get();
    const remaining = tabs.filter((tab) => tab.id !== id);
    set({
      tabs: remaining,
      activeId: activeId === id ? (remaining.at(-1)?.id ?? null) : activeId,
    });
    // The dock is not shown empty, so the pane goes back to whatever the left-hand
    // column is on — the screen this session was started from, not Home.
    if (remaining.length === 0) {
      const config = useConfig.getState();
      config.setView(viewAfterLastSession(config.view, get().section));
    }
  },

  applyStatus: (id, status, detail, summary, logPath) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === id
          ? {
              ...tab,
              status,
              detail,
              negotiationSummary: summary ?? tab.negotiationSummary,
              logPath: logPath ?? tab.logPath,
            }
          : tab,
      ),
    })),

  applyLogging: (sessionId, logging, logPath) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === sessionId ? { ...tab, logging, logPath: logPath ?? undefined } : tab,
      ),
    })),

  setLogging: async (sessionId, logging) => {
    // Optimistic, then corrected by what main reports: the round trip includes opening
    // a file, and a toggle that does not move until the disk answers reads as broken.
    get().applyLogging(sessionId, logging, null);
    try {
      const result = await window.ns3h.session.setLogging(sessionId, logging);
      get().applyLogging(sessionId, result.logging, result.logPath);
      if (result.reason) set({ connectError: result.reason });
      return result.logging;
    } catch (cause) {
      get().applyLogging(sessionId, !logging, null);
      set({ connectError: (cause as Error).message });
      return !logging;
    }
  },

  setHostKeyPrompt: (request) => set({ hostKeyPrompt: request }),

  setAuthPrompt: (sessionId, request) =>
    set((state) => ({
      authPrompts: { ...state.authPrompts, [sessionId]: request ?? undefined },
    })),
}));
