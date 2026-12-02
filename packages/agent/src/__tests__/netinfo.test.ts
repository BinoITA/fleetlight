import { describe, it, expect } from 'vitest';
import type { NetworkInterfaceInfo } from 'os';
import { AgentRegistrationSchema } from '@fleetlight/shared';
import { pickLanIp, siteFromEnv } from '../netinfo.js';

const v4 = (address: string): NetworkInterfaceInfo => ({ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` });

describe('pickLanIp', () => {
  it('gpu-box-1: Wi-Fi LAN address, not wg0/docker/bridges', () => {
    expect(pickLanIp({
      wg0: [v4('10.0.0.4')], docker0: [v4('172.17.0.1')], 'br-27eb4a62edf6': [v4('172.18.0.1')], wlan0: [v4('10.0.0.102')],
    })).toBe('10.0.0.102');
  });

  it('mac-studio: en1, not the WireGuard utun', () => {
    expect(pickLanIp({ utun4: [v4('10.0.0.2')], en1: [v4('10.0.0.156')], lo0: [{ ...v4('127.0.0.1'), internal: true }] })).toBe('10.0.0.156');
  });

  it('none when only overlays exist', () => {
    expect(pickLanIp({ wg0: [v4('10.0.0.4')] })).toBeUndefined();
  });
});

describe('siteFromEnv', () => {
  it('the trimmed tag from MACHINE_SITE', () => {
    expect(siteFromEnv({ MACHINE_SITE: ' cloud\n' })).toBe('cloud');
  });

  it('free text: spaces, dots, dashes and non-ASCII letters', () => {
    expect(siteFromEnv({ MACHINE_SITE: 'rack 2.b_east-1' })).toBe('rack 2.b_east-1');
    expect(siteFromEnv({ MACHINE_SITE: 'Zürich' })).toBe('Zürich');
  });

  it('none when unset, empty or whitespace', () => {
    expect(siteFromEnv({})).toBeUndefined();
    expect(siteFromEnv({ MACHINE_SITE: '' })).toBeUndefined();
    expect(siteFromEnv({ MACHINE_SITE: '  \t' })).toBeUndefined();
  });

  it('rejects markup, separators and over-long values (a label, never a payload)', () => {
    expect(siteFromEnv({ MACHINE_SITE: '<b>lab</b>' })).toBeUndefined();
    expect(siteFromEnv({ MACHINE_SITE: 'lab;rm' })).toBeUndefined();
    expect(siteFromEnv({ MACHINE_SITE: 'x'.repeat(33) })).toBeUndefined();
  });

  it('what it accepts, the dashboard schema keeps', () => {
    for (const site of ['lab', 'cloud', 'rack 2.b_east-1']) {
      expect(AgentRegistrationSchema.shape.site.parse(siteFromEnv({ MACHINE_SITE: site }))).toBe(site);
    }
  });
});
