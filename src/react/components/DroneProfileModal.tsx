import React, { useEffect, useState, type FormEvent } from 'react';
import {
  deviceModels,
  profileFieldError,
  profileNumbers,
  profileText,
} from '../../droneProfileFields.mjs';
import {
  clockMinutes,
  formatRosterTime,
  formatWeeklyRoster,
  minutesPerDay,
  readWeeklyRoster,
  weekdays,
} from '../../weeklyRoster.mjs';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { LedgerDevice } from '../../types/twin';

const SERVICES: Array<[string, string]> = [
  ['lift', '吊运'],
  ['spray', '打药'],
  ['spread', '撒肥'],
  ['patrol', '巡田'],
  ['downlink', '顺路包裹'],
];
const UNRESTRICTED = '全区适飞走廊';
const DEFAULT_ROSTER = '周一至周日 07:00-19:00';

interface RosterRowDraft {
  id: number;
  days: number[];
  allDay: boolean;
  startStr: string;
  endStr: string;
}

function toRosterRows(raw: string | undefined): { rows: RosterRowDraft[]; paused: boolean; unrecognized: boolean } {
  const saved = readWeeklyRoster(raw ?? DEFAULT_ROSTER);
  if (saved === null) {
    return {
      rows: [{ id: 1, days: [], allDay: false, startStr: '', endStr: '' }],
      paused: false,
      unrecognized: true,
    };
  }
  if (saved.length === 0) {
    const def = readWeeklyRoster(DEFAULT_ROSTER)?.[0];
    return {
      rows: [
        {
          id: 1,
          days: def?.days ?? [0, 1, 2, 3, 4, 5, 6],
          allDay: false,
          startStr: def?.start != null ? formatRosterTime(def.start) : '07:00',
          endStr: def?.end != null ? formatRosterTime(def.end % minutesPerDay) : '19:00',
        },
      ],
      paused: true,
      unrecognized: false,
    };
  }
  return {
    rows: saved.map((s, idx) => ({
      id: idx + 1,
      days: [...s.days],
      allDay: s.start === 0 && s.end === minutesPerDay,
      startStr: s.start != null ? formatRosterTime(s.start) : '',
      endStr: s.end != null ? formatRosterTime(s.end % minutesPerDay) : '',
    })),
    paused: false,
    unrecognized: false,
  };
}

interface FormDraft {
  pilotName: string;
  pilotPhone: string;
  droneId: string;
  model: string;
  maxPayloadKg: string;
  radiusKm: string;
  homePort: string;
  airspaceZone: string;
  batteryCycles: string;
  insuranceExpiry: string;
  lastMaint: string;
  preferredRoutes: string;
  uomRegistered: boolean;
  uomRegNo: string;
  pilotCertified: boolean;
  pilotCertNo: string;
  serviceTypes: string[];
}

function initDraft(existing: LedgerDevice | null, defaultPort: string): FormDraft {
  const existingSvcs = String(existing?.serviceTypes ?? 'lift,spray,spread,patrol,downlink').split(/[,，、\s]+/);
  const modelName = existing?.model ?? deviceModels[0].name;
  const payload = existing?.maxPayloadKg ?? deviceModels[0].payload;
  return {
    pilotName: existing?.pilotName ?? '',
    pilotPhone: existing?.pilotPhone ?? '',
    droneId: existing?.droneId ?? '',
    model: modelName,
    maxPayloadKg: String(payload),
    radiusKm: String(existing?.radiusKm ?? 12.0),
    homePort: existing ? (existing.homePort ?? '') : defaultPort,
    airspaceZone: existing?.airspaceZone ?? UNRESTRICTED,
    batteryCycles: String(existing?.batteryCycles ?? 0),
    insuranceExpiry: existing?.insuranceExpiry ?? '',
    lastMaint: existing?.lastMaint ?? '',
    preferredRoutes: existing?.preferredRoutes ?? '',
    uomRegistered: existing?.uomRegistered !== false,
    uomRegNo: existing?.uomRegNo ?? '',
    pilotCertified: existing?.pilotCertified !== false,
    pilotCertNo: existing?.pilotCertNo ?? '',
    serviceTypes: SERVICES.filter(([id, label]) => existingSvcs.includes(id) || existingSvcs.includes(label)).map(([id]) => id),
  };
}

export function DroneProfileModal() {
  const open = useTwinSelector((s) => s.profileModalOpen);
  const existing = useTwinSelector((s) => s.profileModalTarget);
  const ports = useTwinSelector((s) => s.ports);

  const defaultPort = (ports.find((p) => p.id === 'P04') ?? ports[0])?.id ?? 'P04';

  const [draft, setDraft] = useState<FormDraft>(() => initDraft(existing, defaultPort));
  const [initialSnap, setInitialSnap] = useState<FormDraft>(() => initDraft(existing, defaultPort));
  const [rosterRows, setRosterRows] = useState<RosterRowDraft[]>([]);
  const [rosterPaused, setRosterPaused] = useState(false);
  const [rosterChanged, setRosterChanged] = useState(false);
  const [rosterUnrecognized, setRosterUnrecognized] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const d = initDraft(existing, defaultPort);
    setDraft(d);
    setInitialSnap(d);
    const rr = toRosterRows(existing ? (existing.weeklySlots ?? '') : DEFAULT_ROSTER);
    setRosterRows(rr.rows);
    setRosterPaused(rr.paused);
    setRosterChanged(false);
    setRosterUnrecognized(rr.unrecognized);
    setError('');
    setSaving(false);
  }, [open, existing?.droneId, defaultPort]);

  if (!open) {
    return (
      <div className="wb-modal" id="drone-profile-modal">
        <div className="wb-box" />
      </div>
    );
  }

  const modelItems = deviceModels.map((m) => [m.name, m.name]);
  if (!deviceModels.some((m) => m.name === draft.model)) {
    modelItems.push([draft.model, `${draft.model}（现有档案）`]);
  }
  const portItems = ports.map((p) => [p.id, `${p.id} · ${p.name}`]);
  if (!draft.homePort) portItems.unshift(['', '请选择常驻起降点']);
  if (draft.homePort && !portItems.some(([id]) => id === draft.homePort)) {
    portItems.push([draft.homePort, `${draft.homePort}（现有档案）`]);
  }

  function handleModelChange(nextModel: string) {
    const prior = deviceModels.find((item) => item.name === draft.model);
    const next = deviceModels.find((item) => item.name === nextModel);
    setDraft((prev) => ({
      ...prev,
      model: nextModel,
      maxPayloadKg:
        next && (!prev.maxPayloadKg || Number(prev.maxPayloadKg) === prior?.payload)
          ? String(next.payload)
          : prev.maxPayloadKg,
    }));
    setError('');
  }

  function buildWeeklySlots(): string | undefined {
    const originalStored = existing ? (existing.weeklySlots ?? '') : DEFAULT_ROSTER;
    const savedValid = Boolean(readWeeklyRoster(originalStored));
    if (!rosterChanged) return savedValid ? originalStored : undefined;
    if (rosterPaused) return formatWeeklyRoster([]);

    const selected = rosterRows.map((row, idx) => {
      if (!row.days.length) throw new Error(`请选择第 ${idx + 1} 个时段的作业星期`);
      const start = row.allDay ? 0 : clockMinutes(row.startStr);
      const end = row.allDay ? minutesPerDay : clockMinutes(row.endStr);
      if (start == null || end == null) throw new Error(`请填写第 ${idx + 1} 个时段的开始和结束时间`);
      if (start === end) throw new Error(`第 ${idx + 1} 个时段的开始和结束时间相同。如需排班一整天，请勾选「全天」`);
      return { days: row.days, start, end };
    });
    const formatted = formatWeeklyRoster(selected);
    if (formatted.length > 48) throw new Error('排班组合过长，请合并使用相同时段的星期或减少时段');
    return formatted;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError('');

    const payload: Record<string, unknown> = existing ? { droneId: existing.droneId } : {};
    const stringFields: Array<keyof FormDraft> = [
      'pilotName',
      'pilotPhone',
      'droneId',
      'model',
      'maxPayloadKg',
      'radiusKm',
      'homePort',
      'airspaceZone',
      'batteryCycles',
      'insuranceExpiry',
      'lastMaint',
      'preferredRoutes',
    ];

    for (const field of stringFields) {
      const value = String(draft[field]).trim();
      if (existing && value === String(initialSnap[field]).trim()) continue;
      const err = profileFieldError(field, value);
      if (err) {
        setError(err);
        return;
      }
      if (field === 'airspaceZone' && !value) {
        setError('请填写空域权限');
        return;
      }
      payload[field] = Object.hasOwn(profileNumbers, field) ? Number(value) : value;
    }

    const svcStr = draft.serviceTypes.join(',');
    const initSvcStr = initialSnap.serviceTypes.join(',');
    if (!existing || svcStr !== initSvcStr) {
      if (!svcStr) {
        setError('请至少选择一项服务类型');
        return;
      }
      payload.serviceTypes = svcStr;
    }

    if (!existing || draft.uomRegistered !== initialSnap.uomRegistered) {
      payload.uomRegistered = draft.uomRegistered;
    }
    if (!existing || draft.uomRegNo.trim() !== initialSnap.uomRegNo.trim()) {
      payload.uomRegNo = draft.uomRegNo.trim();
    }
    if (!existing || draft.pilotCertified !== initialSnap.pilotCertified) {
      payload.pilotCertified = draft.pilotCertified;
    }
    if (!existing || draft.pilotCertNo.trim() !== initialSnap.pilotCertNo.trim()) {
      payload.pilotCertNo = draft.pilotCertNo.trim();
    }

    try {
      const weeklySlots = buildWeeklySlots();
      if (!existing || weeklySlots !== existing.weeklySlots) {
        payload.weeklySlots = weeklySlots;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '排班格式无效');
      return;
    }

    setSaving(true);
    try {
      const res = await fetch(existing ? '/api/a/drone/save' : '/api/a/drone/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = (await res.json()) as { error?: string };
      if (!res.ok || result.error) {
        setError(result.error || '保存失败');
        return;
      }
      twinStore.closeProfileModal();
      window.dispatchEvent(new CustomEvent('twin:a-refresh'));
      window.dispatchEvent(new CustomEvent('twin:refresh-open-match'));
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="wb-modal open"
      id="drone-profile-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) twinStore.closeProfileModal();
      }}
    >
      <div className="wb-box">
        <form id="af-form" noValidate onSubmit={handleSubmit}>
          <div className="wb-head">
            <div>
              <h3 style={{ margin: 0, color: '#fff', fontSize: 16 }}>
                {existing ? `编辑设备档案 · ${existing.droneId}` : '录入飞手与无人机'}
              </h3>
              <div className="muted small" style={{ marginTop: 3 }}>
                {existing ? '保存后，调度使用更新后的设备档案。' : '新设备提交后进入 A 岗待评估队列。'}
              </div>
            </div>
            <button type="button" className="cmd tiny warn" onClick={() => twinStore.closeProfileModal()}>
              关闭 ✕
            </button>
          </div>

          <div className="a-form-grid">
            <label>
              {profileText.pilotName.label} *
              <input
                maxLength={profileText.pilotName.max}
                placeholder="如：王师傅"
                value={draft.pilotName}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, pilotName: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {profileText.pilotPhone.label} *
              <input
                type="tel"
                maxLength={profileText.pilotPhone.max}
                placeholder="手机号或带区号的座机"
                value={draft.pilotPhone}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, pilotPhone: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {existing ? '无人机编号' : '无人机编号（留空自动分配）'}
              <input
                maxLength={profileText.droneId.max}
                placeholder="如：D13"
                readOnly={Boolean(existing)}
                value={draft.droneId}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, droneId: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              机型 *
              <select value={draft.model} onChange={(e) => handleModelChange(e.target.value)}>
                {modelItems.map(([val, lbl]) => (
                  <option key={val} value={val}>
                    {lbl}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {profileNumbers.maxPayloadKg.label} (kg) *
              <input
                type="number"
                min={profileNumbers.maxPayloadKg.min}
                max={profileNumbers.maxPayloadKg.max}
                step={0.1}
                value={draft.maxPayloadKg}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, maxPayloadKg: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {profileNumbers.radiusKm.label} (km) *
              <input
                type="number"
                min={profileNumbers.radiusKm.min}
                max={profileNumbers.radiusKm.max}
                step={0.1}
                value={draft.radiusKm}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, radiusKm: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              常驻起降点 *
              <select
                value={draft.homePort}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, homePort: e.target.value }));
                  setError('');
                }}
              >
                {portItems.map(([val, lbl]) => (
                  <option key={val} value={val}>
                    {lbl}
                  </option>
                ))}
              </select>
            </label>
            <label>
              空域权限 *
              <input
                maxLength={32}
                list="af-air-options"
                placeholder="全区适飞走廊，或 P04、P05"
                value={draft.airspaceZone}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, airspaceZone: e.target.value }));
                  setError('');
                }}
              />
              <datalist id="af-air-options">
                <option value={UNRESTRICTED} />
                <option value="停飞" />
              </datalist>
            </label>
            <label>
              {profileNumbers.batteryCycles.label} (次) *
              <input
                type="number"
                min={profileNumbers.batteryCycles.min}
                max={profileNumbers.batteryCycles.max}
                step={1}
                value={draft.batteryCycles}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, batteryCycles: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {profileText.insuranceExpiry.label}
              <input
                type="date"
                value={draft.insuranceExpiry}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, insuranceExpiry: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {profileText.lastMaint.label}
              <input
                type="date"
                value={draft.lastMaint}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, lastMaint: e.target.value }));
                  setError('');
                }}
              />
            </label>
            <label>
              {profileText.preferredRoutes.label}
              <input
                maxLength={profileText.preferredRoutes.max}
                value={draft.preferredRoutes}
                onChange={(e) => {
                  setDraft((p) => ({ ...p, preferredRoutes: e.target.value }));
                  setError('');
                }}
              />
            </label>
          </div>

          <fieldset className="a-roster-form">
            <legend>合规闸门 · UOM 实名登记与操控员持证</legend>
            <div className="a-roster-days" style={{ marginBottom: 8 }}>
              <label>
                <input
                  type="checkbox"
                  checked={draft.uomRegistered}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setDraft((p) => ({
                      ...p,
                      uomRegistered: checked,
                      uomRegNo: checked && !p.uomRegNo && p.droneId ? `UOM-SC-511381-${p.droneId}` : p.uomRegNo,
                    }));
                    setError('');
                  }}
                />
                已完成民航 UOM 实名登记
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={draft.pilotCertified}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setDraft((p) => ({
                      ...p,
                      pilotCertified: checked,
                      pilotCertNo: checked && !p.pilotCertNo && p.droneId ? `CAAC-VLOS-5113-${p.droneId}` : p.pilotCertNo,
                    }));
                    setError('');
                  }}
                />
                操控员已持有效执照
              </label>
            </div>
            <div className="a-form-grid" style={{ marginBottom: 0 }}>
              <label>
                {profileText.uomRegNo.label}
                <input
                  maxLength={profileText.uomRegNo.max}
                  placeholder="如：UOM-SC-511381-D12"
                  value={draft.uomRegNo}
                  onChange={(e) => {
                    setDraft((p) => ({ ...p, uomRegNo: e.target.value }));
                    setError('');
                  }}
                />
              </label>
              <label>
                {profileText.pilotCertNo.label}
                <input
                  maxLength={profileText.pilotCertNo.max}
                  placeholder="如：CAAC-VLOS-5113-D12"
                  value={draft.pilotCertNo}
                  onChange={(e) => {
                    setDraft((p) => ({ ...p, pilotCertNo: e.target.value }));
                    setError('');
                  }}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="a-roster-form">
            <legend>服务类型 *</legend>
            <div className="a-roster-days">
              {SERVICES.map(([id, label]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={draft.serviceTypes.includes(id)}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...draft.serviceTypes, id]
                        : draft.serviceTypes.filter((x) => x !== id);
                      setDraft((p) => ({ ...p, serviceTypes: next }));
                      setError('');
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="a-roster-form">
            <legend>每周排班档期</legend>
            <div className="a-roster-head">
              <span className="muted small">北京时间 · 每周重复</span>
              <label>
                <input
                  type="checkbox"
                  checked={rosterPaused}
                  onChange={(e) => {
                    setRosterPaused(e.target.checked);
                    setRosterChanged(true);
                    setError('');
                  }}
                />
                暂停排班
              </label>
            </div>
            {!rosterPaused && (
              <div>
                {rosterRows.map((row) => (
                  <div key={row.id} className="a-roster-slot">
                    <div className="a-roster-days" role="group" aria-label="作业星期">
                      {[...weekdays].map((day, idx) => (
                        <label key={idx}>
                          <input
                            type="checkbox"
                            checked={row.days.includes(idx)}
                            onChange={(e) => {
                              const nextDays = e.target.checked
                                ? [...row.days, idx]
                                : row.days.filter((d) => d !== idx);
                              setRosterRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, days: nextDays } : r)));
                              setRosterChanged(true);
                              setError('');
                            }}
                          />
                          周{day}
                        </label>
                      ))}
                    </div>
                    <div className="a-roster-times">
                      <label>
                        <input
                          type="checkbox"
                          checked={row.allDay}
                          onChange={(e) => {
                            setRosterRows((prev) =>
                              prev.map((r) => (r.id === row.id ? { ...r, allDay: e.target.checked } : r))
                            );
                            setRosterChanged(true);
                            setError('');
                          }}
                        />
                        全天
                      </label>
                      {!row.allDay && (
                        <div className="a-roster-time-fields">
                          <label>
                            开始{' '}
                            <input
                              type="time"
                              value={row.startStr}
                              onChange={(e) => {
                                setRosterRows((prev) =>
                                  prev.map((r) => (r.id === row.id ? { ...r, startStr: e.target.value } : r))
                                );
                                setRosterChanged(true);
                                setError('');
                              }}
                            />
                          </label>
                          <label>
                            结束{' '}
                            <input
                              type="time"
                              value={row.endStr}
                              onChange={(e) => {
                                setRosterRows((prev) =>
                                  prev.map((r) => (r.id === row.id ? { ...r, endStr: e.target.value } : r))
                                );
                                setRosterChanged(true);
                                setError('');
                              }}
                            />
                          </label>
                          {row.startStr && row.endStr && row.endStr < row.startStr && (
                            <span className="muted small">次日结束</span>
                          )}
                        </div>
                      )}
                      {rosterRows.length > 1 && (
                        <button
                          type="button"
                          className="cmd tiny"
                          onClick={() => {
                            setRosterRows((prev) => prev.filter((r) => r.id !== row.id));
                            setRosterChanged(true);
                          }}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="cmd tiny"
                  onClick={() => {
                    setRosterRows((prev) => [
                      ...prev,
                      { id: Date.now(), days: [], allDay: false, startStr: '', endStr: '' },
                    ]);
                    setRosterChanged(true);
                  }}
                >
                  + 添加时段
                </button>
              </div>
            )}
            {rosterUnrecognized && <div className="muted small">旧排班格式无法识别。如需更新，请重新选择星期和时段。</div>}
          </fieldset>

          {error && (
            <div id="af-error" role="alert" style={{ color: '#ff8a96', fontSize: 12, marginBottom: 8 }}>
              {error}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button type="button" className="cmd tiny" onClick={() => twinStore.closeProfileModal()}>
              取消
            </button>
            <button type="submit" className="ctrl small go" style={{ padding: '8px 20px' }} disabled={saving}>
              {saving ? '保存中…' : existing ? '保存档案变更' : '提交进入待评估队列'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
