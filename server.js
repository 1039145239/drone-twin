// 兼容入口：静态网关与 API/SSE 已合流至 server/index.js（默认单端口 5180）
console.log('[drone-twin] 静态资源与后端 API 已合流为单端口服务，正在启动 server/index.js ...');
require('./server/index.js');
