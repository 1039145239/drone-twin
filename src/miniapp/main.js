// 小程序 H5 端入口：注入 SSE 通信层，绑定各业务模块事件并启动刷新周期
import '../streamBus.js';
import { state, $$, switchTab } from './state.js';
import { bindTrackEvents, startLiveStream } from './trackMap.js';
import { bindAuthEvents, bindMineEvents, loadMe } from './auth.js';
import { bindOrderEvents, loadHome, loadOrders } from './orders.js';
import { isPilotMode, syncPilotPortSelect, loadPilotDevices, bindPilotEvents } from './pilot.js';

$$('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

bindOrderEvents();
bindTrackEvents();
bindAuthEvents();
bindMineEvents();
bindPilotEvents();

loadHome().then(() => { if (isPilotMode()) syncPilotPortSelect(); });
loadMe(true).then((u) => { if (u) loadOrders(); });
startLiveStream();

setInterval(loadOrders, 2500);
setInterval(loadHome, 6000);
setInterval(() => { if (state.user && (state.tab === 'mine' || state.user.certStatus === 'pending')) loadMe(true); }, 5000);
setInterval(() => { if (isPilotMode()) loadPilotDevices(); }, 3000);
