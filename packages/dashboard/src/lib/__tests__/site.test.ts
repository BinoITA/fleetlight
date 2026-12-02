import { describe, it, expect } from 'vitest';
import { groupBySite, siteLabel } from '../site';
import { parseSiteInput } from '../siteInput';

const m = (id: string, site?: string | null) => ({ id, site });

describe('siteLabel', () => {
  it('shows the tag as given, trimmed', () => {
    expect(siteLabel('cloud')).toBe('cloud');
    expect(siteLabel('  Lab 2 ')).toBe('Lab 2');
  });

  it('is null for a missing or blank tag', () => {
    expect(siteLabel(undefined)).toBeNull();
    expect(siteLabel(null)).toBeNull();
    expect(siteLabel('   ')).toBeNull();
  });
});

describe('groupBySite', () => {
  it('one unlabelled section when every machine shares a site (or none has one)', () => {
    expect(groupBySite([m('mac-studio'), m('gpu-box-1')], x => x.site))
      .toEqual([{ label: null, items: [m('mac-studio'), m('gpu-box-1')] }]);
    expect(groupBySite([m('mac-studio', 'lab'), m('gpu-box-1', 'lab')], x => x.site))
      .toEqual([{ label: null, items: [m('mac-studio', 'lab'), m('gpu-box-1', 'lab')] }]);
  });

  it('untagged first, then tags A–Z, keeping the order inside each section', () => {
    const out = groupBySite([
      m('gateway-box', 'cloud'), m('mac-studio', 'lab'), m('old-box'), m('gpu-box-2', 'cloud'), m('edge-node', 'lab'),
    ], x => x.site);
    expect(out.map(s => [s.label, s.items.map(i => i.id)])).toEqual([
      ['No site', ['old-box']],
      ['cloud', ['gateway-box', 'gpu-box-2']],
      ['lab', ['mac-studio', 'edge-node']],
    ]);
  });

  it('gives no tag a special meaning: any free text is its own section', () => {
    const out = groupBySite([m('a', 'rack 10'), m('b', 'rack 2'), m('c', 'Zürich')], x => x.site);
    expect(out.map(s => s.label)).toEqual(['rack 2', 'rack 10', 'Zürich']);
  });

  it('treats a blank tag as untagged', () => {
    const out = groupBySite([m('a', ' '), m('b', 'lab')], x => x.site);
    expect(out.map(s => [s.label, s.items.map(i => i.id)])).toEqual([['No site', ['a']], ['lab', ['b']]]);
  });

  it('returns nothing for no items', () => {
    expect(groupBySite([], () => null)).toEqual([]);
  });
});

describe('parseSiteInput', () => {
  it('leaves the site alone when absent', () => {
    expect(parseSiteInput(undefined)).toEqual({ ok: true, site: undefined });
    expect(parseSiteInput(null)).toEqual({ ok: true, site: undefined });
  });

  it('clears it on a blank string', () => {
    expect(parseSiteInput('  ')).toEqual({ ok: true, site: '' });
  });

  it('accepts any tag as given, trimmed', () => {
    expect(parseSiteInput(' cloud ')).toEqual({ ok: true, site: 'cloud' });
    expect(parseSiteInput('invalid')).toEqual({ ok: true, site: 'invalid' });
  });

  it('rejects non-strings and values that are not a tag', () => {
    expect(parseSiteInput(3)).toEqual({ ok: false });
    expect(parseSiteInput('<b>x</b>')).toEqual({ ok: false });
    expect(parseSiteInput('x'.repeat(33))).toEqual({ ok: false });
  });
});
