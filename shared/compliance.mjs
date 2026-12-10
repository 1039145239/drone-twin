/**
 * 低空物流「合规闸门」正相关清单与用途校验（前后端共用 Single Source of Truth）
 * 对应桂林案例教训：农用无人机须严格限定在农林牧渔生产与农村生活必需物资顺路下行范围内。
 */

export const AGRI_POSITIVE_LIST = [
  // 农产品上行与农业生产物资
  '鲜果农产品', '冷链鲜果', '冷链生鲜', '柑橘果树', '果蔬', '农产品', '农副干货', '水稻', '大棚蔬菜', '玉米油菜',
  '化肥农资', '复合颗粒肥', '尿素追肥', '有机肥', '有机底肥', '水稻直播', '叶面肥药液', '农机具',
  // 植保巡田
  '植保巡田', '病虫害巡检', '苗情长势监测', '墒情多光谱巡查', '果园航拍巡田',
  // 农村生活物资与农资顺路下行（普通包裹）
  '种子', '饲料', '农具配件', '急需药品', '农村日用急需品', '农资包裹', '普通包裹',
];

export const DOWNLINK_CARGO_OPTIONS = ['种子', '饲料', '农具配件', '急需药品'];

export const PATROL_TARGET_OPTIONS = ['果园病虫害巡检', '水稻长势巡田', '大棚墒情监测', '山地农田普查'];

export const PROHIBITED_CARGO_KEYWORDS = [
  '建筑砂石', '砂石', '水泥', '砖块', '钢筋', '商业建材', '装修建材', '建材',
  '工程石料', '商贸快件', '商业广告', '非农', '违禁', '烟花', '易燃易爆', '危险品',
];

const POSITIVE_KEYWORDS = [
  '农', '果', '菜', '稻', '橘', '柑', '麦', '玉米', '油菜', '肥', '药', '种', '饲',
  '农具', '农机', '巡田', '巡检', '监测', '生鲜', '干货', '包裹', '日用', '生活物资',
  '模拟货物', '应急演练', '冷链', '植保', '播撒', '防虫', '茶', '林', '牧', '渔', '鱼', '畜', '禽',
];

export function evaluateCargoPurpose(order) {
  const extra = order?.extra && typeof order.extra === 'object' ? order.extra : {};
  const serviceType = String(extra.serviceType || 'lift').toLowerCase();
  const cargoText = [
    extra.cargoName,
    extra.crop,
    extra.material,
    extra.remark,
    extra.purposeNote,
  ]
    .filter((v) => v != null && String(v).trim() !== '')
    .join(' ');

  if (extra.purposeBlocked === true) {
    const label = String(extra.cargoName || extra.crop || '非农商贸物资');
    return {
      ok: false,
      status: 'blocked',
      category: '非农违规用途',
      cargo: label,
      reason: `用途不合规：${label} 不在农林牧渔/农村生活必需清单内（桂林案例红线·直接拦截）`,
    };
  }

  const hitBad = PROHIBITED_CARGO_KEYWORDS.find((kw) => cargoText.includes(kw));
  if (hitBad) {
    return {
      ok: false,
      status: 'blocked',
      category: '非农违规用途',
      cargo: hitBad,
      reason: `用途不合规：「${hitBad}」不在农林牧渔/农村生活必需正相关清单内（桂林案例红线·直接拦截）`,
    };
  }

  if (['spray', 'spread', 'patrol', 'downlink'].includes(serviceType)) {
    const svcLabel =
      serviceType === 'spray'
        ? '无人机打药'
        : serviceType === 'spread'
          ? '无人机撒肥'
          : serviceType === 'patrol'
            ? '植保巡田'
            : '农村生活物资与农资顺路下行';
    return {
      ok: true,
      status: 'pass',
      category: svcLabel,
      cargo: String(extra.cargoName || extra.crop || svcLabel),
      reason: `合规放行：${svcLabel}（农林牧渔与农村生活必需正相关清单）`,
    };
  }

  const trimmed = cargoText.trim();
  if (!trimmed) {
    return {
      ok: true,
      status: 'pass',
      category: '农产品/农资吊运',
      cargo: '农用物资',
      reason: '合规放行：默认农林牧渔生产转运清单',
    };
  }

  const hitGood =
    AGRI_POSITIVE_LIST.find((item) => trimmed.includes(item)) ||
    POSITIVE_KEYWORDS.find((kw) => trimmed.includes(kw));
  if (hitGood) {
    return {
      ok: true,
      status: 'pass',
      category: '农林牧渔正相关清单',
      cargo: String(extra.cargoName || extra.crop || hitGood),
      reason: `合规放行：物资命中农林牧渔/农村生活正相关清单（${hitGood}）`,
    };
  }

  const rawLabel = String(extra.cargoName || extra.crop || trimmed).slice(0, 20);
  return {
    ok: false,
    status: 'blocked',
    category: '未列入正相关清单',
    cargo: rawLabel,
    reason: `用途不合规：「${rawLabel}」未列入农林牧渔/农村生活必需正相关清单（直接拦截）`,
  };
}
