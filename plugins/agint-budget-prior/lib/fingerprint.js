/**
 * agint-budget-prior / fingerprint.js
 *
 * 任务指纹（设计 §6.1）+ 分层回退键（§6.2）。
 *
 * 铁律：读侧只能使用**执行前**可确定的特征。写侧才补工具序列 —— 因为
 * 「本轮会调哪些工具」在请求组装时还不存在。所以读侧算出的 L3/L2 键里
 * 工具序列恒为空数组，与写侧（真实工具前缀）**必然不同键**。
 *
 * 这条不一致是设计稿自己承认的（§10.3 末段「读侧工具序列为空导致读写键不一致，
 * 这正是分层回退存在的理由」）。本实现的处理：
 *   · 写侧三层全写（L3/L2/L1 各记一条样本），让三层都有数据；
 *   · 读侧**跳过**工具序列参与的两层（L3/L2），只查 L1 —— 否则每次决策都要白读
 *     两个永远查不到的目录，还会在审计里谎报「L3 试过了」。
 *   跳过与否记在审计 `triedLevels`，命中的实际层级记 `matchedLevel`。
 */
import { stableHash, stableStringify } from './hash.js';

/** 从自由文本里抽文件后缀（如 `src/a.ts`、`报表.xlsx`），排序去重，最多 5 个。 */
export function extractFileTypes(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = new Set();
  // 文件名部分要允许中文（`报表.xlsx` 是极常见的输入）；后缀前后的边界用 unicode 属性判，
  // 避免把 3.14 / example.com 的尾巴当后缀。
  const re = /(?:^|[^\p{L}\p{N}_.])([\p{L}\p{N}_-]{1,64})\.([\p{L}][\p{L}\p{N}]{0,7})(?![\p{L}\p{N}])/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    const ext = m[2].toLowerCase();
    if (ext === 'com' || ext === 'cn' || ext === 'org' || ext === 'net') continue;
    out.add(ext);
    if (out.size >= 5) break;
  }
  return [...out].sort();
}

/** 提及数量：`@foo`、`@src/a.ts`、`@曹振`。 */
export function countMentions(text) {
  if (typeof text !== 'string' || !text) return 0;
  return (text.match(/@[\p{L}\p{N}_.\/-]+/gu) ?? []).length;
}

/**
 * 输入长度分桶：0..buckets.length。
 * 桶边界左闭右开：length < 200 → 0；< 1000 → 1；< 5000 → 2；否则 3。
 * @param {number} length
 * @param {number[]} buckets 升序边界
 */
export function bucketize(length, buckets) {
  const n = Number.isFinite(length) ? length : 0;
  for (let i = 0; i < buckets.length; i += 1) {
    if (n < buckets[i]) return i;
  }
  return buckets.length;
}

export class Fingerprinter {
  /** @param {object} cfg 归一化后的配置 */
  constructor(cfg) {
    this.cfg = cfg;
  }

  /**
   * 读侧：从「当前请求」构造，只用执行前可确定的特征。
   *
   * @param {object} input
   * @param {string} [input.prompt] 用户消息正文（纯文本部分）
   * @param {string[]} [input.skills] 本轮命中的技能名
   * @param {number} [input.attachmentCount] 附件数
   * @param {string} [input.workspaceId] 工作区标识（通常是会话 cwd）
   * @param {string} [input.modelId]
   * @param {string} [input.modelVersion]
   * @param {string} [input.harnessVersion]
   * @returns {object} TaskFingerprint
   */
  buildFromPrompt(input = {}) {
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    const skills = Array.isArray(input.skills) ? [...new Set(input.skills)].sort() : [];
    const base = {
      workspaceId: this.cfg.workspaceIsolation ? input.workspaceId || 'default' : 'global',
      skillNames: skills,
      toolSequencePrefix: [],
      fileTypes: extractFileTypes(prompt),
      inputShape: {
        hasAttachment: Boolean(input.attachmentCount),
        mentionCount: countMentions(prompt),
        promptLengthBucket: bucketize(prompt.length, this.cfg.fingerprint.promptLengthBuckets),
      },
      modelId: input.modelId || 'unknown',
      modelVersion: input.modelVersion || 'unknown',
      harnessVersion: input.harnessVersion || 'unknown',
    };
    return { ...base, key: stableHash(base), toolSequenceKnown: false };
  }

  /**
   * 写侧：turn 结束后补全工具序列。
   * @param {object} fp 读侧指纹
   * @param {string[]} toolSequence 本轮实际调用序列（按发生顺序）
   * @returns {object} TaskFingerprint
   */
  buildFromTurn(fp, toolSequence) {
    const n = Math.max(0, this.cfg.fingerprint.toolPrefixLength);
    const prefix = (Array.isArray(toolSequence) ? toolSequence : []).slice(0, n);
    const core = {
      workspaceId: fp.workspaceId,
      skillNames: fp.skillNames,
      toolSequencePrefix: prefix,
      fileTypes: fp.fileTypes,
      inputShape: fp.inputShape,
      modelId: fp.modelId,
      modelVersion: fp.modelVersion,
      harnessVersion: fp.harnessVersion,
    };
    return { ...core, key: stableHash(core), toolSequenceKnown: true };
  }

  /** 环境维度：三档共用，模型换代靠它隔离（设计 §7.3 第一重）。 */
  static env(fp) {
    return {
      workspaceId: fp.workspaceId,
      modelId: fp.modelId,
      modelVersion: fp.modelVersion,
      harnessVersion: fp.harnessVersion,
    };
  }

  /**
   * 写侧键序列：三层全给。
   * @param {object} fp 写侧指纹（toolSequenceKnown=true）
   * @returns {{level: 'L3'|'L2'|'L1', key: string, dims: object}[]}
   */
  writeKeys(fp) {
    return [
      { level: 'L3', key: stableHash(this.levelDims(fp, 'L3')), dims: this.levelDims(fp, 'L3') },
      { level: 'L2', key: stableHash(this.levelDims(fp, 'L2')), dims: this.levelDims(fp, 'L2') },
      { level: 'L1', key: stableHash(this.levelDims(fp, 'L1')), dims: this.levelDims(fp, 'L1') },
    ];
  }

  /**
   * 读侧键序列：只给**当前能算准**的层。工具序列未知时跳过 L3/L2。
   * @param {object} fp 读侧指纹
   * @returns {{level: 'L3'|'L2'|'L1', key: string, dims: object}[]}
   */
  readKeys(fp) {
    const levels = fp.toolSequenceKnown ? ['L3', 'L2', 'L1'] : ['L1'];
    return levels.map((level) => ({ level, key: stableHash(this.levelDims(fp, level)), dims: this.levelDims(fp, level) }));
  }

  /**
   * 单层参与摘要的维度。
   * @param {object} fp
   * @param {'L3'|'L2'|'L1'} level
   */
  levelDims(fp, level) {
    const env = Fingerprinter.env(fp);
    if (level === 'L3') {
      return { ...env, skillNames: fp.skillNames, toolSequencePrefix: fp.toolSequencePrefix, fileTypes: fp.fileTypes, inputShape: fp.inputShape };
    }
    if (level === 'L2') {
      return { ...env, skillNames: fp.skillNames, toolSequencePrefix: fp.toolSequencePrefix };
    }
    return { ...env, skillNames: fp.skillNames, fileTypes: fp.fileTypes };
  }

  /** 供审计/报告展示用的可读摘要（不进摘要计算）。 */
  static describe(fp) {
    return stableStringify({
      ws: fp.workspaceId,
      model: fp.modelId,
      skills: fp.skillNames,
      tools: fp.toolSequencePrefix,
      files: fp.fileTypes,
      shape: fp.inputShape,
    });
  }
}
