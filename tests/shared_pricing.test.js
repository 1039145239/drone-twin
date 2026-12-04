const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { PRICING_RULES, SERVICE_LABELS, haversineKm, estimateOrderPricing } = require('../shared/pricing.mjs');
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

    const liftEst = estimateOrderPricing({ serviceType: 'lift', weightKg: 25, km: 5, priority: 'normal', includeUrgentForLift: false });
    // 80 + (25-5)*5 + (5-3)*7 = 80 + 100 + 14 = 194
    assert.equal(liftEst.total, 194);
    assert.equal(
      orderQuote({ from_port: 'P04', to_port: 'P05', weight_kg: 25, priority: 'normal', extra: { serviceType: 'lift', km: 5 } }, portMap),
      liftEst.total
    );

    const spreadEst = estimateOrderPricing({ serviceType: 'spread', acreage: 20, fertilizerKg: 50, priority: 'normal' });
    // 25 + 20 * 11 + 50 * 0.4 = 25 + 220 + 20 = 265
    assert.equal(spreadEst.total, 265);
  });
});
