const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { PRICING_RULES, SERVICE_LABELS, haversineKm, estimateOrderPricing } = require('../shared/pricing.mjs');
const { evaluateCargoPurpose } = require('../shared/compliance.mjs');
const { calcSettlementDetail, orderQuote } = require('../server/order_pricing');

describe('Shared Pricing Rules (Single Source of Truth)', () => {
  it('computes identical lift, spray, and spread quotes for miniapp estimate and backend order settlement', () => {
    const portA = { id: 'P04', lon: 106.013, lat: 31.464 };
    const portB = { id: 'P05', lon: 106.018, lat: 31.472 };
    const portMap = new Map([['P04', portA], ['P05', portB]]);
    const km = haversineKm(portA, portB);
    assert.ok(km > 0.5 && km < 2.0);
    assert.equal(SERVICE_LABELS.lift, PRICING_RULES.lift.label);

    const sprayEst = estimateOrderPricing({ serviceType: 'spray', acreage: 12, km, priority: 'urgent' });
    // 30 + 12 * 14 + 25 = 223
    assert.equal(sprayEst.total, 223);
    assert.equal(sprayEst.roundedTotal, 223);

    const settleSpray = calcSettlementDetail(
      { from_port: 'P04', to_port: 'P05', weight_kg: 30, priority: 'urgent', extra: { serviceType: 'spray', acreage: 12 } },
      portMap
    );
    assert.equal(settleSpray.total, sprayEst.total);

    const liftMinEst = estimateOrderPricing({ serviceType: 'lift', weightKg: 5, km: 2, priority: 'normal', includeUrgentForLift: false });
    // 5kg 起步最低 50 元
    assert.equal(liftMinEst.total, 50);

    const liftEst = estimateOrderPricing({ serviceType: 'lift', weightKg: 25, km: 5, priority: 'normal', includeUrgentForLift: false });
    // 50 + (25-5)*5 + (5-3)*7 = 50 + 100 + 14 = 164
    assert.equal(liftEst.total, 164);
    assert.equal(
      orderQuote({ from_port: 'P04', to_port: 'P05', weight_kg: 25, priority: 'normal', extra: { serviceType: 'lift', km: 5 } }, portMap),
      liftEst.total
    );

    const spreadEst = estimateOrderPricing({ serviceType: 'spread', acreage: 20, fertilizerKg: 50, priority: 'normal' });
    // 25 + 20 * 11 + 50 * 0.4 = 25 + 220 + 20 = 265
    assert.equal(spreadEst.total, 265);

    const patrolEst = estimateOrderPricing({ serviceType: 'patrol', acreage: 18, km, priority: 'normal' });
    // 20 + 18 * 5 = 110
    assert.equal(patrolEst.total, 110);
    assert.equal(SERVICE_LABELS.patrol, '植保巡田');

    const downlinkEst = estimateOrderPricing({ serviceType: 'downlink', weightKg: 5, km: 9.2, priority: 'normal' });
    // 15 + (5-3) * 2 = 19 (no dedicated distance surcharge for return piggyback)
    assert.equal(downlinkEst.total, 19);
    assert.equal(SERVICE_LABELS.downlink, '顺路下行包裹');
    assert.equal(
      orderQuote({ from_port: 'P04', to_port: 'P05', weight_kg: 5, priority: 'normal', extra: { serviceType: 'downlink' } }, portMap),
      19
    );
  });

  it('enforces the agri/rural-essential positive list and blocks non-agri cargo (Guilin case)', () => {
    assert.equal(evaluateCargoPurpose({ extra: { serviceType: 'downlink', crop: '种子' } }).ok, true);
    assert.equal(evaluateCargoPurpose({ extra: { serviceType: 'downlink', crop: '急需药品' } }).ok, true);
    assert.equal(evaluateCargoPurpose({ extra: { serviceType: 'patrol', crop: '果园病虫害巡检' } }).ok, true);
    const blocked = evaluateCargoPurpose({ extra: { serviceType: 'lift', cargoName: '商业建筑砂石' } });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /用途不合规/);
  });
});
