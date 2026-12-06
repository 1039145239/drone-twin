/**
 * 调度模拟器门面层（Phase 1.3 模块化聚合）
 * 聚合 state / pathfinding / dispatch_engine / physics_loop / persistence，对外保持原有 33 个导出完全兼容。
 */

const { state, setTimeScale } = require('./sim/state');
const {
  planSafePath,
  segmentHitsActiveNoFly,
  pointInActiveNoFly,
  manageZone,
} = require('./sim/pathfinding');
const {
  confirmOrder,
  addManualOrder,
  releaseOrderHold,
  cancelOrder,
  markPaymentSucceeded,
  scoreForOrder,
  dispatchManual,
  confirmByB,
  switchToAuto,
  createSplitOrder,
  redispatch,
} = require('./sim/dispatch_engine');
const {
  injectFault,
  setWeatherMeltdown,
  setFleetPolicy,
  fleetBatchCommand,
  droneCommand,
  manualControl,
  injectConflict,
  resolveConflict,
  injectAbort,
} = require('./sim/physics_loop');
const {
  start,
  snapshot,
  setConfirmMode,
  refreshDispatchCostModel,
  createDroneProfile,
  updateProfile,
  judgeProfile,
  getPilotDevices,
  getLedger,
} = require('./sim/persistence');

module.exports = {
  start,
  snapshot,
  state,
  setTimeScale,
  setConfirmMode,
  refreshDispatchCostModel,
  confirmOrder,
  addManualOrder,
  releaseOrderHold,
  cancelOrder,
  markPaymentSucceeded,
  scoreForOrder,
  dispatchManual,
  confirmByB,
  switchToAuto,
  createSplitOrder,
  injectFault,
  setWeatherMeltdown,
  setFleetPolicy,
  fleetBatchCommand,
  createDroneProfile,
  updateProfile,
  judgeProfile,
  getPilotDevices,
  manageZone,
  getLedger,
  droneCommand,
  manualControl,
  injectConflict,
  resolveConflict,
  redispatch,
  injectAbort,
  planSafePath,
  segmentHitsActiveNoFly,
  pointInActiveNoFly,
};
