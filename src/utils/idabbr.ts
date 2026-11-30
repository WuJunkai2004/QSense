// ID 缩写索引：全体已知用户/群 id 的「最短唯一偶数前缀」缩写。
//
// 动机：openid 普遍很长（QQ 群/用户 openid 可达 30+ 字符），而全体已知 id 在一个
// 统一偶数长度 2n 下几乎总是前缀可分——截断到该 2n 即得到可回传、可反解的短 id，
// 显著压缩工具输出体积。工具入参（会话 id / 成员 id / <@id>）支持缩写与全量双形态，
// 反解回全量后再进业务层，平台插件全程只见全量 id（core 内闭环，插件零改动）。
//
// 算法（git short-hash 同型）：升序排序后，全局最短唯一截断长度 = max(相邻 id 对的
// 最长公共前缀) + 1（「短 id 整串保留」规则下该式仍安全：lcp+1 > lcp 排除长前缀碰撞，
// 且 > 短串长度使其整串保留后长度必然不等于长串截断），向上取偶、下限 2。
// 复杂度 O(N log N) 单遍，10 万 id 约 20ms 量级；配合 Repo 的写路径脏标记缓存，
// 稳态工具调用 O(1) 命中、零 SQL。
//
// 反解语义由调用方组合（本模块保持纯数据面）：
//   精确命中（hasExact）优先 → 唯一前缀（byPrefix 长度 1）反解 → 多义报错 / 无命中透传。
// 缩写唯一性是相对「当前已知 id 集合」的时点性质——新 id 入场可能使旧缩写歧义，
// 索引不持久化，由 Repo 在 ID 宇宙变化的写路径失效、下次使用时重建。

/** 全体已知用户/群 id 的缩写索引（per-bot 一份，见 store/repo.ts abbrIndexOf） */
export class IdAbbrIndex {
  private constructor(
    /** 已知 id 升序全集（byPrefix 的二分底座） */
    private readonly sorted: readonly string[],
    /** id → 唯一前缀缩写（仅宇宙内 id 有条目） */
    private readonly abbrevs: ReadonlyMap<string, string>,
    /** 全局缩写长度 2n（偶数）：全体已知 id 截断到该长度互不冲突 */
    readonly prefixLen: number,
  ) {}

  /** 从 id 全集构建（内部去重；空集/单 id → prefixLen=2） */
  static build(ids: Iterable<string>): IdAbbrIndex {
    const sorted = [...new Set(ids)].sort();
    // 相邻对最长公共前缀的最大值 +1 = 最短唯一截断长度（前缀碰撞必出现在排序相邻对）
    let need = 0;
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1]!;
      const b = sorted[i]!;
      const n = Math.min(a.length, b.length);
      let p = 0;
      while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
      need = Math.max(need, p + 1);
    }
    let len = Math.max(2, need);
    if (len % 2 !== 0) len += 1;
    const abbrevs = new Map<string, string>();
    for (const id of sorted) {
      abbrevs.set(id, id.length <= len ? id : id.slice(0, len));
    }
    return new IdAbbrIndex(sorted, abbrevs, len);
  }

  /** 输出面缩写：宇宙内 id 取唯一前缀；宇宙外 id（如转发记录的未收录作者）原样返回——
   *  对未知 id 截断可能与某已知 id 的缩写撞形造成误指，整串透传是安全侧 */
  abbrev(id: string): string {
    return this.abbrevs.get(id) ?? id;
  }

  /** 精确命中（入参本身就是全量已知 id） */
  hasExact(id: string): boolean {
    return this.abbrevs.has(id);
  }

  /** 已知 id 中以 prefix 开头者（升序；空串=全量）——二分定位 + 邻域扫描 O(log N + k) */
  byPrefix(prefix: string): string[] {
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sorted[mid]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    const out: string[] = [];
    for (let i = lo; i < this.sorted.length; i++) {
      const id = this.sorted[i]!;
      if (!id.startsWith(prefix)) break;
      out.push(id);
    }
    return out;
  }
}
