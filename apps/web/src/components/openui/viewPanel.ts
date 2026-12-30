import { hasSharedAxis, type CalculationViews } from '../../utils/calculationViews.ts';

// A lone group already describes an ordered set of choices. Generate the
// minimum OpenUI panel, then pass it through the same AST gate as any reply.
export function defaultPanel({ spec }: CalculationViews) {
  const quote = JSON.stringify;
  const labels = spec.views.map(v => v.label);
  const components = [
    `Title(${quote(spec.title)})`,
    `SegmentedControl($view, ${quote(labels)}, true)`,
    'Calculation()',
  ];
  const declarations = [`$view = ${quote(labels[0])}`];
  // A shared cursor already shows each reading directly below the plot.
  if (!hasSharedAxis(spec)) {
    components.push('Text($result)');
    declarations.push('$result = ""');
  }

  if (spec.views.some(v => v.note)) {
    // Only validated calculation IDs become identifiers. Text stays literal.
    const inputs = new Set<string>();
    const notes = spec.views.map(({ note }) => {
      if (typeof note !== 'object') return quote(note ?? '');
      const key = '$' + note.param;
      inputs.add(key);
      return `(${key} < ${note.at} ? ${quote(note.below)} : (${key} == ${note.at} ? ${quote(note.equal)} : ${quote(note.above)}))`;
    });
    const selected = notes.reduceRight((rest, note, i) => `($view == ${quote(labels[i])} ? ${note} : ${rest})`);
    components.push(`Text(${selected})`);
    for (const key of inputs) declarations.push(key + ' = 0');
  }
  for (const source of spec.sources) components.push(`Source(${quote(source.path)})`);
  return [`root = Col([${components.join(', ')}])`, ...declarations].join('\n');
}
