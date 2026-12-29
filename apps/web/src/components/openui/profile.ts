import { autoClose, isReactiveAssign, parseExpression, parseMessage, split, tokenize, walkAST, type ASTNode } from '@openuidev/lang-core';
import { createLibrary, createParser, defineComponent, reactive } from '@openuidev/react-lang';
import { intelligentComponents } from '@openuidev/intelligent-ui-library';
import { z } from 'zod/v4';
import { createContext, createElement, useContext, type ReactNode } from 'react';
import { parseSources, type SandboxSource } from '../../utils/ruleSandbox.ts';
import type { CalculationViews } from '../../utils/calculationViews.ts';

// Source is metadata. Molio groups it once with the same viewer and navigation
// as a rule sandbox. Other than the host slot the widgets come from OpenUI.
const source = defineComponent({
  name: 'Source',
  props: z.object({ path: z.string(), quote: z.string().optional() }),
  description: 'Relative path of a vault document and an optional verbatim excerpt.',
  component: () => null,
});
// The slot displays the existing, controlled Molio calculation view. No second
// formula, parameter declaration or numeric input is supplied to OpenUI.
export const CalculationSlot = createContext<ReactNode>(null);
const calculation = defineComponent({
  name: 'Calculation',
  props: z.object({}),
  description: 'The calculation provided by the enclosing Molio experiment.',
  component: function Calculation() { return useContext(CalculationSlot); },
});
// Older replies sometimes use Tabs($index, ["A", "B"]). Keep the original
// expressions and numeric state, including arithmetic on the index. The SDK's
// SegmentedControl emits strings, so coerce its index at the binding boundary
// with a fixed expression. No model-provided assignments are allowed.
const asIndex = parseExpression(tokenize('$value - 0'));
const indexedSwitch = defineComponent({
  name: 'Tabs',
  props: z.object({ value: reactive(z.number()), options: z.array(z.string()) }),
  description: 'Compatibility binding for a zero-based segmented choice.',
  component: function IndexedSwitch({ props, ...context }): ReactNode {
    if (!isReactiveAssign(props.value)) return null;
    return createElement(library.components.SegmentedControl.component, {
      ...context,
      props: {
        value: { ...props.value, expr: asIndex },
        options: props.options.map((label, i) => ({ label, value: String(i) })),
        block: true,
      },
    });
  },
});
const allowed = new Set([
  'Col', 'Card', 'Grid', 'Title', 'Caption', 'Text', 'Divider',
  'Checkbox', 'SegmentedControl', 'Slider', 'Flashcard',
]);
export const library = createLibrary({
  root: 'Col',
  components: [...intelligentComponents.filter(c => allowed.has(c.name)), source, calculation, indexedSwitch],
});
const parser = createParser(library.toJSONSchema());

export type Values = Record<string, boolean | number | string>;
type Field = { key: string; label: string; indexLabels?: string[]; accepts: (value: unknown) => boolean };
export interface Profile {
  title: string;
  sources: SandboxSource[];
  fields: Field[];
  initial: Values;
  calculation: boolean;
  inputKeys?: string[];
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported OpenUI input');
}

// Do not pass arbitrary user-authored programs or saved state to the renderer.
// OpenUI does the lexing, parsing, expression evaluation and field updates.
// This gate narrows its language to local display and simple bound inputs.
export function safeText(value: string) {
  // A digit after a comparison sign (a<0, T>20) is not a tag.
  return value.length <= 600 && !/\]\s*\(|https?:|mailto:|<(?:\/?[a-z]|[!?])/i.test(value);
}

export function inspectProgram(code: string, partial = false, group?: CalculationViews): Profile | null {
  if (!code || code.length > 12_000) return null;
  try {
    if (parseMessage(code).content !== code) return null;
    const closed = autoClose(code);
    if (!partial && closed.wasIncomplete) return null;
    const tokens = tokenize(closed.text);
    if (tokens.length > 1400) return null;
    const statements = split(tokens);
    // The SDK resolves $state declared on either side of the root. Only
    // literal initializers may precede it (validated below).
    if (statements.length > 64 || statements.find(s => !s.id.startsWith('$'))?.id !== 'root') return null;
    const names = new Set<string>(), references = new Set<string>(), states = new Set<string>();
    const sources: SandboxSource[] = [], fields: Field[] = [];
    let title = '', widgets = 0, slots = 0, topLevelSlots = 0;
    let selector: string[] | undefined;
    function check(node: ASTNode) {
      switch (node.k) {
        case 'Str':
          // Even Text and Flashcard support inline Markdown. No external links.
          return requireValid(safeText(node.v));
        case 'Num': return requireValid(Number.isFinite(node.v) && Math.abs(node.v) <= 1e6);
        case 'Bool': case 'Null': case 'Arr': case 'Ternary': return;
        case 'BinOp': return requireValid(['+', '-', '==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(node.op));
        case 'UnaryOp': return requireValid(node.op === '!' || node.op === '-');
        case 'StateRef': states.add(node.n); return;
        case 'Ref':
          // Single-use component references bound the expanded render tree.
          requireValid(node.n !== 'root' && !references.has(node.n));
          references.add(node.n);
          return;
        case 'Comp': break;
        default: return requireValid(false);
      }
      const { name, args } = node;
      requireValid(!node.fn && Object.hasOwn(library.components, name));
      const [first, second, third, fourth, fifth] = args;
      if (name === 'Calculation') requireValid(!args.length && ++slots === 1);
      if (name === 'Title' && !title && first?.k === 'Str') title = first.v;
      if (name === 'Source') {
        requireValid(first?.k === 'Str' && args.length <= 2);
        if (second) requireValid(second.k === 'Str' && second.v.trim() && second.v.length <= 240);
        sources.push({ path: first.v, ...(second ? { quote: second.v } : {}) });
      }
      if (name === 'Flashcard') {
        requireValid(first?.k === 'Str' && second?.k === 'Str');
        widgets++;
      }
      if (!['Checkbox', 'SegmentedControl', 'Tabs', 'Slider'].includes(name)) return;
      requireValid(first?.k === 'StateRef' && fields.length < 16);
      const key = first.n;
      requireValid(!fields.some(f => f.key === key));
      if (name === 'Checkbox') {
        requireValid(second?.k === 'Str' && args.length <= 3);
        fields.push({ key, label: second.v, accepts: v => typeof v === 'boolean' });
      } else if (name === 'SegmentedControl' || name === 'Tabs') {
        requireValid(second?.k === 'Arr' && second.els.length >= 2 && second.els.length <= 4);
        const labels = second.els.map(n => {
          requireValid(n.k === 'Str' && n.v.trim());
          return n.v;
        });
        requireValid(new Set(labels).size === labels.length);
        if (name === 'Tabs') {
          requireValid(args.length === 2);
          fields.push({ key, label: '', indexLabels: labels,
            accepts: v => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < labels.length });
        } else {
          requireValid(!fourth || fourth.k === 'Null');
          if (key === '$view') selector = labels;
          fields.push({ key, label: fifth?.k === 'Str' ? fifth.v : '',
            accepts: v => typeof v === 'string' && labels.includes(v) });
        }
      } else {
        requireValid(second?.k === 'Num' && third?.k === 'Num' && second.v < third.v);
        const step = fourth?.k === 'Num' ? fourth.v : 1;
        requireValid(step > 0 && (third.v - second.v) / step <= 1000);
        fields.push({ key, label: fifth?.k === 'Str' ? fifth.v : '',
          accepts: v => typeof v === 'number' && v >= second.v && v <= third.v &&
            Math.abs((v - second.v) / step - Math.round((v - second.v) / step)) < 1e-7 });
      }
      widgets++;
    }
    for (const stmt of statements) {
      requireValid(!names.has(stmt.id) && !(stmt.id in Object.prototype));
      names.add(stmt.id);
      const expression = parseExpression(stmt.tokens);
      if (stmt.id.startsWith('$')) requireValid(['Str', 'Num', 'Bool'].includes(expression.k));
      else requireValid(expression.k === 'Comp');
      if (stmt.id === 'root' && expression.k === 'Comp' && expression.args[0]?.k === 'Arr') {
        topLevelSlots = expression.args[0].els.filter(c => c.k === 'Comp' && c.name === 'Calculation').length;
      }
      walkAST(expression, check);
    }
    const { meta, root, stateDeclarations, queryStatements, mutationStatements } = parser.parse(code);
    if (root?.typeName !== 'Col' || meta.errors.length || queryStatements.length || mutationStatements.length) return null;
    const validSources = parseSources(sources);
    // A stream may still be waiting for Source, but never accept a bad path.
    if (sources.length && validSources?.length !== sources.length) return null;
    if (!partial && (meta.incomplete || meta.unresolved.length || meta.orphaned.length || !widgets ||
        !title || !validSources)) return null;
    // Do not mount an unbound input while its $variable is still missing.
    if ([...states].some(s => !Object.hasOwn(stateDeclarations, s))) return null;
    if (slots !== topLevelSlots || (slots && !fields.length)) return null;
    // The current result belongs to the calculation. A widget cannot overwrite it.
    if (slots && states.has('$result') &&
        (stateDeclarations.$result !== '' || fields.some(f => f.key === '$result'))) return null;
    let inputKeys: string[] | undefined;
    if (group) {
      // One exact selector drives the model. Only the host may supply values
      // for parameter IDs. No independent second slider or saved output.
      if (!slots || !selector || selector.length !== group.spec.views.length ||
          selector.some((label, i) => label !== group.spec.views[i].label)) return null;
      const keys = new Set(group.models.flatMap(m => m.params.map(p => '$' + p.id)));
      if (fields.some(f => keys.has(f.key))) return null;
      inputKeys = [...states].filter(s => keys.has(s));
      if (inputKeys.some(s => stateDeclarations[s] !== 0)) return null;
      if ([...states].some(s => s !== '$result' && !keys.has(s) && !fields.some(f => f.key === s))) return null;
    }
    const initial = fieldValues(fields, stateDeclarations);
    return initial ? { title, sources: validSources ?? [], fields, initial, calculation: slots === 1, ...(inputKeys ? { inputKeys } : {}) } : null;
  } catch {
    return null;
  }
}

export function fieldValues(fields: Field[], data: unknown): Values | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const values: Values = {};
  for (const field of fields) {
    const value = (data as Record<string, unknown>)[field.key];
    if (!field.accepts(value)) return null;
    values[field.key] = value as Values[string];
  }
  return values;
}
