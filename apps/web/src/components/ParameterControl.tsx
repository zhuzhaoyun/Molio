import { useRef, useState } from 'react';
import { clampSandboxValue, sandboxKeyValue, snapSandboxValue, type SandboxFixed, type SandboxParam } from '../utils/ruleSandbox';

export function ParameterControl({ param, value, fixed = [], onChange }: {
  param: SandboxParam;
  value: number;
  fixed?: SandboxFixed[];
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const axisRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<number | null>(null);
  const step = param.step ?? (param.max - param.min) / 100;

  const percent = (v: number) => ((v - param.min) / (param.max - param.min)) * 100;

  const setValueClamped = (next: number) => {
    setDraft(null);
    onChange(snapSandboxValue(next, param));
  };

  const valueFromClientX = (clientX: number): number => {
    const axis = axisRef.current;
    if (!axis) return value;
    const rect = axis.getBoundingClientRect();
    if (rect.width === 0) return value;
    const ratio = (clientX - rect.left) / rect.width;
    return param.min + ratio * (param.max - param.min);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
    draggingRef.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.target === event.currentTarget) setValueClamped(valueFromClientX(event.clientX));
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== draggingRef.current) return;
    setValueClamped(valueFromClientX(event.clientX));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== event.pointerId) return;
    draggingRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // 窗口失焦 / 系统弹窗会让 pointerup 不送达 —— 捕获丢失时必须停止拖动，
  // 否则之后鼠标掠过卡片（不按键）也会一直改值。
  const onLostPointerCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current !== event.pointerId) return;
    draggingRef.current = null;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sandboxKeyValue(param, value, event.key);
    if (next === null) return;
    event.preventDefault();
    setDraft(null);
    onChange(next);
  };

  if (param.options) return (
    <label className="sandbox-parameter sandbox-option">
      <span>{param.label}</span>
      <select data-testid="sandbox-option" value={value} onChange={event => onChange(Number(event.currentTarget.value))}>
        {param.options.map(o => <option value={o.value} key={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
  const formatValue = (v: number) => `${v}${param.unit ?? ''}`;
  return (
    <div className="sandbox-axis-wrap">
      <label className="sandbox-parameter">
        <span>{param.label}</span>
        <input type="number" min={param.min} max={param.max} step={step}
          data-testid="sandbox-input" value={draft ?? value}
          onChange={e => setDraft(e.target.value)}
          onBlur={() => {
            if (draft && Number.isFinite(Number(draft))) {
              // Allow exact typed thresholds even between the rail's pointer stops.
              onChange(clampSandboxValue(Number(draft), param.min, param.max));
            }
            setDraft(null);
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
            if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); }
          }} />
        {param.unit}
      </label>
      <div
        className="sandbox-axis"
        data-testid="sandbox-axis"
        ref={axisRef}
        style={{ '--position': percent(value) + '%' } as React.CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={onLostPointerCapture}
      >
        {fixed.map((marker) => (
          <div
            key={marker.id}
            className="sandbox-marker"
            data-testid="sandbox-marker"
            data-marker-id={marker.id}
            style={{ left: `${percent(marker.value)}%` }}
          />
        ))}
        <div
          className="sandbox-handle"
          data-testid="sandbox-handle"
          data-param-id={param.id}
          role="slider"
          tabIndex={0}
          aria-label={param.label}
          aria-valuemin={param.min}
          aria-valuemax={param.max}
          aria-valuenow={value}
          aria-valuetext={formatValue(value)}
          style={{ left: `${percent(value)}%` }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="sandbox-axis-legend">
        <span className="sandbox-axis-endpoint">{formatValue(param.min)}</span>
        {fixed.map(marker => (
          <button key={marker.id} type="button" data-testid="sandbox-jump" onClick={() => onChange(marker.value)}>
            {marker.label} · {formatValue(marker.value)}
          </button>
        ))}
        <span className="sandbox-axis-endpoint">{formatValue(param.max)}</span>
      </div>
    </div>
  );
}
