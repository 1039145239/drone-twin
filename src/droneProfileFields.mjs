export const deviceModels = [
  { name: 'DJI T100S', payload: 50, unitCost: 24 },
  { name: 'DJI FlyCart 30', payload: 30, unitCost: 18 },
  { name: 'XAG P150', payload: 60, unitCost: 30 },
];

export function defaultUnitCostForModel(model, maxPayloadKg = 50) {
  const key = String(model || '').trim().toLowerCase();
  const matched = deviceModels.find((m) => m.name.toLowerCase() === key);
  if (matched) return matched.unitCost;
  if (key.includes('flycart') || key.includes('fc30')) return 18;
  if (key.includes('p150') || key.includes('xag')) return 30;
  if (key.includes('t100')) return 24;
  const payload = Number(maxPayloadKg);
  if (Number.isFinite(payload)) {
    if (payload <= 35) return 18;
    if (payload >= 55) return 30;
  }
  return 24;
}

export const profileNumbers = {
  maxPayloadKg: { label: '最大载重', min: 5, max: 120, decimals: 1 },
  radiusKm: { label: '作业半径', min: 1, max: 15, decimals: 1 },
  batteryCycles: { label: '电池循环次数', min: 0, max: 32767, decimals: 0 },
  unitCost: { label: '档案参考成本', min: 0, max: 99999.9, decimals: 1 },
  ageYears: { label: '机龄', min: 0.1, max: 999.9, decimals: 1 },
  opsDays: { label: '作业天数', min: 0, max: 2147483647, decimals: 0 },
  healthScore: { label: '健康分', min: 0, max: 100, decimals: 1 },
  lossScore: { label: '损耗分', min: 0, max: 100, decimals: 1 },
  opsScore: { label: '运维分', min: 0, max: 100, decimals: 1 },
};

export const profileText = {
  droneId: { label: '无人机编号', max: 16 },
  pilotName: { label: '飞手姓名', max: 32, required: true },
  pilotPhone: { label: '联系方式', max: 24, required: true },
  model: { label: '机型', max: 32, required: true },
  homePort: { label: '常驻起降点', max: 16, required: true },
  preferredRoutes: { label: '常跑线路', max: 96 },
  insuranceExpiry: { label: '保险到期日', max: 10 },
  lastMaint: { label: '上次维保日期', max: 10 },
  uomRegNo: { label: 'UOM 实名登记号', max: 48 },
  pilotCertNo: { label: '操控员资质证号', max: 48 },
};

export function profileNumber(value) {
  if (typeof value === 'number' || (typeof value === 'string' && value.trim())) return Number(value);
  return NaN;
}

const businessDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function profileFieldError(field, value, today = businessDate.format()) {
  const number = profileNumbers[field];
  if (number) {
    const { label, min, max, decimals } = number;
    const parsed = profileNumber(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) return `${label}须在 ${min} 至 ${max} 之间`;
    if (Number(parsed.toFixed(decimals)) !== parsed) return decimals ? `${label}最多保留 ${decimals} 位小数` : `${label}须为整数`;
    return '';
  }

  const rule = profileText[field];
  if (!rule) return '';
  if (typeof value !== 'string') return `${rule.label}格式无效`;
  if (!value) return rule.required ? `请填写${rule.label}` : '';
  if ([...value].length > rule.max) return `${rule.label}不能超过 ${rule.max} 个字符`;
  if (field !== 'preferredRoutes' && /[<>]/.test(value)) return `${rule.label}不能包含尖括号`;
  if (field === 'droneId' && !/^[a-z\d][a-z\d_-]*$/i.test(value)) return '无人机编号请使用字母、数字、连字符或下划线，并以字母或数字开头';
  if (field === 'pilotPhone') {
    const phone = value.replace(/[\s()-]/g, '');
    if (!/^\+?\d{7,15}$/.test(phone) && !/^\d{3}\*{4}\d{4}$/.test(phone)) return '请填写有效的手机或座机号码';
  }
  if (field === 'insuranceExpiry' || field === 'lastMaint') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${rule.label}格式无效`;
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) return `${rule.label}不是有效日期`;
    if (field === 'lastMaint' && value > today) return '上次维保日期不能晚于今天';
  }
  return '';
}
