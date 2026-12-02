/**
 * agint-budget-prior / hash.js
 *
 * 稳定序列化 + 稳定摘要。
 *
 * ⛔ 为什么不能直接 JSON.stringify：对象键顺序参与字符串结果，
 *   同一个指纹只要构造路径不同（例如 `{a,b}` 与 `{b,a}`）就会算出两个 key，
 *   先验永远命中不了 —— 而现象是「插件在跑、命中率恒 0」，最难查的那种。
 */
import { createHash } from 'node:crypto';

/**
 * 键有序、无空白的序列化。仅支持 JSON 值（指纹字段都是 JSON 值）。
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue; // undefined 不参与摘要，避免「有没有这个键」两种写法算出不同 key
    parts.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * 稳定摘要，取 sha256 前 16 个 hex 字符（64 bit，指纹量级足够，文件名也短）。
 * @param {unknown} value
 * @returns {string}
 */
export function stableHash(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16);
}
