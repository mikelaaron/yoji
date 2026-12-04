// Lets the yoji-backend container reach its own public address. The backend checks every signed-in call against
// CONVEX_SITE_ORIGIN (https://<studio>.ts.net:8443/.well-known/openid-configuration), but a container can't reach the
// Studio's Tailscale address. This relay listens on the container network's gateway (192.168.64.1:8443) and passes the
// bytes, still TLS, to `tailscale serve` on the tailnet address, so the backend sees the real certificate.
// entry.sh points the ts.net name at the gateway inside the container. Run by service.sh's relay LaunchAgent.
// Usage: node tailnet-relay.mjs <tailnet-ip>   (listens on 192.168.64.1:8443)
import net from 'node:net';

const target = process.argv[2];
if (!net.isIPv4(target)) {
  console.error('usage: node tailnet-relay.mjs <tailnet-ip>');
  process.exit(2);
}
const GATEWAY = '192.168.64.1';
for (const port of [8443]) {
  net
    .createServer((inbound) => {
      // Only the container network may use it.
      if (!inbound.remoteAddress?.replace(/^::ffff:/, '').startsWith('192.168.64.')) return inbound.destroy();
      const outbound = net.connect(port, target);
      inbound.pipe(outbound).pipe(inbound);
      const close = () => (inbound.destroy(), outbound.destroy());
      inbound.on('error', close);
      outbound.on('error', close);
    })
    .on('error', (e) => {
      console.error(`relay :${port}: ${e.message}`);
      process.exit(1);
    })
    .listen(port, GATEWAY, () => console.log(`relay ${GATEWAY}:${port} → ${target}:${port}`));
}
