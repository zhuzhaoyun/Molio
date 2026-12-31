import { useState, useRef, useEffect } from 'react';
import type { GraphSettings, ForceParams, ThemeMode, ColorByMode, ClusterColorMode, GraphLayer } from './types';
import type { LegendItem } from './engine/exportCard';
import {
  NODE_TYPE_GROUP_COLORS,
  NODE_TYPE_GROUP_LABEL,
  NODE_TYPE_GROUP_ORDER,
  graphColorMode,
  nodeTypeGroup,
  type NodeTypeGroup,
} from './types';

type Tab = 'filter' | 'appearance' | 'forces' | 'legend';

interface Props {
  settings: GraphSettings;
  onUpdateSettings: (patch: Partial<GraphSettings>) => void;
  onUpdateForce: (patch: Partial<ForceParams>) => void;
  /** 恢复默认设置（一键回出厂：筛选 / 外观 / 力度） */
  onReset: () => void;
  onClose: () => void;
  layer: GraphLayer;
  legend: LegendItem[];
  // Node types present in the current graph data (for checkboxes)
  availableTypes: string[];
}

const TABS: { key: Tab; label: string }[] = [
  { key: 'filter', label: '筛选' },
  { key: 'appearance', label: '外观' },
  { key: 'forces', label: '力度' },
  { key: 'legend', label: '图例' },
];

interface TypeGroupOption {
  group: NodeTypeGroup;
  label: string;
  color: string;
  keys: string[];
}

// 按语义大类聚合 availableTypes，勾选一个大类联动该类下所有原始 type key。
function getTypeGroupOptions(availableTypes: string[]): TypeGroupOption[] {
  const buckets = new Map<NodeTypeGroup, Set<string>>();
  for (const t of availableTypes) {
    const g = nodeTypeGroup(t);
    const set = buckets.get(g) ?? new Set<string>();
    set.add(t);
    buckets.set(g, set);
  }
  const result: TypeGroupOption[] = [];
  for (const g of NODE_TYPE_GROUP_ORDER) {
    const set = buckets.get(g);
    if (!set || set.size === 0) continue;
    result.push({
      group: g,
      label: NODE_TYPE_GROUP_LABEL[g],
      color: NODE_TYPE_GROUP_COLORS[g],
      keys: [...set],
    });
  }
  return result;
}

export function GraphSettingsPanel({
  settings,
  onUpdateSettings,
  onUpdateForce,
  onReset,
  onClose,
  layer,
  legend,
  availableTypes,
}: Props) {
  const [tab, setTab] = useState<Tab>('filter');
  const panelRef = useRef<HTMLDivElement>(null);

  // Click outside to close
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Don't close when clicking the settings button — the button's own
      // click handler toggles the panel.  Intercepting it here would cause a
      // double-toggle (mousedown closes, click re-opens).
      if (target.closest('.graph-settings-btn')) return;
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    // Delay registration to avoid the open-click itself triggering close
    const timer = setTimeout(() => document.addEventListener('mousedown', handler), 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handler);
    };
  }, [onClose]);

  const typeGroups = getTypeGroupOptions(availableTypes);
  const trunkActive = layer === 'trunk';
  const byCommunity = graphColorMode(layer, settings) === 'community';
  const allTypeKeys = typeGroups.flatMap((g) => g.keys);

  const getGroupSelectionState = (opt: TypeGroupOption): 'all' | 'some' | 'none' => {
    if (settings.visibleTypes.length === 0) return 'all';
    const matched = opt.keys.filter((k) => settings.visibleTypes.includes(k)).length;
    if (matched === 0) return 'none';
    return matched === opt.keys.length ? 'all' : 'some';
  };

  const toggleGroup = (opt: TypeGroupOption) => {
    const keySet = new Set(opt.keys);
    const state = getGroupSelectionState(opt);
    if (state === 'all') {
      const base = settings.visibleTypes.length === 0 ? allTypeKeys : settings.visibleTypes;
      onUpdateSettings({ visibleTypes: base.filter((k) => !keySet.has(k)) });
    } else {
      const next = [...new Set([...settings.visibleTypes, ...opt.keys])];
      const hasAll = allTypeKeys.every((k) => next.includes(k));
      onUpdateSettings({ visibleTypes: hasAll ? [] : next });
    }
  };

  return (
    <div className="graph-settings-panel" ref={panelRef}>
      {/* Tab bar */}
      <div className="graph-settings__tabs">
        {TABS.map(({ key, label }) => (
          <button
            key={key}
            data-testid={`graph-tab-${key}`}
            className={`graph-settings__tab ${tab === key ? 'is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="graph-settings__body">
        {/* ── Filter Tab ── */}
        {tab === 'filter' && (
          <div className="graph-settings__section">
            {typeGroups.length > 0 && (
              <div className="graph-settings__group">
                <div className="graph-settings__group-title">按类型筛选</div>
                {typeGroups.map((opt) => {
                  const state = getGroupSelectionState(opt);
                  // 空列表表示显示全部，不能让取消最后一项静默恢复全部勾选。
                  const lastVisible = state === 'all' && !typeGroups.some(
                    (other) => other !== opt && getGroupSelectionState(other) !== 'none',
                  );
                  return (
                    <label
                      key={opt.group}
                      className="graph-settings__checkbox"
                      title={lastVisible ? '至少保留一种笔记类型' : state === 'some' ? '当前仅显示该大类中的部分类型，点击可全选' : undefined}
                    >
                      <input
                        type="checkbox"
                        data-testid={`graph-type-${opt.group}`}
                        disabled={lastVisible}
                        checked={state === 'all'}
                        aria-checked={state === 'some' ? 'mixed' : state === 'all'}
                        ref={(el) => {
                          if (el) el.indeterminate = state === 'some';
                        }}
                        onChange={() => toggleGroup(opt)}
                      />
                      {!byCommunity && (
                        <span
                          className="graph-settings__checkbox-dot"
                          style={{ background: opt.color, opacity: state === 'some' ? 0.55 : 1 }}
                        />
                      )}
                      <span style={state === 'some' ? { opacity: 0.75 } : undefined}>
                        {opt.label}{state === 'some' ? '（部分）' : ''}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="graph-settings__group">
              <div className="graph-settings__group-title">其他</div>
              <label className="graph-settings__checkbox">
                <input
                  type="checkbox"
                  checked={settings.showOrphans}
                  onChange={() => onUpdateSettings({ showOrphans: !settings.showOrphans })}
                />
                <span>孤立节点</span>
              </label>
              <label className="graph-settings__checkbox">
                <input
                  type="checkbox"
                  checked={settings.showDeadLinks}
                  onChange={() => onUpdateSettings({ showDeadLinks: !settings.showDeadLinks })}
                />
                <span>死链接</span>
              </label>
            </div>
          </div>
        )}

        {/* ── Appearance Tab ── */}
        {tab === 'appearance' && (
          <div className="graph-settings__section">
            <div className="graph-settings__group">
              <label className="graph-settings__label">主题</label>
              <select
                className="graph-settings__select"
                data-testid="graph-theme-select"
                value={settings.theme}
                onChange={(e) => onUpdateSettings({ theme: e.target.value as ThemeMode })}
              >
                <option value="light">浅色</option>
                <option value="dark">深色</option>
                <option value="system">跟随系统</option>
              </select>
            </div>

            <div className="graph-settings__group">
              {trunkActive ? (
                <>
                  <label className="graph-settings__label" htmlFor="graph-cluster-color">主题簇着色</label>
                  <select
                    id="graph-cluster-color"
                    className="graph-settings__select"
                    data-testid="graph-cluster-color-select"
                    value={settings.clusterColorBy}
                    onChange={(e) => onUpdateSettings({ clusterColorBy: e.target.value as ClusterColorMode })}
                  >
                    <option value="uniform">统一颜色</option>
                    <option value="cluster">按簇着色</option>
                  </select>
                  <div className="graph-hint">仅影响带环的簇，实心点仍按类型着色。</div>
                </>
              ) : layer === 'members' ? (
                <div className="graph-hint" data-testid="graph-member-color-hint">
                  同一簇内，颜色只表示笔记类型。
                </div>
              ) : (
                <>
                  <label className="graph-settings__label" htmlFor="graph-color-by">笔记着色</label>
                  <select
                    id="graph-color-by"
                    className="graph-settings__select"
                    data-testid="graph-color-by-select"
                    value={settings.colorBy}
                    onChange={(e) => onUpdateSettings({ colorBy: e.target.value as ColorByMode })}
                  >
                    <option value="type">按类型</option>
                    <option value="community">按社区</option>
                  </select>
                  {byCommunity && <div className="graph-hint">颜色区分由链接关系形成的社区。</div>}
                </>
              )}
            </div>

            <div className="graph-settings__group">
              <label className="graph-settings__label">节点大小 ({settings.nodeScale.toFixed(1)}x)</label>
              <input
                className="graph-settings__range"
                data-testid="graph-node-scale"
                type="range"
                min="0.5"
                max="3.0"
                step="0.1"
                value={settings.nodeScale}
                onChange={(e) => onUpdateSettings({ nodeScale: parseFloat(e.target.value) })}
              />
            </div>

            <div className="graph-settings__group">
              <label className="graph-settings__label">连线粗细 ({settings.edgeWidth.toFixed(1)})</label>
              <input
                className="graph-settings__range"
                type="range"
                min="0.3"
                max="3.0"
                step="0.1"
                value={settings.edgeWidth}
                onChange={(e) => onUpdateSettings({ edgeWidth: parseFloat(e.target.value) })}
              />
            </div>
          </div>
        )}

        {/* ── Forces Tab ── */}
        {tab === 'forces' && (
          <div className="graph-settings__section">
            <SliderControl
              label="向心力"
              min={0}
              max={1}
              step={0.01}
              value={settings.forces.centerStrength}
              onChange={(v) => onUpdateForce({ centerStrength: v })}
            />
            <SliderControl
              label="排斥力"
              min={-300}
              max={-10}
              step={1}
              value={settings.forces.repelStrength}
              onChange={(v) => onUpdateForce({ repelStrength: v })}
            />
            <SliderControl
              label="连线拉力"
              min={0}
              max={1}
              step={0.01}
              value={settings.forces.linkStrength}
              onChange={(v) => onUpdateForce({ linkStrength: v })}
              format={(v) => (v === 0 ? '自动' : v.toFixed(2))}
            />
            <SliderControl
              label="连线距离"
              min={20}
              max={500}
              step={1}
              value={settings.forces.linkDistance}
              onChange={(v) => onUpdateForce({ linkDistance: v })}
            />
          </div>
        )}

        {/* ── Legend Tab ── */}
        {tab === 'legend' && (
          <div className="graph-settings__section">
            <div className="graph-settings__group">
              <div className="graph-settings__group-title">{trunkActive ? '主题簇与笔记' : '笔记颜色'}</div>
              <div className="graph-legend">
                {legend.map((item) => item.kind === 'hint' ? (
                  <div key={item.kind} className="graph-hint" data-testid={trunkActive ? 'graph-cluster-color-hint' : 'graph-community-hint'}>
                    {byCommunity && '链接紧密的笔记组成社区。'}{item.label}。
                  </div>
                ) : (
                  <div
                    key={item.label}
                    className="graph-legend__item"
                    data-testid={item.kind === 'ring' ? 'graph-cluster-legend' : undefined}
                  >
                    {item.kind === 'ring' ? (
                      <span className="graph-legend__dot graph-legend__dot--cluster" style={{ borderColor: item.color }} />
                    ) : (
                      <span className="graph-legend__dot" style={{ background: item.color }} />
                    )}
                    <span className="graph-legend__label">{item.label}</span>
                  </div>
                ))}
              </div>
              {trunkActive && (
                <div className="graph-hint">
                  环越大，簇内笔记越多。分段环表示有子簇。<br />
                  实心点按类型着色，点越大，链接越多。
                </div>
              )}
            </div>
            <div className="graph-settings__group">
              <div className="graph-settings__group-title">操作</div>
              <div className="graph-info__hints">
                <div className="graph-hint">拖拽节点 · 邻居联动</div>
                <div className="graph-hint">悬停节点 · 高亮关联</div>
                {trunkActive && <div className="graph-hint">单击带环圆 · 进入主题簇</div>}
                <div className="graph-hint">单击实心点 · 打开文章</div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 底栏常驻（不随 tab 切换）：对齐 Obsidian 的 Restore default settings —— 改乱了
          一键回出厂，不弹确认框（改动都是可再调的偏好，代价低）。 */}
      <div className="graph-settings__footer">
        <button
          type="button"
          className="graph-settings__reset"
          data-testid="graph-settings-reset"
          onClick={onReset}
        >
          恢复默认设置
        </button>
      </div>
    </div>
  );
}

/** Reusable labeled range slider for force parameters. */
function SliderControl({ label, min, max, step, value, onChange, format }: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (v: number) => void;
  /** 自定义数值展示（如 linkStrength 的 0 = 自动） */
  format?: (v: number) => string;
}) {
  const display = format
    ? format(value)
    : (Number.isInteger(step) ? String(value) : value.toFixed(2));
  return (
    <div className="graph-settings__group">
      <label className="graph-settings__label">
        {label} ({display})
      </label>
      <input
        className="graph-settings__range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
      />
    </div>
  );
}
