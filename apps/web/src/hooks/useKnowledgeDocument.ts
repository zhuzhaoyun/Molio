import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { FileContent } from '@molio/contracts';
import { api, FileConflictError } from '../api/client';

interface Snapshot {
  fileContent: FileContent | null;
  editedContent: string | null;
  fileLoadError: string | null;
  fileConflict: boolean;
}

// Scope requests and drafts to one selection. A response for a previous tab
// cannot change the current tab, even when the user has reopened the same path.
function createDocument(vault: string | null, path: string | null) {
  let state: Snapshot = { fileContent: null, editedContent: null, fileLoadError: null, fileConflict: false };
  const listeners = new Set<() => void>();
  let sequence = 0;
  let saving = false;
  let pendingRefresh = false;
  let forced = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function update(change: Partial<Snapshot>) {
    state = { ...state, ...change };
    listeners.forEach(fn => fn());
  }

  function invalidate() {
    clearTimeout(retry);
    return ++sequence;
  }

  async function refresh(allowRetry = true) {
    if (!vault || !path) return;
    if (saving) {
      pendingRefresh = true;
      return;
    }
    const request = invalidate();
    try {
      const disk = await api.readFile(vault, path, { force: forced });
      if (request !== sequence) return;
      const baseline = state.fileContent;
      if (state.editedContent !== null) {
        // Never advance the version underneath a draft. Input can arrive even
        // before the first read, in which case the editor started out empty.
        if (!baseline && disk.revision && disk.content === '') {
          update({ fileContent: disk, fileConflict: false });
        } else {
          update({ fileConflict: !baseline?.revision || baseline.revision !== disk.revision });
        }
      } else if (!disk.revision || disk.revision !== baseline?.revision || state.fileConflict) {
        update({ fileContent: disk, fileLoadError: null, fileConflict: false });
      }
    } catch (err) {
      if (request !== sequence) return;
      if (err instanceof Error && /\b404\b/.test(err.message)) {
        if (state.editedContent !== null) update({ fileConflict: true });
        else update({ fileContent: null, fileLoadError: 'not_found', fileConflict: false });
      } else if (allowRetry) {
        retry = setTimeout(() => void refresh(false), 600);
      } else if (!state.fileContent && state.editedContent === null) {
        update({ fileLoadError: 'read_failed' });
      }
    }
  }

  function setEditedContent(content: string) {
    // Undo during an in-flight save is itself a new edit.
    const clean = !saving && content === state.fileContent?.content;
    update({ editedContent: clean ? null : content });
    if (clean && state.fileConflict) void refresh();
  }

  async function saveFile(relPath: string, content: string) {
    const base = state.fileContent;
    if (!vault || path !== relPath || !base?.revision || saving || content !== state.editedContent) {
      throw new Error('当前文件版本尚未确认，请稍后重试。');
    }
    invalidate();
    saving = true;
    try {
      const revision = await api.saveFileRevision(vault, path, content, base.revision);
      update({
        fileContent: { ...base, content, revision, size: new Blob([content]).size },
        editedContent: state.editedContent === content ? null : state.editedContent,
        fileConflict: false,
      });
    } catch (err) {
      if (err instanceof FileConflictError) update({ fileConflict: true });
      throw err;
    } finally {
      saving = false;
      if (pendingRefresh && listeners.size) void refresh();
      pendingRefresh = false;
    }
  }

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    getSnapshot: () => state,
    refresh: () => void refresh(),
    invalidate, saveFile, setEditedContent,
    forceLoadFile: () => { forced = true; return refresh(); },
  };
}

export function useKnowledgeDocument(vault: string | null, path: string | null, treeRevision: number) {
  const doc = useMemo(() => createDocument(vault, path), [vault, path]);
  const state = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  useEffect(() => {
    window.addEventListener('focus', doc.refresh);
    return () => {
      window.removeEventListener('focus', doc.refresh);
      doc.invalidate();
    };
  }, [doc]);
  useEffect(doc.refresh, [doc, treeRevision]);
  return { ...state, saveFile: doc.saveFile, setEditedContent: doc.setEditedContent, forceLoadFile: doc.forceLoadFile };
}
