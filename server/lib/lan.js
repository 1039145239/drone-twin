const { networkInterfaces } = require('node:os');
const { BlockList, isIPv4 } = require('node:net');

const privateV4 = new BlockList();
privateV4.addSubnet('10.0.0.0', 8);
privateV4.addSubnet('172.16.0.0', 12);
privateV4.addSubnet('192.168.0.0', 16);

function lanNetworks(interfaces = networkInterfaces()) {
  const networks = new Map();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (/^(vEthernet|VMware|VirtualBox|docker|br-|WSL|Tailscale|Loopback)/i.test(name)) continue;
    for (const { address, cidr, internal } of entries || []) {
      if (internal || !isIPv4(address) || !privateV4.check(address) || !cidr) continue;
      const prefix = Number(cidr.split('/')[1]);
      if (!Number.isInteger(prefix) || prefix < 1 || prefix >= 32) continue;
      const subnet = new BlockList();
      subnet.addSubnet(address, prefix);
      networks.set(address, subnet);
    }
  }
  return networks;
}

// Compare the actual TCP peers, independent of Host and forwarded headers.
function allowLanPeer(networks, local, remote) {
  if (local === '127.0.0.1') return remote === '127.0.0.1';
  return isIPv4(remote) && privateV4.check(remote) && networks.get(local)?.check(remote) === true;
}

module.exports = { lanNetworks, allowLanPeer };
