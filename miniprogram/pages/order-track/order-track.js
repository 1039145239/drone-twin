const api = require('../../utils/api');

const STAGE_TEXT = {
  pending: '正在通知附近飞手与机巢调度',
  assigned: '已派单，无人机准备垂直起飞',
  takeoff: '无人机正在垂直起飞攀升',
  to_pickup: '正在飞往装货起飞点',
  loading: '已到达起飞点装货中',
  to_dest: '无人机正全速飞往目的地',
  delivering: '已到达作业地点现场作业中',
  delivered: '作业已完成，无人机安全返航',
  cancelled: '订单已取消',
  partial: '合运部分取消，等待人工处理',
};

Page({
  data: {
    orderId: '',
    order: null,
    centerLon: 106.01,
    centerLat: 31.472,
    mapScale: 16,
    markers: [],
    polyline: [],
    includePoints: [],
    distBadge: '距终点 -- m',
    stageTitle: '正在获取飞行轨迹...',
    etaText: '正在连接 3D 实时仿真平台',
    distNum: '--',
    distUnit: '距终点 (米)',
    progressPct: 8,
    droneText: '--',
    altSpdText: '-- m · -- m/s',
    battText: '--%',
    routeText: '航线加载中...',
  },

  onLoad(options) {
    this.setData({ orderId: options.id || '' });
  },

  onShow() {
    this.refreshTrack();
    this._timer = setInterval(() => this.refreshTrack(), 1000);
  },

  onHide() {
    clearInterval(this._timer);
  },

  onUnload() {
    clearInterval(this._timer);
  },

  onRefreshNow() {
    this.refreshTrack();
  },

  async refreshTrack() {
    if (!this.data.orderId) return;
    try {
      const res = await api.getTrack(this.data.orderId);
      const o = res.order;
      const d = res.drone;
      const t = res.tracking || {};
      const fromPt = o.from;
      const toPt = o.to;

      const postponed = o.status === 'weather_postponed';
      const transfer = o.status === 'land_transfer';
      const stageKey = o.status === 'delivered' ? 'delivered' : (d && (d.stage || d.status)) || o.status;
      const distM = o.status === 'delivered' ? 0 : t.distToDestM;
      const distNum = distM == null ? '--' : distM >= 1000 ? (distM / 1000).toFixed(2) : String(Math.round(distM));
      const distUnit = distM != null && distM >= 1000 ? '距终点 (公里)' : '距终点 (米)';
      const distShort = distM == null ? '待起飞' : distM >= 1000 ? `${(distM / 1000).toFixed(2)}km` : `${Math.round(distM)}m`;

      const markers = [
        {
          id: 1,
          longitude: fromPt.lon,
          latitude: fromPt.lat,
          width: 24,
          height: 24,
          callout: { content: `起：${fromPt.name}`, color: '#ffffff', bgColor: '#0f524a', padding: 6, borderRadius: 8, display: 'ALWAYS' },
        },
        {
          id: 2,
          longitude: toPt.lon,
          latitude: toPt.lat,
          width: 24,
          height: 24,
          callout: { content: `终：${toPt.name}`, color: '#ffffff', bgColor: '#e67e22', padding: 6, borderRadius: 8, display: 'ALWAYS' },
        },
      ];

      const includePoints = [
        { longitude: fromPt.lon, latitude: fromPt.lat },
        { longitude: toPt.lon, latitude: toPt.lat },
      ];

      const polyline = [
        {
          points: [
            { longitude: fromPt.lon, latitude: fromPt.lat },
            { longitude: toPt.lon, latitude: toPt.lat },
          ],
          color: '#FFFFFFCC',
          width: 4,
          dottedLine: true,
        },
      ];

      if (d && Number.isFinite(d.lon) && Number.isFinite(d.lat)) {
        includePoints.push({ longitude: d.lon, latitude: d.lat });
        markers.push({
          id: 3,
          longitude: d.lon,
          latitude: d.lat,
          width: 28,
          height: 28,
          rotate: d.heading || 0,
          callout: {
            content: o.status === 'delivered' ? `${d.id} · 已完成` : `${d.id} · 距终点 ${distShort}`,
            color: '#ffffff',
            bgColor: '#0b3b36',
            padding: 8,
            borderRadius: 12,
            display: 'ALWAYS',
          },
        });
        polyline.push({
          points: [
            { longitude: d.lon, latitude: d.lat },
            { longitude: toPt.lon, latitude: toPt.lat },
          ],
          color: '#FF9F1CFF',
          width: 5,
        });
      }

      this.setData({
        order: o,
        centerLon: d ? d.lon : toPt.lon,
        centerLat: d ? d.lat : toPt.lat,
        markers,
        polyline,
        includePoints,
        distBadge: postponed ? '等待调度安排' : transfer ? '已转陆运' : o.status === 'delivered' ? '已送达' : `距终点 ${distShort}`,
        stageTitle: postponed ? '气象停飞' : transfer ? '地面接驳中' : o.splitCount > 1 && t.stageLabel ? t.stageLabel : STAGE_TEXT[stageKey] || '无人机实时执行中',
        etaText:
          postponed || transfer ? t.stageLabel :
          o.status === 'delivered'
            ? '任务已完成，感谢使用翼联新农'
            : t.etaSec != null
            ? `预计约 ${t.etaSec} 秒到达作业终点`
            : '正在规划安全低空航线...',
        distNum,
        distUnit,
        progressPct: t.progressPct || 8,
        droneText: postponed || transfer ? '暂停飞行' : d ? `${d.id} (T100S)` : '智能匹配中',
        altSpdText: d ? `${Math.round(d.alt || 0)}m · ${(d.speedMps || 0).toFixed(1)}m/s` : '--',
        battText: d ? `${Math.round(d.battery || 100)}%` : '--%',
        routeText: `${fromPt.name} → ${o.plotName || toPt.name} · ¥${o.amount}`,
      });
    } catch (e) {}
  },
});
