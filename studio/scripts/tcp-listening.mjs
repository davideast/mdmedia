import net from 'node:net';

/**
 * Whether something accepts connections on a loopback port. Some hosts (WSL with
 * mirrored networking) never answer for an unused port, so no answer means unused.
 */
export function isTcpListening(targetPort, { timeoutMs = 1_000, connect = net.connect } = {}) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: Number(targetPort) });
    const finish = (listening) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(listening);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
