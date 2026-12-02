import { describe, it, expect } from 'vitest';
import { isLoopback, machineAddress } from '../machineAddress';

describe('isLoopback', () => {
  it('matches 127.0.0.0/8, ::1 and localhost', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', 'localhost', 'LOCALHOST', '::ffff:127.0.0.1']) {
      expect(isLoopback(a)).toBe(true);
    }
  });

  it('leaves real addresses alone', () => {
    for (const a of ['10.0.0.2', '10.0.0.116', '10.127.0.1', '1.127.0.0', 'fe80::1', '::ffff:10.0.0.116']) {
      expect(isLoopback(a)).toBe(false);
    }
  });
});

describe('machineAddress', () => {
  it('shows the LAN address with the VPN one below it', () => {
    expect(machineAddress({ ip: '10.0.0.116', vpnIp: '10.0.0.3' }))
      .toEqual({ address: '10.0.0.116', kind: 'ip', vpnIp: '10.0.0.3', note: null });
  });

  it('drops the VPN line when it repeats the address', () => {
    expect(machineAddress({ ip: '10.0.0.4', vpnIp: '10.0.0.4' }))
      .toEqual({ address: '10.0.0.4', kind: 'ip', vpnIp: null, note: null });
  });

  it('promotes the VPN address when the agent advertises loopback', () => {
    // mac-studio: the agent runs on the dashboard host and registers as 127.0.0.1.
    expect(machineAddress({ ip: '127.0.0.1', vpnIp: '10.0.0.2' }))
      .toEqual({ address: '10.0.0.2', kind: 'vpn', vpnIp: null, note: null });
  });

  it('drops a loopback VPN address', () => {
    expect(machineAddress({ ip: '10.0.0.116', vpnIp: '127.0.0.1' }))
      .toEqual({ address: '10.0.0.116', kind: 'ip', vpnIp: null, note: null });
  });

  it('says "local" for an agent reached through a tunnel (loopback only)', () => {
    expect(machineAddress({ ip: '127.0.0.1', vpnIp: '127.0.0.1' }))
      .toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
    expect(machineAddress({ ip: '::1' }))
      .toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
  });

  it('keeps a real private address as the agent IP', () => {
    expect(machineAddress({ ip: '10.0.0.232', vpnIp: '10.0.0.232' }))
      .toEqual({ address: '10.0.0.232', kind: 'ip', vpnIp: null, note: null });
  });

  it('says "local" for a machine with only a loopback or empty address', () => {
    expect(machineAddress({ ip: '127.0.0.1' })).toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
    expect(machineAddress({ ip: '', vpnIp: undefined })).toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
    expect(machineAddress({ ip: '127.0.0.1', lanIp: undefined })).toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
    expect(machineAddress({ ip: '127.0.0.1', lanIp: '127.0.0.1' })).toEqual({ address: null, kind: null, vpnIp: null, note: 'local' });
  });

  // Display only: the dashboard still dials the registered ip (lib/agents.ts).
  it('shows the LAN address the agent reports when it registered loopback', () => {
    // An agent on the dashboard's own host registers 127.0.0.1.
    expect(machineAddress({ ip: '127.0.0.1', lanIp: '10.0.0.21' }))
      .toEqual({ address: '10.0.0.21', kind: 'ip', vpnIp: null, note: null });
    expect(machineAddress({ ip: '::1', lanIp: '10.0.0.22' }))
      .toEqual({ address: '10.0.0.22', kind: 'ip', vpnIp: null, note: null });
    // With a VPN address too: the LAN one first, the VPN one below it.
    expect(machineAddress({ ip: '127.0.0.1', vpnIp: '10.0.0.3', lanIp: '10.0.0.21' }))
      .toEqual({ address: '10.0.0.21', kind: 'ip', vpnIp: '10.0.0.3', note: null });
  });

  it('ignores lanIp when the registered ip is a real address', () => {
    expect(machineAddress({ ip: '10.0.0.116', lanIp: '10.0.0.50' }))
      .toEqual({ address: '10.0.0.116', kind: 'ip', vpnIp: null, note: null });
    expect(machineAddress({ ip: '10.0.0.116', vpnIp: '10.0.0.3', lanIp: '10.0.0.50' }))
      .toEqual({ address: '10.0.0.116', kind: 'ip', vpnIp: '10.0.0.3', note: null });
  });
});
