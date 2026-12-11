import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VAULT_LIST_SEARCH_THRESHOLD, sortVaultsByName, searchVaults, vaultFolderHint, pickRecentVaults } from '../src/utils/vaultList.ts';

const eq = assert.deepStrictEqual;
const v = (name: string, path = `/tmp/${name}`) => ({ id: name, name, path });
const names = (xs: { name: string }[]) => xs.map((x) => x.name);

describe('sortVaultsByName', () => {
  it('拉丁字母和数字开头的在前，其余在后', () => eq(names(sortVaultsByName([v('数学'), v('test'), v('3D 建模'), v('AI')])), ['3D 建模', 'AI', 'test', '数学']));
  it('中文按拼音，英文不区分大小写', () => eq(names(sortVaultsByName([v('资治通鉴'), v('史记-rebuild'), v('fakao-xingfa'), v('Digital'), v('英语写作'), v('易经'), v('诗词赏析')])), ['Digital', 'fakao-xingfa', '诗词赏析', '史记-rebuild', '易经', '英语写作', '资治通鉴']));
  it('数字按数值', () => eq(names(sortVaultsByName([v('高中数学10'), v('高中数学2')])), ['高中数学2', '高中数学10']));
  it('不改入参；同名的保持原顺序', () => {
    const input = [v('test', '/a/test'), v('test', '/b/test'), v('aaa')];
    eq(sortVaultsByName(input).map((x) => x.path), ['/tmp/aaa', '/a/test', '/b/test']);
    eq(input.map((x) => x.path), ['/a/test', '/b/test', '/tmp/aaa']);
  });
  it('缺字段的对象不抛错', () => eq(names(sortVaultsByName([{ name: 'b' }, { name: 'a' }])), ['a', 'b']));
});

describe('searchVaults', () => {
  const vaults = [v('高中数学', '/tmp/高中数学'), v('数学笔记', '/tmp/shuxue-note'), v('笔记-数学', '/tmp/notes'), v('物理', '/tmp/数学-资料/物理'), v('e2e-VLS-01', '/tmp/e1')];
  it('空白关键词不过滤', () => eq(searchVaults(vaults, '  '), []));
  it('开头 > 包含 > 路径；同档按字母序', () => eq(names(searchVaults(vaults, '数学')), ['数学笔记', '笔记-数学', '高中数学', '物理']));
  it('不区分大小写', () => eq(names(searchVaults(vaults, 'vls')), ['e2e-VLS-01']));
  it('缺 path 不抛错', () => eq(names(searchVaults([{ name: 'abc' }, { name: 'x' }], 'ab')), ['abc']));
});

describe('vaultFolderHint', () => {
  it('取上一级目录名，POSIX 和 Windows 路径都认', () => {
    assert.strictEqual(vaultFolderHint('/Users/x/Downloads/test'), 'Downloads');
    assert.strictEqual(vaultFolderHint('C:\\Users\\x\\Downloads\\test'), 'Downloads');
  });
  it('没有上一级或路径缺失时返回空串', () => {
    assert.strictEqual(vaultFolderHint('test'), '');
    assert.strictEqual(vaultFolderHint(undefined), '');
    assert.strictEqual(vaultFolderHint(null), '');
  });
});

describe('VAULT_LIST_SEARCH_THRESHOLD', () => it('是 12', () => assert.strictEqual(VAULT_LIST_SEARCH_THRESHOLD, 12)));

describe('pickRecentVaults', () => {
  const w = (id: string) => ({ id });
  it('按最近在前的顺序取交集，最多 5 个，跳过已不存在的库', () => {
    const vaults = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(w);
    eq(pickRecentVaults(vaults, ['gone', 'g', 'a', 'c', 'b', 'f', 'e', 'd']).map((x) => x.id), ['g', 'a', 'c', 'b', 'f']);
  });
  it('不足 2 个时返回空数组', () => {
    eq(pickRecentVaults([w('a'), w('b')], ['a']), []);
    eq(pickRecentVaults([w('a')], []), []);
  });
});
