const test = require('node:test');
const assert = require('node:assert/strict');
const { lanNetworks, allowLanPeer } = require('../server/lib/lan');

test('LAN launcher exposes only private interfaces to their own subnet', () => {
  const networks = lanNetworks({
    WiFi: [{ address: '192.168.31.91', cidr: '192.168.31.91/24' }],
    Ethernet: [{ address: '10.8.2.5', cidr: '10.8.2.5/23' }],
    'vEthernet (WSL)': [{ address: '172.24.208.1', cidr: '172.24.208.1/20' }],
    WAN: [{ address: '203.0.113.4', cidr: '203.0.113.4/24' }],
  });
  assert.deepEqual([...networks.keys()], ['192.168.31.91', '10.8.2.5']);
  assert.ok(allowLanPeer(networks, '127.0.0.1', '127.0.0.1'));
  assert.ok(allowLanPeer(networks, '192.168.31.91', '192.168.31.33'));
  assert.ok(allowLanPeer(networks, '10.8.2.5', '10.8.3.55'));
  assert.equal(allowLanPeer(networks, '192.168.31.91', '192.168.30.8'), false);
  assert.equal(allowLanPeer(networks, '10.8.2.5', '192.168.31.33'), false);
  assert.equal(allowLanPeer(networks, '10.8.2.5', '203.0.113.5'), false);
  assert.equal(allowLanPeer(networks, '203.0.113.4', '203.0.113.5'), false);
});
