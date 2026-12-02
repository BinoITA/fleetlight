import { describe, it, expect } from 'vitest';
import { endpointHost, endpointUrl } from '../endpointHost';

describe('endpointHost', () => {
  it('dials mac-studio on its VPN IP, since its agent registers loopback', () => {
    expect(endpointHost({ vpnIp: '10.0.0.2', ip: '127.0.0.1' })).toBe('10.0.0.2');
  });

  it('prefers the VPN IP over the LAN IP (edge-node)', () => {
    expect(endpointHost({ vpnIp: '10.0.0.3', ip: '10.0.0.116', lanIp: '10.0.0.116' })).toBe('10.0.0.3');
  });

  it('dials gpu-box-1 on the address it registered', () => {
    expect(endpointHost({ vpnIp: '10.0.0.4', ip: '10.0.0.4', lanIp: '10.0.0.136' })).toBe('10.0.0.4');
    expect(endpointHost({ ip: '10.0.0.136' })).toBe('10.0.0.136');
  });

  it('falls back to the LAN IP when the other two are loopback', () => {
    expect(endpointHost({ vpnIp: '127.0.0.1', ip: '::1', lanIp: '10.0.0.134' })).toBe('10.0.0.134');
  });

  it('keeps the agent IP as-is when nothing better is known', () => {
    // An agent behind an SSH tunnel registers 127.0.0.1 for both addresses.
    expect(endpointHost({ ip: '127.0.0.1' })).toBe('127.0.0.1');
    expect(endpointHost({ vpnIp: null, ip: '127.0.0.1', lanIp: null })).toBe('127.0.0.1');
  });

  it('ignores a loopback VPN IP', () => {
    expect(endpointHost({ vpnIp: '127.0.0.1', ip: '10.0.0.116' })).toBe('10.0.0.116');
  });

  it('accepts an IPv6 address', () => {
    expect(endpointHost({ vpnIp: '2001:db8::10', ip: '127.0.0.1' })).toBe('2001:db8::10');
  });
});

describe('endpointUrl', () => {
  it('joins an IPv4 host and port', () => {
    expect(endpointUrl('203.0.113.10', 8072)).toBe('203.0.113.10:8072');
  });

  it('brackets an IPv6 host', () => {
    expect(endpointUrl('2001:db8::10', 8082)).toBe('[2001:db8::10]:8082');
    expect(endpointUrl('::1', 8082)).toBe('[::1]:8082');
  });

  it('does not double-bracket an already bracketed IPv6 host', () => {
    expect(endpointUrl('[2001:db8::10]', 8082)).toBe('[2001:db8::10]:8082');
  });

  it('leaves a hostname alone', () => {
    expect(endpointUrl('localhost', 3030)).toBe('localhost:3030');
  });
});
