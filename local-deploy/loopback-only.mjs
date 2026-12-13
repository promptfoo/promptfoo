import { Server } from 'node:net';

// The upstream viewer does not expose a host option. Keep this local deployment
// on loopback without changing the upstream application sources.
const originalListen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  if (typeof args[0] === 'number' && Number(args[0]) === 15500) {
    if (typeof args[1] === 'function' || args[1] === undefined) {
      args.splice(1, 0, '127.0.0.1');
    }
  }
  return originalListen.apply(this, args);
};
