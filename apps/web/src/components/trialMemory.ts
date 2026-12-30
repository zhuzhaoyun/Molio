import { createContext, useContext, useMemo } from 'react';
import { useActiveVaultId, useVaults } from '../stores/vaultStore';
import type { ChatMessage } from '../hooks/useChatCore';
import type { Snapshot } from '../utils/sandboxSnapshot';
import type { ViewInputs } from '../utils/calculationViews';
import type { Values } from './openui/profile';

export interface TrialOwner {
  message: ChatMessage;
  slot: number | string;
}

// When opening history, the active vault may contain a different file with
// the same name. Only a confirmed, unbound chat may use the active vault.
export const TrialVaultContext = createContext<string | null | undefined>(null);

export function useTrialVault() {
  const owner = useContext(TrialVaultContext);
  const active = useActiveVaultId();
  const vault = useVaults().find(v => v.id === (owner === null ? active : owner));
  return vault && !vault.pathMissing ? vault : null;
}

interface SaveState {
  writing?: boolean;
  last?: { key: string; vaultId: string; path: string };
  failed?: { key: string; tooLarge?: boolean };
}

// Local to one answer block, shared by its fullscreen and sidebar views.
// An in-flight save can finish after one view unmounts and the next mounts.
export class TrialMemory {
  inputs?: Omit<Snapshot, 'sandbox'>;
  fields?: { code: string; values: Values };
  views?: { identity: string; inputs: ViewInputs };
  private save: SaveState = {};
  private listeners = new Set<() => void>();

  readSave = () => this.save;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  updateSave(next: SaveState) {
    this.save = next;
    this.listeners.forEach(notify => notify());
  }
}

// The two chat views share the immutable message. Numeric slots are for
// standalone OpenUI panels. A paired panel uses its calculation's slot.
const trials = new WeakMap<ChatMessage, Map<TrialOwner['slot'], TrialMemory>>();

export function useTrialMemory(owner?: TrialOwner) {
  const { message, slot } = owner ?? {};
  return useMemo(() => {
    if (!message || slot === undefined) return new TrialMemory();
    const slots = trials.get(message) ?? new Map<TrialOwner['slot'], TrialMemory>();
    const trial = slots.get(slot) ?? new TrialMemory();
    slots.set(slot, trial);
    trials.set(message, slots);
    return trial;
  }, [message, slot]);
}
