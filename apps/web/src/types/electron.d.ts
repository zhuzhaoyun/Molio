/**
 * TypeScript declarations for Electron APIs exposed via preload.
 *
 * These types describe the globals injected by @molio/desktop's preload script.
 * In a plain browser (dev mode), these globals are absent — components must
 * guard with `if (!window.updater) ...` / `if (!window.__electron__) ...`.
 */

interface UpdaterAPI {
  onStateChanged: (callback: (state: UpdaterState) => void) => () => void;
  onUpdateAvailable: (callback: (info: { version: string }) => void) => () => void;
  onDownloadProgress: (callback: (progress: { percent: number }) => void) => () => void;
  onUpdateDownloaded: (callback: (info: { version: string }) => void) => () => void;
  onUpdateError: (callback: (info: { message: string }) => void) => () => void;
  installUpdate: () => Promise<UpdaterState>;
  checkForUpdates: () => Promise<UpdaterState>;
  getState: () => Promise<UpdaterState>;
  getLogPath: () => Promise<string | null>;
}

export interface VoiceModelStatus {
  state: 'missing' | 'downloading' | 'paused' | 'ready' | 'failed';
  progress: number;
  bytes: number;
  total: number;
  error: 'network' | 'timeout' | 'space' | 'disk' | 'integrity' | null;
}

interface VoiceAPI {
  status: () => Promise<VoiceModelStatus>;
  onModelChanged: (callback: (status: VoiceModelStatus) => void) => () => void;
  download: () => Promise<void>;
  pauseDownload: () => Promise<void>;
  remove: () => Promise<void>;
  acquire: (id: string) => Promise<'ready' | 'busy' | 'missing'>;
  release: (id: string) => Promise<void>;
  transcribe: (id: string, audio: ArrayBuffer) => Promise<{text: string}>;
}

interface DesktopAPI {
  storage?: {
    cacheSize(): Promise<number>;
    clearCache(receiptId?: string): Promise<number>;
    showHistory(): Promise<void>;
  };
  moveDatabase?: () => Promise<void>;
  fileReview?: {
    onChanged?(listener: (vaultId: string) => void): () => void;
    preview(conversationId: string, raw: string): Promise<import('../components/FileReview').FilePreview>;
    decide(id: string, indexes: number[]): Promise<{id: string; count: number} | null>;
    restore(id: string): Promise<{id: string; count: number} | null>;
  };
  voice?: VoiceAPI;
  openKnowledgeConversation?: (context: {
    mode: 'ask' | 'build' | 'lint' | 'ingest';
    vaultId: string;
    vaultPath: string;
    filePath?: string;
    selectedText?: string;
    isDirectory?: boolean;
  }) => Promise<void>;
  platform: string;
  appInfo: { version: string; os: string };
  showDirectoryPicker: () => Promise<string | null>;
  /** Open a file picker filtered to .md files (skill SKILL.md import). */
  showSkillFilePicker: () => Promise<string | null>;
  /** Resolve a dragged-in File to an absolute local path ('' when unresolvable). */
  getPathForFile: (file: File) => string;
  openPath: (filePath: string) => Promise<string>;
  showItemInFolder: (filePath: string) => Promise<void>;
  renameFile: (oldPath: string, newPath: string) => Promise<string>;
  /** Subscribe to in-page navigation requests from molio:// (no full reload). */
  onNavigate: (callback: (payload: { vaultId: string | null; filePath: string }) => void) => () => void;
  /** Signal the renderer has mounted its onNavigate listener; main flushes any queued navigation. */
  notifyReady: () => void;
  /** Open a new Electron window loading the given SPA path (e.g. "/knowledge?vault=abc"). */
  openNewWindow: (url: string) => Promise<{ ok: boolean }>;
}

declare global {
  type UpdaterStatus =
    | 'idle'
    | 'checking'
    | 'up-to-date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error';

  interface UpdaterState {
    ok: true;
    status: UpdaterStatus;
    currentVersion: string;
    latestVersion: string;
    available: boolean;
    downloading: boolean;
    downloaded: boolean;
    percent: number;
    message: string | null;
    devMode: boolean;
  }

  interface Window {
    updater?: UpdaterAPI;
    __electron__?: DesktopAPI;
  }
}

export {};
