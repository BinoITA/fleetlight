import { describe, it, expect } from 'vitest';
import { agentBaseUrls } from '../agents';

describe('agentBaseUrls', () => {
  it('VPN first, then the registered ip, then the LAN address, without duplicates', () => {
    expect(agentBaseUrls({ ip: '10.0.0.4', vpn_ip: '10.0.0.4', lan_ip: '10.0.0.102', port: 3001 }))
      .toEqual(['http://10.0.0.4:3001', 'http://10.0.0.102:3001']);
    expect(agentBaseUrls({ ip: '10.0.0.156', vpn_ip: '10.0.0.2', lan_ip: '10.0.0.156', port: 3001 }))
      .toEqual(['http://10.0.0.2:3001', 'http://10.0.0.156:3001']);
    expect(agentBaseUrls({ ip: '10.0.0.3', vpn_ip: null, lan_ip: null, port: 3001 }))
      .toEqual(['http://10.0.0.3:3001']);
  });
});
