/**
 * check-wiring 门禁的自测。
 *
 * 为什么需要：门禁自己错了比没有门禁更危险 —— 它会给出一张假的「全绿」，
 * 而这张假绿会取代人肉排查（这正是 K63 那类静默失败能活四天的机制）。
 *
 * 测的不是「脚本能不能跑」，是**判据对不对**：
 *   - 已知正常的链路不许被误报成缺口（防误报回归）
 *   - 豁免机制必须真的生效（否则豁免清单形同虚设）
 *   - 当前真实状态断言（mutator/population 未通电）—— 修好后这里会红，
 *     **那是提醒你去更新豁免清单与文档，不是让你删掉这条断言**。
 *
 * 跑法：node --test bin/check-wiring.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SCRIPT = join(HERE, 'check-wiring.mjs');
const NODE = process.execPath;

/**
 * ⚠️ 门禁有缺口时退出码就是 1，而 execFileSync 见非零退出码会抛异常 ——
 *    直接调用会让「门禁报出了缺口」变成「测试崩了」，正好掩盖真实信号。
 *    所以这里必须捕获，从 error.stdout 取报表。
 */
function runJson(args = []) {
  try {
    const out = execFileSync(NODE, [SCRIPT, '--json', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { report: JSON.parse(out), exitCode: 0 };
  } catch (e) {
    if (e.status === 1 && e.stdout) return { report: JSON.parse(e.stdout), exitCode: 1 };
    throw e; // 真的崩了（exit 2 / 语法错）不许吞
  }
}

const { report, exitCode } = runJson();

describe('输出契约', () => {
  test('--json 可被解析且含四查结果', () => {
    assert.ok(report.checkedAt, '缺少 checkedAt');
    assert.ok(Array.isArray(report.shellServices), '缺少 shellServices');
    assert.ok(Array.isArray(report.topics), '缺少 topics');
    assert.ok(report.domains, '缺少 domains');
    assert.ok(Array.isArray(report.domains.neverEnergized), '缺少 domains.neverEnergized');
  });

  test('生产存储真的读到了数据（读数失败必须显性暴露）', () => {
    assert.equal(report.prodError, null, `生产存储读取失败：${report.prodError}`);
    assert.ok(report.prodTotal > 0, '生产事件数为 0 —— 要么存储路径错了，要么总线真的空了');
  });

  test('退出码与缺口一致（有缺口必须 exit 1，无缺口才 exit 0）', () => {
    const hardGaps =
      report.topics.filter((t) => t.verdict === 'ORPHAN_TOPIC' || t.verdict === 'NO_SUBSCRIBER').length +
      (report.busBlind?.unwired?.length ?? 0) +
      (report.busBlind?.patchError ? 1 : 0) +
      report.missingServices.length +
      (report.tsDrift?.length ?? 0) +
      (report.dualCopy?.divergent?.length ?? 0) +
      (report.dualCopy?.mirrorMissing?.length ?? 0);
    assert.equal(
      exitCode,
      hardGaps > 0 ? 1 : 0,
      `缺口 ${hardGaps} 条却退出 ${exitCode} —— 门禁的拦与放必须对得上`,
    );
    // 反向验证：不能因为"什么都查不出来"才绿。生产数据必须真的读到了。
    assert.ok(report.topics.some((t) => t.prodCount > 0), '一条生产数据都没有 —— 门禁可能根本没连上存储');
  });
});

describe('防误报：已知健康的链路不许被判成缺口', () => {
  const byTopic = new Map(report.topics.map((t) => [t.topic, t]));

  test('evolution.evaluated 有订阅方（quality-policy / trajectory）', () => {
    const t = byTopic.get('evolution.evaluated');
    assert.ok(t, '未检出 evolution.evaluated');
    assert.equal(t.verdict, 'OK', `误判为 ${t.verdict}；发布/订阅=${t.publishers.length}/${t.subscribers.length}`);
  });

  test('policy.deployed 有订阅方（metrics 计数器）', () => {
    assert.equal(byTopic.get('policy.deployed')?.verdict, 'OK');
  });

  test('evolution.proposed 有订阅方（09-20 接线成果不许回退）', () => {
    const t = byTopic.get('evolution.proposed');
    assert.equal(t.verdict, 'OK');
    assert.ok(t.prodCount > 0, 'evolution.proposed 生产数为 0 —— 09-20 的接线可能断了');
  });

  test('服务名不许被当成 topic（agint.* 命名空间误报回归）', () => {
    const bogus = report.topics.filter((t) => /^agint\.[a-z]+$/.test(t.topic));
    assert.deepEqual(bogus, [], `把服务名当成了 topic：${bogus.map((b) => b.topic).join(', ')}`);
  });
});

describe('豁免机制', () => {
  const byTopic = new Map(report.topics.map((t) => [t.topic, t]));

  test('清单里的主题被标为 EXEMPTED 且不进 FAIL', () => {
    for (const topic of ['sandbox.failed', 'sandbox.passed', 'hmr.settled', 'evoorch.task-started']) {
      const t = byTopic.get(topic);
      assert.ok(t, `未检出 ${topic}`);
      assert.equal(t.verdict, 'EXEMPTED', `${topic} 未被豁免（实际 ${t.verdict}）`);
      assert.ok(t.exemption?.reason, `${topic} 的豁免缺少 reason`);
    }
  });

  test('豁免过的主题仍保留原始判定，便于复查', () => {
    // 判定规则（bin/check-wiring.mjs）：
    //   pubs.length === 0 && subs.length > 0 ⇒ n > 0 ? 'PUBLISHER_DYNAMIC' : 'ORPHAN_TOPIC'
    //
    // ⚠️ 2026-11-11 修判据：原来断言 rawVerdict 的**具体取值**，
    //    而该取值由生产计数决定 ⇒ 断言的是一条会自己变动的线。
    //    实测翻转史（每次都不是回归）：09-29 翻到 PUBLISHER_DYNAMIC（runSmoke 返回
    //    plugin-not-found，sandbox 插件仍发了 sandbox.failed）→ 10-09 翻回 ORPHAN_TOPIC
    //    （该条生产事件被轮转掉，计数归零）→ 11-11 又翻回 PUBLISHER_DYNAMIC
    //    （生产文件里那条 2026-09-29T05:26:53Z 的事件在，source=agint-quality-sandbox）。
    //    三次复查结论都是「豁免维持」—— 变的只是数据，不是豁免的依据。
    //
    // 现在断言三件**不会自己变**的事：
    //   ① 静态扫描看不到发布方 —— sandbox 的发布是 smoke 实跑时动态发生的（豁免的前提）
    //   ② rawVerdict 落在「动态发布」的两种合法判定里（不是别的组合）
    //   ③ 豁免理由还在（人写的那句依据没被删）
    // 阳性对照：domain-changed 同时有发布方与订阅方 ⇒ rawVerdict 必是 OK / NOT_YET_FIRED，
    //   证明本用例读的是真判定，不是恒真的空断言。
    // 阴性对照：若哪天 sandbox 改成**静态**发布（源码里出现 topic: 'sandbox.failed'），
    //   ① 会红 —— 那正是「上游通电了、该撤豁免」的信号，watchdog 的牙齿还在。
    const forTopic = (topic) => {
      const t = byTopic.get(topic);
      assert.ok(t, `未检出 ${topic}`);
      return t;
    };
    for (const topic of ['sandbox.failed', 'sandbox.passed']) {
      const t = forTopic(topic);
      assert.equal(
        t.publishers.length, 0,
        `${topic} 出现静态发布方 ⇒ 该撤豁免（上游真通电了），而不是改断言`,
      );
      assert.ok(
        ['ORPHAN_TOPIC', 'PUBLISHER_DYNAMIC'].includes(t.rawVerdict),
        `${topic} 的 rawVerdict=${t.rawVerdict} —— 既不是动态发布的两种判定，说明判据或扫描变了`,
      );
      assert.ok(t.exemption?.reason, `${topic} 的豁免缺少 reason`);
    }
    // 阳性对照：有发布方 + 有订阅方 ⇒ 判定必须是「动态发布」之外的那两种
    const dc = forTopic('input.signal.host.domain-changed');
    assert.equal(dc.publishers.length, 1, '阳性对照失真：domain-changed 应有 1 个发布方');
    assert.equal(dc.subscribers.length, 1, '阳性对照失真：domain-changed 应有 1 个订阅方');
    assert.ok(
      ['OK', 'NOT_YET_FIRED'].includes(dc.rawVerdict),
      `阳性对照失真：domain-changed 的 rawVerdict=${dc.rawVerdict}`,
    );
  });

  test('查 F：没有任何「取了但没注册」的命名空间（恒 undefined 不报错，最阴的一类）', () => {
    assert.deepEqual(
      report.missingServices.map((m) => m.name),
      [],
      '存在命名空间错配：取不到服务却不报错，只会静默软降级',
    );
  });

  test('查 G：TS 源与产物无漂移（只改 lib 会被下次 build 静默回退）', () => {
    assert.deepEqual(report.tsDrift ?? [], [], 'lib 与 src 的 provide 键集合不一致 —— 下次 build 会丢服务');
  });

  test('查 H：仓库改动已全部上线（除已登记的部署位漂移）', () => {
    assert.ok(
      Array.isArray(report.drift.repoNewer),
      'JSON 里缺少 drift.repoNewer —— 查 H 没导出结果',
    );
    // 2026-10-19 起：部署位有一处**已知的**与仓库不一致 —— agint-voice-hotkey 的
    // 提示文案。部署副本在 10-15 被手工改过（文案指向本机 D:/DSH/bin/voice-hotkey.mjs，
    // 属机器私有路径，而仓库规则要求这类事实不进库文件），仓库保留可移植写法。
    // 这条漂移在查 H 修好布局探测之前是**看不见的**（web profile 已退役 ⇒ 查 H 恒空）。
    // 处置：等老板定文案方向。在此之前只允许这一条，多一条即红。
    // 2026-10-21：原 KNOWN_DEPLOY_DRIFT 豁免已撤销。它针对 agint-voice-hotkey 的
    // 部署位手工改动（文案指向本机 D:/DSH/bin/voice-hotkey.mjs = 机器私有路径）；
    // 该插件已于 2026-10-21 归档到 archived-plugins/（与 dsh 语音输入重复 + 从未挂载
    // + 带机器私有事实，理由见 archived-plugins/README.md）⇒ 豁免一并删除。
    // 现在**任何**仓库领先部署位的文件都算红，没有例外。
    const KNOWN_DEPLOY_DRIFT = [];
    const unexpected = report.drift.repoNewer.filter(
      (d) => !KNOWN_DEPLOY_DRIFT.some((k) => d.endsWith(k)),
    );
    assert.deepEqual(
      unexpected,
      [],
      `以下文件仓库与部署位不一致（哈希比对判不出方向，最常见是仓库改了没跑 install）：\n${unexpected.join('\n')}`,
    );
  });

  test('查 H：部署位没有仓库不知情的本地改动', () => {
    assert.deepEqual(
      report.drift.hostOnly,
      [],
      `宿主部署位有仓库里不存在的文件（下次 install 会覆盖，需先回收）：\n${report.drift.hostOnly.join('\n')}`,
    );
  });

  test('查 H：差集口径与 strict 策略有显式说明（防止读报告者误以为已覆盖测试文件）', () => {
    assert.ok(report.drift.scopeNote, 'JSON 缺少 drift.scopeNote —— 比对口径/策略未说明');
    assert.match(report.drift.scopeNote, /test\//, 'scopeNote 未说明不含 test/ 测试文件');
  });

  test('查 H：漂移比对确实扫到了足够多的文件（挂空档要能发现）', () => {
    assert.ok(
      report.drift.checked > 100,
      `只比对了 ${report.drift.checked} 个文件 —— 多半是路径算错了，查 H 形同虚设`,
    );
  });

  // 扫描范围自证（2026-10-26 三类盲区）
  // 修之前的实现是 `root/<名>/lib/*.js` 一层扫描，于是三类文件完全不可见：
  //   1) 分组目录 plugins/agint-quality/ 下的五个子插件（它自己没有 lib/）
  //   2) 根入口插件 plugins/agint-session-extract/index.js（没有 lib/）
  //   3) lib 下的 .mjs（只收 .js）
  // 实测过的后果：改了 contract 的 lib/index.js，仓库与三处部署位 md5 明确不同，
  // 查 H 全程未报漂移 —— 门禁报 PASS。以下的断言就是钉住这件事不许回退。
  describe('扫描范围：分组目录 / 根入口 / .mjs', () => {
    const cov = report.drift.coverage;

    test('覆盖度已导出（没有它就无法判断「查了哪些」）', () => {
      assert.ok(cov, '缺少 drift.coverage —— 查 H 的扫描范围没有自证');
      assert.ok(cov.plugins > 0 && cov.filesPerRoot > 0, 'coverage 数值异常');
    });

    test('分组目录下的插件在扫描范围内', () => {
      const nested = ['agint-quality/agint-quality-contract', 'agint-quality/agint-quality-eval',
        'agint-quality/agint-quality-policy', 'agint-quality/agint-quality-report',
        'agint-quality/agint-quality-sandbox'];
      for (const p of nested) {
        assert.ok(cov.nested.includes(p), `${p} 未被发现 —— 又退回单层扫描了`);
      }
    });

    test('根入口插件（index.js 不在 lib/ 下）在扫描范围内', () => {
      assert.ok(
        cov.rootEntry.includes('agint-session-extract/index.js'),
        `根入口插件未纳入比对（实际 rootEntry=${JSON.stringify(cov.rootEntry)}）`,
      );
    });

    test('lib 下的 .mjs 在扫描范围内', () => {
      assert.ok(
        cov.mjs.includes('agint-session-source/lib/index.mjs'),
        `lib 内 .mjs 未纳入比对（实际 mjs=${JSON.stringify(cov.mjs)}）`,
      );
    });

    test('比对口径显式排除测试文件（部署位不发 test/，纳入会恒红）', () => {
      assert.ok(cov.excluded, 'coverage 缺少 excluded 口径说明');
      assert.ok(cov.excluded.dirs.includes('test/'), `excluded.dirs 未含 test/（实际 ${JSON.stringify(cov.excluded.dirs)}）`);
    });

    test('每个部署根都真比了一遍（总数 = 每根文件数 × 根数）', () => {
      assert.equal(
        report.drift.checked,
        cov.filesPerRoot * report.drift.roots.length,
        `比对 ${report.drift.checked} 次 ≠ ${cov.filesPerRoot} 文件 × ${report.drift.roots.length} 根 —— 有部署位被漏比`,
      );
    });
  });

  test('查 E/H 真的查了：部署位探测到 ≥2 个副本（防止又被静默跳过）', () => {
    // 2026-10-19 事故：查 E/H 写死 profiles/web，web profile 退役删除后
    // existsSync 守卫直接短路 ⇒ 查 E/H 恒空 ⇒ 门禁报「一致」假绿，
    // 而门禁自己的自测也是红的。判据：部署位必须探测到 ≥2 个根。
    assert.ok(
      Array.isArray(report.dualCopy.roots) && report.dualCopy.roots.length >= 2,
      `只检出 ${report.dualCopy?.roots?.length ?? 0} 个部署位（${report.dualCopy?.roots?.join(', ') || '无'}）—— 查 E 又被静默跳过了`,
    );
    assert.notEqual(report.dualCopy.noLayout, true, '查 E 自认「没查」—— 不得报一致');
    assert.notEqual(report.drift.noLayout, true, '查 H 自认「没查」—— 不得报已同步');
    assert.ok(report.dualCopy.checked > 0, '查 E 一个文件都没比');
  });

  test('双副本没有走偏（各部署位逐字节一致）', () => {
    assert.ok(report.dualCopy.checked > 0, '未检出多副本布局 —— 镜像位可能已不再同步');
    assert.equal(report.dualCopy.divergent.length, 0, `副本已分叉：${report.dualCopy.divergent.join(', ')}`);
    assert.equal(report.dualCopy.mirrorMissing.length, 0, `镜像位缺失：${report.dualCopy.mirrorMissing.join(', ')}`);
  });

  test('域豁免生效：带 exemption 的域不出现在 DEAD 里', () => {
    // 原断言锚在 agint_search 上；该插件 2026-12-08 已撤除，改为对任意带豁免的域成立。
    const dead = report.domains.neverEnergized.filter((d) => !d.exemption).map((d) => d.domain);
    const exempt = report.domains.neverEnergized.filter((d) => d.exemption).map((d) => d.domain);
    assert.ok(exempt.every((d) => !dead.includes(d)), `豁免域仍被计入 DEAD：${exempt.filter((d) => dead.includes(d)).join(', ')}`);
  });
});

// 查 E'：总线零感知（2026-10-09 新增）
// 为什么要有这一查：查 B/C 以 topic 字符串为索引，只对**已声明过的主题**产出结论。
// 一个「该发事件却连主题名都没声明」的插件，一行输出都不会有 —— 于是
// agint-rules / agint-restart / agint-abtest / agint-wiki / agint-quality-contract
// 五个插件长期缺席，而门禁报的是 PASS（见 proposals/agint-eventbus-unwired-plugins-20261009.md）。
describe('查 E\'：总线零感知', () => {
  const blind = report.busBlind;

  test('本查真的跑了：挂载清单读到了，且不是空跑', () => {
    assert.equal(blind.patchError, null, `读不到 cordis.patch.yml：${blind.patchError}`);
    assert.ok(blind.mounted > 20, `只认出 ${blind.mounted} 个挂载插件 —— 解析口径坏了`);
    // 四类去向必须加起来等于挂载总数，否则有插件悄悄从本查的视野里消失
    const accounted = blind.aware.length + blind.unwired.length + blind.exempted.length + blind.noService.length + blind.mountMissing.length;
    assert.equal(accounted, blind.mounted, `四类去向合计 ${accounted} ≠ 挂载 ${blind.mounted}，有插件去向不明`);
    // ⚠️ 上面那条「加起来相等」挡不住**语义被阉**的变异：若服务识别函数恒返回空，
    //   全部 45 个插件都会落进 noService，账面依然平衡、unwired 归零、门禁转绿 ——
    //   一条彻底失效的查法会伪装成「零缺口」。实测（2026-10-09 变异测试）确认过这个洞。
    //   故必须再钉一条：真的有插件被认成「总线有感」，且占多数。
    assert.ok(blind.aware.length > blind.mounted / 2, `总线有感仅 ${blind.aware.length}/${blind.mounted} —— 本查可能已被阉割成空转`);
  });

  test('⚠️ 按入口路径解析目录，不按 - id: 的名字（回归防线）', () => {
    // agint-quality-contract 的 id 是它，真实源码却在 plugins/agint-quality/ 下面。
    // 顶层 plugins/agint-quality-contract/ 只剩 node_modules（v0.6.3 剥离残留）。
    // 若哪天有人把解析改成 `plugins/${id}`，本断言立刻红 —— 那会把「没接线」
    // 误判成「插件不存在」，正是本查第一版的 bug。
    const qc = [...blind.unwired, ...blind.exempted, ...blind.aware].find((p) => p.plugin === 'agint-quality-contract');
    assert.ok(qc, 'agint-quality-contract 未被本查覆盖 —— 挂载清单解析可能坏了');
    assert.match(qc.dir, /agint-quality[\\/]agint-quality-contract$/, 'quality-contract 目录解析错位（多半是按 id 拼路径了）');
  });

  test('已接线的插件不会被误判成零感知', () => {
    // 反向验证：判据不是「零感知即缺口」，而是「零感知 ∧ 提供跨插件服务」。
    // event-bus 自己引用极多；mount / metrics / evolve 等已接线的也不该出现在 unwired 里。
    const names = blind.unwired.map((p) => p.plugin);
    for (const wired of ['agint-event-bus', 'agint-mount', 'agint-metrics', 'agint-evolve']) {
      assert.ok(!names.includes(wired), `${wired} 已接线却被判成零感知 —— 判据写反了`);
    }
  });

  test('插件豁免生效：quality-sdk / quality-static 不计入 UNWIRED', () => {
    const unwired = blind.unwired.map((p) => p.plugin);
    for (const ex of ['agint-quality-sdk', 'agint-quality-static']) {
      assert.ok(!unwired.includes(ex), `${ex} 已豁免却仍计入 UNWIRED —— 豁免清单没被读进来`);
      assert.ok(blind.exempted.some((p) => p.plugin === ex), `${ex} 应出现在 exempted 里`);
    }
    // agint-tool-stats 自 2026-10-21 接 session-source 后已监听总线，不再需要豁免；
    // 但它仍不得落进 UNWIRED（否则说明订阅又被拆了）。
    assert.ok(!unwired.includes('agint-tool-stats'), 'agint-tool-stats 已接线，不该计入 UNWIRED');
    // 豁免条目必须三要素齐全，否则等于埋雷（wiring-exemptions.json 自己的规矩）
    for (const e of blind.exempted) assert.ok(e.reason, `${e.plugin} 的豁免缺少 reason`);
  });

  test('纯工具插件（不 provide agint.* 服务）不进本查', () => {
    // 不提供跨插件服务的插件没有「别人可以消费它」这回事，本查不适用
    assert.ok(!blind.unwired.some((p) => blind.noService.includes(p.plugin)), 'noService 与 unwired 有交集，判据自相矛盾');
  });
});

describe('当前真实状态断言（再变红时请更新豁免与文档）', () => {
  const dead = report.domains.neverEnergized.filter((d) => !d.exemption).map((d) => d.domain);
  const energized = report.domains.energized.map((d) => d.domain);

  // 2026-09-29：mutator / population 域已通电（agint_mutator.json 13629B mtime 2026-09-28 22:49:39，
  // proposals=3；agint_population.json 5438B，variants=2）。原断言是「尚未通电」的看门狗，
  // 通电后故意红以提醒同步豁免与文档 —— 豁免（sandbox.*）与 known-limitations 已于同日更新，
  // 断言随之翻转为「已通电」。下半链（commit → sandbox.runSmoke）仍未通，另由豁免条目盯着。
  test('agint_mutator 已通电', () => {
    assert.ok(
      !dead.includes('agint_mutator'),
      'agint_mutator 又退回未通电 —— 请查 $DSH_HOME/storages/agint_mutator.json 是否消失，并复查 wiring-exemptions 里 sandbox.* 的 unblockWhen',
    );
    assert.ok(energized.includes('agint_mutator'), `agint_mutator 应在已通电列表里，当前已通电 ${energized.length} 个`);
  });

  test('agint_population 已通电', () => {
    assert.ok(
      !dead.includes('agint_population'),
      'agint_population 又退回未通电 —— 同上，请复查 agint_population.json 与 sandbox.* 豁免',
    );
    assert.ok(energized.includes('agint_population'), `agint_population 应在已通电列表里，当前已通电 ${energized.length} 个`);
  });
});

// Phase 0 交付物（设计 §5.2.2）：--static-only 静态模式
//
// 为什么单独立测：这条模式是给 CI / 未部署环境用的。它最大的风险不是报错，
// 而是**静默地什么都不查** —— 查 E/H 在没有部署位时本来就恒空（existsSync 守卫
// 直接短路），如果不显式标注，那张"一致"是假绿。所以断言里必须验「跳过了」
// 这件事被**说出来**了，而不只是没报错。
describe('--static-only 静态模式', () => {
  // ⚠️ 与文件头 runJson 同一个坑：门禁有缺口时退出码就是 1，而 execFileSync 见非零就抛 ——
  // 那会把「门禁报出了缺口」变成「测试崩了」。下面这一组断言验的是**输出内容**，
  // 不是退出码，所以捕获 exit 1 并取 stdout 是正确的；真崩（exit 2 / 语法错）仍不许吞。
  const run = (args) => {
    try {
      return execFileSync(NODE, [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      if (e.status === 1 && e.stdout) return e.stdout;
      throw e;
    }
  };

  test('跳过查 E 与查 H，并且**显式说出**跳过了（不是静默不查）', () => {
    const out = run(['--static-only']);
    assert.match(out, /查 E：多副本一致性/);
    assert.match(out, /查 H：仓库 ↔ 部署位漂移/);
    assert.match(out, /⊘ 跳过（--static-only）/, '跳过状态必须在输出里可见，否则与假绿无法区分');
    // 出现两次：E 一次、H 一次
    assert.equal((out.match(/⊘ 跳过（--static-only）/g) || []).length, 2);
  });

  test('保留 A/B/C/D/F/G/I（设计 §5.2.2 只跳 E/H）', () => {
    const out = run(['--static-only']);
    for (const label of ['查 A：空壳服务', '查 B/C：主题接线', '查 D：存储域通电', '查 F：命名空间错配', '查 G：TS 源/产物漂移', '查 I：漂移插件 smoke 验证']) {
      assert.ok(out.includes(label), `静态模式漏了 ${label}`);
    }
  });

  test('结论行标注静态模式', () => {
    const out = run(['--static-only']);
    assert.match(out, /静态模式：查 E\/H 已跳过/);
  });

  test('向后兼容：不带参数时不得出现静态模式标记（既有调用方行为不变）', () => {
    const out = run([]);
    assert.doesNotMatch(out, /⊘ 跳过（--static-only）/, '默认模式被静态模式污染了');
    assert.doesNotMatch(out, /静态模式：查 E\/H 已跳过/);
  });

  test('--json 下 E/H 带 skipped 标记（静态模式必须自证没查过，而不是报"一致"）', () => {
    const j = JSON.parse(run(['--static-only', '--json']));
    assert.equal(j.dualCopy.skipped, true, '查 E 未标记 skipped');
    assert.ok(j.dualCopy.skipReason && j.dualCopy.skipReason.length > 0);
    assert.equal(j.drift.skipped, true, '查 H 未标记 skipped');
    assert.ok(j.drift.skipReason && j.drift.skipReason.length > 0);
    // 跳过的检查不得产出"一致"这种假结论
    assert.equal(j.dualCopy.checked, 0);
    assert.equal(j.drift.checked, 0);
  });

  test('默认模式 --json 下 E/H 不带 skipped 标记（向后兼容）', () => {
    const j = JSON.parse(run(['--json']));
    assert.notEqual(j.dualCopy.skipped, true);
    assert.notEqual(j.drift.skipped, true);
  });
});

// 判据口径：工具名 ≠ 存储域 / 平铺 key ≠ 伞键方法（2026-12-13）
// 两个假阳性一起修：查 D 原先把 defineTool({ name: 'agint_update_apply' }) 的
// 工具名当成独占存储域；查 A2 原先把平铺 key 服务当成伞键对象的方法。
// 负向对照：把任一判据退回旧写法，下面的断言必须红。
describe('查 D / 查 A2：判据口径', () => {
  const allDomains = [...report.domains.energized, ...report.domains.neverEnergized].map((d) => d.domain);

  test('工具名不许被当成存储域（查 D 防误报）', () => {
    for (const n of ['agint_update_check', 'agint_update_apply', 'agint_update_status']) {
      assert.ok(!allDomains.includes(n), `${n} 是工具名，不是 defineDomain 声明的存储域`);
    }
    assert.ok(report.domains.energized.length >= 18, `只认出 ${report.domains.energized.length} 个域 —— 判据可能空转`);
    assert.equal(report.domains.neverEnergized.length, 0, '仍报从未通电域');
  });

  test('平铺 key 服务按非生产消费面分层（查 A2 防误报）', () => {
    assert.ok(Array.isArray(report.serviceFacets), '缺少 serviceFacets —— 消费面不可见');
    assert.ok(report.serviceFacets.length >= 9, `只认出 ${report.serviceFacets.length} 条消费面`);
    const commit = report.serviceFacets.find((f) => f.name === 'agint.mutator.commit');
    assert.ok(commit, 'agint.mutator.commit 有 eval/test/manifest 消费面，不该被判死');
    for (const f of ['eval', 'manifest', 'test']) {
      assert.ok(commit.facets.includes(f), `commit 缺 ${f} 消费面 —— facetSources 扫描口径坏了`);
    }
    const facetNames = new Set(report.serviceFacets.map((f) => f.name));
    for (const d of report.deadMethods.baselined) {
      assert.ok(!facetNames.has(d.name), `${d.name} 既有消费面又进死方法基线，判据自相矛盾`);
    }
  });

  test('撤除的 4 条零消费方服务不再注册（结构性减法生效）', () => {
    const provided = new Set(report.weakServices.map((s) => s.name));
    for (const n of [
      'agint.diagnosis.checkLimit', 'agint.diagnosis.limits',
      'agint.diagnosis.io', 'agint.qualityEvaluator.weights',
    ]) {
      assert.ok(!provided.has(n), `${n} 仍在 provide —— 减法没生效`);
    }
  });

  test('基线不是尸体登记簿（当前状态断言）', () => {
    assert.equal(report.deadMethods.stale.length, 0, `基线有 ${report.deadMethods.stale.length} 条失效条目`);
    assert.equal(report.deadMethods.baselined.length, 0);
    assert.equal(report.deadMethods.added.length, 0);
  });
});
