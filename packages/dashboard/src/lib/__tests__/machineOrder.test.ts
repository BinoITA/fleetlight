import { describe, it, expect } from 'vitest';
import { compareMachines, sortMachines } from '../machineOrder';

const m = (id: string, name: string) => ({ id, name });

describe('compareMachines / sortMachines', () => {
  // A synthetic fleet in the order the API returns it (SQL `ORDER BY name`,
  // byte order): capitals first, the lowercase name last.
  const apiOrder = [
    m('edge-node', 'Edge Node'),
    m('gpu-box-1', 'GPU Box 1'),
    m('gpu-box-10', 'GPU Box 10'),
    m('gpu-box-2', 'GPU Box 2'),
    m('mac-studio', 'Mac Studio'),
    m('gateway-box', 'gateway box'),
  ];

  it('sorts by name A–Z, letters before case, numbers by value', () => {
    expect(sortMachines(apiOrder).map(x => x.id)).toEqual([
      'edge-node', 'gateway-box', 'gpu-box-1', 'gpu-box-2', 'gpu-box-10', 'mac-studio',
    ]);
  });

  it('ignores the id when names differ', () => {
    expect(sortMachines([m('a-zeta', 'Zeta box'), m('z-alpha', 'Alpha box')]).map(x => x.id))
      .toEqual(['z-alpha', 'a-zeta']);
  });

  it('orders numbers in names by value', () => {
    expect(sortMachines([m('box-10', 'Box #10'), m('box-2', 'Box #2')]).map(x => x.name)).toEqual(['Box #2', 'Box #10']);
  });

  it('sorts by letter, not byte, so a lowercase name sits among the capitalised ones', () => {
    // Byte order puts every capital first: Edge…, Mac…, gpu…, zed.
    expect(sortMachines([m('mac-studio', 'Mac Studio'), m('zed', 'zed box'), m('gpu-box-1', 'gpu box 1'), m('edge-node', 'Edge Node')]).map(x => x.id))
      .toEqual(['edge-node', 'gpu-box-1', 'mac-studio', 'zed']);
  });

  it('breaks a name tie by id', () => {
    expect(compareMachines(m('b', 'Same'), m('a', 'Same'))).toBeGreaterThan(0);
    expect(compareMachines(m('a', 'Same'), m('a', 'Same'))).toBe(0);
  });

  it('returns a sorted copy and leaves the input alone', () => {
    const input = [m('gpu-box-2', 'GPU Box 2'), m('mac-studio', 'Mac Studio'), m('edge-node', 'Edge Node')];
    const out = sortMachines(input);
    expect(out.map(x => x.id)).toEqual(['edge-node', 'gpu-box-2', 'mac-studio']);
    expect(input.map(x => x.id)).toEqual(['gpu-box-2', 'mac-studio', 'edge-node']);
  });
});
