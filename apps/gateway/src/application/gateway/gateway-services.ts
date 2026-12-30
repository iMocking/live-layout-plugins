/**
 * 网关用例层（DDD 分层批自 `apps/gateway/src/server.ts` 拆出；判据出处随原文件：
 * T-1.2 / T-2.2 / T-2b.2 / DEC-51 / DEC-61～DEC-64 / DEC-85 / DEC-108 补充轮 / REQ-19 / REQ-21 / REQ-24 / REQ-26 / REQ-27 / REQ-34）
 *
 * 这里放的是**与「怎么进来」无关的动作**：数据源接线、四条入站写通道（`config.apply` /
 * `action.pin` / `rundown.save` / `filter.append`）、主题写盘，以及开发载体的从盘重读。
 * 帧面（`interfaces/ws`）拿到 `InboundApi` 后直接调用它们，HTTP 面（`interfaces/http`）
 * 与 `handle.*` 也只是转手——所以 Go 的 `internal/transport/server.go` 里那些**混在
 * handler 体内**的写盘与判定，在本层是独立可测的函数（DEC-109 的对账表按这条分行）。
 *
 * 不变量原样继承 `server.ts`：**不抛**（REQ-27）。失败一律转成日志 + 计数 + 可读结果；
 * 写通道**先验证再落盘**，失败时旧的生效值 / 名单 / 主题 / 底稿一个都不动。
 */
import {
  DEFAULT_THEME_CONFIG,
  resolveTheme,
  toThemeConfig,
  validateOverlayConfig,
  validateThemeConfig,
  type ConfigIssue,
  type Envelope,
  type LinkStatus,
  type OverlayConfig,
  type SourceContext,
  type ThemeConfig,
} from "@soforge/live-layout-shared/server";
import { loadBootstrap } from "../../infrastructure/config/bootstrap.js";
import { readYamlFile } from "../../infrastructure/config/paths.js";
import {
  planFilterAppend,
  readRundownDoc,
  saveRundown as saveRundownFile,
  stageLocalYamlPatch,
  writeAtomic,
} from "../../infrastructure/persistence/persist.js";
import {
  applyPatch,
  deepMerge,
  effectiveFromConfig,
  type GatewayConfigPatch,
} from "../../domain/config/runtime-config.js";
import type { InboundApi, InboundThemeResult } from "../session/hub.js";
import type { GatewaySource } from "../source/sources.js";
import {
  adoptConfigDoc,
  currentSource,
  rulesOf,
  themeStatePayload,
  type ConfigReloadResult,
  type GatewayContext,
  type UnavailableReloadResult,
} from "./gateway-state.js";

/* ---------------- 数据源接线 ---------------- */

export async function attachSource(ctx: GatewayContext, source: GatewaySource): Promise<void> {
  if (ctx.detach) ctx.detach();
  // 先广播、后落库（Go internal/transport/server.go:480-485 同序）：落库是**旁路**，
  // 排在播出面之后意味着「界面看到的每条事件都已经在路上」，而入队失败（队列满 / 库坏）
  // 只影响 `dropped` 计数，绝不会让 overlay 少收到一帧。`enqueue` 自身也不抛。
  const offEvent = source.onEvent((envelope: Envelope) => {
    ctx.hub.broadcastEvent(envelope);
    ctx.store?.enqueue(envelope);
  });
  const offStatus = source.onStatus((status: LinkStatus) => ctx.hub.publishStatus(status));
  ctx.detach = () => {
    offEvent();
    offStatus();
  };
  const bootstrap = ctx.bootstrap;
  const effective = ctx.effective;
  const context: SourceContext = {
    roomRef: bootstrap.room?.idRef ?? "unset",
    codeRef: bootstrap.room?.codeRef ?? "unset",
    seed: effective.seed,
    enhancer: { enabled: effective.enhancer.enabled, ackRisk: effective.enhancer.ackRisk },
    now: ctx.now,
  };
  try {
    await source.start(context);
    ctx.logger.info("gateway", "数据源已启动", {
      kind: source.kind,
      available: source.available,
      seed: effective.seed,
    });
  } catch (error) {
    // 源起不来也只是状态：连接照常服务、状态端点报 lastError（REQ-26 / REQ-27）
    ctx.logger.error("gateway", "数据源启动失败，网关继续运行", {
      kind: source.kind,
      detail: (error as Error).message,
    });
  }
}

export async function restartSource(ctx: GatewayContext, reason: string): Promise<void> {
  const effective = ctx.effective;
  const previous = currentSource(ctx);
  try {
    await previous.stop();
  } catch (error) {
    ctx.logger.warn("gateway", "旧数据源收尾失败（忽略）", { detail: (error as Error).message });
  }
  const { source } = await ctx.registry.use(effective.active);
  // 源重启会从 seq=1 重放：先轮换落库会话，否则新行撞 `uq_events_session_seq` 被静默丢光
  // （§5.4 / Go internal/transport/server.go:562-566 同位）。**首挂载不走这里**（`startGateway`
  // 直接调 `attachSource`），所以 `enabled=true` 时库里那一行是 Open 建的，不是这里多建的。
  ctx.store?.rotateSession(source.kind);
  ctx.logger.info("gateway", "数据源已切换，时间线重放", {
    reason,
    kind: source.kind,
    giftCoin: effective.giftCoin,
    seed: effective.seed,
  });
  await attachSource(ctx, source);
}

/* ---------------- 入站 API（config.apply / action.pin / rundown.save / filter.append） ---------------- */

export function createInboundApi(ctx: GatewayContext): InboundApi {
  const { logger, now, paths } = ctx;
  return {
    async applyConfig(patch: GatewayConfigPatch) {
      // `configDir` 仍随补丁一起交给 applyPatch，但不参与判定：路径限域随 DEC-85 退役，
      // 保留形参只为与 Go `runtimecfg.ApplyPatch(base, patch, configDir)` 的调用面对齐（DEC-108）。
      const result = applyPatch(ctx.effective, patch, { configDir: paths.configDir });
      if (!result.ok) return { ok: false, issues: result.issues };
      // `filter.reload === true`：先从盘上重读模板 + 本机覆盖并校验，失败**整帧拒**——
      // 旧生效值、旧名单、旧底稿都不动（Go internal/transport/server.go:585-620 同序）。
      // 「补丁先算、重读后做」同样是判据：补丁自身非法时不该碰盘。
      const wantsReload = patch.filter?.reload === true;
      let reloaded: OverlayConfig | undefined;
      if (wantsReload) {
        const boot = loadBootstrap(paths);
        if (!boot.config) {
          const issues: ConfigIssue[] =
            boot.issues.length > 0
              ? boot.issues
              : [
                  {
                    path: "(file)",
                    code: "type",
                    message: boot.message,
                    expected: "config",
                    received: boot.state,
                  },
                ];
          logger.warn("config", "名单重读失败：在盘配置不可用", {
            state: boot.state,
            fields: issues.map((i) => i.path).join(","),
          });
          return { ok: false, issues };
        }
        reloaded = boot.config;
      }
      // 增强通道的许可位要在改值之前取，否则下面比不出「改了什么」
      const prevEnhancer = { ...ctx.effective.enhancer };
      ctx.effective = result.effective;
      if (reloaded) adoptConfigDoc(ctx, reloaded as unknown as Record<string, unknown>, true);
      ctx.registry.setGiftCoin(ctx.effective.giftCoin);
      ctx.registry.setEnhancer(ctx.effective.enhancer.enabled);
      if (reloaded) {
        logger.info("config", "不上屏名单已重读", {
          exists: ctx.filter.exists,
          rules: ctx.filter.terms.length,
          skipped: ctx.filter.parseErrors.length,
        });
      }
      // 增强通道的许可位是承重位：`enabled` / `ackRisk` 缺一就不拨号，改完不重拨就等于
      // 「界面已开但链路没起」（Go server.go:625-634）。stub 通道的 REQ-19 口径
      // （只改快照、不重放时间线）因此原样保留，这条额外重拨只在当前通道是 enhancer 时发生。
      const enhancerTouched =
        ctx.registry.kind === "enhancer" &&
        (prevEnhancer.enabled !== ctx.effective.enhancer.enabled ||
          prevEnhancer.ackRisk !== ctx.effective.enhancer.ackRisk);
      if (result.restartSource || enhancerTouched) {
        const reason = result.changed.join(",");
        await restartSource(
          ctx,
          enhancerTouched ? `${reason}（增强通道许可已改，需重拨）` : reason,
        );
      }
      return {
        ok: true,
        changed: result.changed,
        restartSource: result.restartSource || enhancerTouched,
      };
    },
    pin(refId: string) {
      return ctx.hub.buildPin(refId);
    },
    /* ---------------- 本机层写盘（DEC-51 / DEC-85） ----------------
       写盘目标只来自 `paths.rundownFile` 与 `paths.configLocalFile` 两处派生值，
       不接受请求体给路径——`filter.append` 的载荷里连路径字段都没有（正文内联进本机覆盖层）。
       清单这里**不留内存副本**：磁盘是唯一真相，`/status` 与每次读 / 写都现算，于是「被拒的
       保存不改读数」是结构性成立，而不是靠记得回滚。名单相反，必须过 `adoptConfigDoc` 同批换
       底稿与投影（见 `gateway-state.ts` 的那段注释）。文件上界见 `PERSIST_LIMITS`，端点只绑环回，
       逐次读取的代价可接受。 */

    rundownDoc() {
      const read = readRundownDoc(paths.rundownFile);
      if (read.invalid !== null) {
        // 「在盘但不可用」与「不在盘」在 /status 上同形（AC-A-53 的探测机判据），差别只进日志
        logger.warn("rundown", "在盘清单不可用，按空清单服务", { detail: read.invalid });
        return { ok: false, doc: read.doc, reasonCode: "doc-invalid", detail: read.invalid };
      }
      return { ok: true, doc: read.doc };
    },
    saveRundown(rev: unknown, items: unknown) {
      const result = saveRundownFile(paths.rundownFile, { rev, items }, now);
      if (!result.ok) {
        logger.warn("rundown", `清单保存被拒绝（${result.reasonCode}）`, { detail: result.detail });
        return { ok: false, doc: result.doc, reasonCode: result.reasonCode, detail: result.detail };
      }
      logger.info("rundown", "当日计划已原子写入", {
        rev: result.doc.rev,
        items: result.doc.items.length,
        bytes: result.bytes,
        keptBackup: result.backup !== null,
      });
      return { ok: true, doc: result.doc };
    },
    appendFilterLine(line: unknown) {
      const plan = planFilterAppend(rulesOf(ctx.configDoc), line);
      if (!plan.ok) {
        logger.warn("filter", `名单追加被拒绝（${plan.reasonCode}）`, { detail: plan.detail });
        return { ok: false, reasonCode: plan.reasonCode, detail: plan.detail };
      }
      // **先验证再落盘**（Go internal/transport/server.go:694-749）：本机覆盖层一旦写坏，
      // 下一次装载会整份进 `invalid`，所以「按追加后的本机层合并模板」必须先过校验表。
      // 入库模板在这里是必需的——本机层只含被改的那枚键，合不出可校验的整份配置。
      const baseRead = readYamlFile(paths.configBaseFile);
      if (!baseRead.ok) {
        const detail = `入库配置不可用（${baseRead.reason}）`;
        logger.warn("filter", "名单追加被拒绝（read-failed）", { detail });
        return { ok: false, reasonCode: "read-failed", detail };
      }
      const staged = stageLocalYamlPatch(
        paths.configLocalFile,
        ["filter", "rules"],
        plan.nextRules,
        {
          literal: true,
          headComment:
            "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；" +
            "filter.append 只改 filter.rules 键，其余覆盖与 secrets 保留",
        },
      );
      if (!staged.ok) {
        logger.warn("filter", `名单追加被拒绝（${staged.reasonCode}）`, { detail: staged.detail });
        return { ok: false, reasonCode: staged.reasonCode, detail: staged.detail };
      }
      const reject = (detail: string) => {
        logger.warn("filter", "名单追加被拒绝（read-failed）", { detail });
        return { ok: false, reasonCode: "read-failed", detail };
      };
      const merged = deepMerge(baseRead.value, staged.value);
      if (typeof merged !== "object" || merged === null || Array.isArray(merged)) {
        return reject("合并后配置不可用（invalid-fields）");
      }
      const configRaw: Record<string, unknown> = merged as Record<string, unknown>;
      delete configRaw["secrets"];
      const verdict = validateOverlayConfig(configRaw);
      if (!verdict.ok) {
        return reject(`合并后配置字段非法：${verdict.issues.map((i) => i.path).join(",")}`);
      }
      const wrote = writeAtomic(paths.configLocalFile, staged.text);
      if (!wrote.ok) {
        logger.warn("filter", `名单追加写盘失败（${wrote.reasonCode}）`, { detail: wrote.detail });
        return { ok: false, reasonCode: wrote.reasonCode, detail: wrote.detail };
      }
      // 写完走**既有装载路径**（DEC-51 第 3 项 / DEC-85）：追加成功即等于生效，因此不需要回执帧。
      // 重读仍走 loadBootstrap 而不是直接用刚算好的 merged —— 手改过的本机层可能带 secrets，
      // 只有装载侧会给出口径一致的房间解析与脱敏视图。
      const boot = loadBootstrap(paths);
      if (!boot.config) {
        return reject("本机配置不可用，追加已写盘但未重读");
      }
      adoptConfigDoc(ctx, boot.config as unknown as Record<string, unknown>, true);
      logger.info("filter", "名单已追加并重读", {
        rules: ctx.filter.terms.length,
        skipped: ctx.filter.parseErrors.length,
        created: staged.created,
        bytes: wrote.bytes,
      });
      return { ok: true };
    },

    /* ---------------- 主题（DEC-61～DEC-64） ---------------- */

    themeState() {
      return ctx.themeState;
    },
    saveTheme(theme: unknown): InboundThemeResult {
      const issues = validateThemeConfig(theme);
      if (issues.length > 0) {
        logger.warn("theme", "主题校验未通过", {
          fields: issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "invalid-theme",
          issues: issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const normalized = toThemeConfig(theme as ThemeConfig);
      /* 主题写盘走**本机覆盖层就地改写**（DEC-85 / DEC-88 形制，逐条对齐 Go
         internal/transport/server.go:805-882）：底稿是在库模板 `config/config.yaml`，
         本机层只写 `theme` 一枚键，其余覆盖与内联 secrets、注释原样保留。
         退役前的这一枚直接把合并结果 `JSON.stringify` 写回单一配置文件——那会抹掉用户的
         其它手改，也是模板里 `_doc` 说明丢失的原因；配置形制换成两份 YAML 后必须改成本机层就地改。 */
      const baseRead = readYamlFile(paths.configBaseFile);
      if (!baseRead.ok) {
        logger.warn("theme", "在盘配置不可读，拒绝用主题写入覆盖", { reason: baseRead.reason });
        return { ok: false, reasonCode: "config-invalid" };
      }
      const isMap = (v: unknown): v is Record<string, unknown> =>
        typeof v === "object" && v !== null && !Array.isArray(v);
      if (!isMap(baseRead.value)) {
        // 模板存在但根节点不是映射：Go 在这里把整份值送校验表，只为给出字段级原因
        const checked = validateOverlayConfig(baseRead.value);
        logger.warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖", {
          fields: checked.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: checked.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const staged = stageLocalYamlPatch(paths.configLocalFile, ["theme"], normalized, {
        headComment:
          "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；" +
          "SaveTheme 只改 theme 键，其余覆盖与 secrets 保留",
      });
      if (!staged.ok) {
        logger.warn("theme", "本机覆盖配置非法，拒绝用主题写入覆盖", { detail: staged.detail });
        return { ok: false, reasonCode: "config-invalid" };
      }
      const merged = deepMerge(baseRead.value, staged.value);
      if (!isMap(merged)) {
        const checked = validateOverlayConfig(merged);
        logger.warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖", {
          fields: checked.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: checked.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      // secrets 不是 OverlayConfig 的字段，留着它会让校验表判「未知字段」（装载侧同一处理）
      delete merged["secrets"];
      const verdict = validateOverlayConfig(merged);
      if (!verdict.ok) {
        logger.warn("theme", "在盘配置字段非法，拒绝用主题写入覆盖", {
          fields: verdict.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: verdict.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const wrote = writeAtomic(paths.configLocalFile, staged.text);
      if (!wrote.ok) {
        logger.warn("theme", "主题写盘失败", {
          reasonCode: wrote.reasonCode,
          detail: wrote.detail,
        });
        return { ok: false, reasonCode: wrote.reasonCode };
      }
      // 名单正文没被触碰，因此只换底稿、不重读（Go 也只在 filter 腿里 setFilter）
      adoptConfigDoc(ctx, merged, false);
      ctx.themeState = {
        rev: ctx.themeState.rev + 1,
        theme: resolveTheme(normalized),
        config: normalized,
      };
      logger.info("theme", "主题已写入本机配置", {
        rev: ctx.themeState.rev,
        template: normalized.template,
        style: normalized.style,
        bytes: wrote.bytes,
      });
      return { ok: true, state: ctx.themeState };
    },
  };
}

/**
 * **从盘重读整份配置并让它生效**——只给 Node 并行开发载体用（DEC-108 补充轮，交付面没有这条通路）。
 *
 * 成因：`config.apply` 只改运行期有效值、不写盘（`docs/03` 未落码项），而排障时人手改的是
 * `config/config.local.yaml`；Go 载体上这一步必须重启进程（`internal/transport/server.go:178`
 * 只在启动时装载一次，2026-12-27 的「配了房号仍无弹幕」就绕在这条上）。本函数把「重读」做成
 * 一次**不重启进程**的动作，让改文件→看效果的循环变成秒级。
 *
 * 它**不引入新判据**，全部复用现役路径：装载与校验走 `loadBootstrap()`（与启动期同一个函数、
 * 同一张校验表），名单重读走 `adoptConfigDoc(…, true)` + `loadFilterList()`，重放数据源走
 * `restartSource()`，重启谓词与 `applyPatch()` 的 `restartSource` 同集合（`source.active` /
 * `source.seed` / `thresholds.giftCoin`，再加 enhancer 两枚许可位——见 `applyConfig` 的
 * `enhancerTouched`）。三条不变量：
 *   1. **失败整份不动**：在盘配置不可用（YAML 坏 / 校验表拒）时旧的 effective、名单、主题、
 *      底稿一个都不改，只回 `{ ok: false }` + 定位——脏文件不该把在跑的会话带进未定义态；
 *   2. **`--seed` / `--source` 旗标仍压过盘**：起进程时显式给的调试旗标不被一次文件改动顶掉，
 *      否则「我明明写了 `--seed 7`」的读数会随保存悄悄变味（这条与启动期 `effectiveFromConfig`
 *      之后的两次覆盖同序）；
 *   3. **不回显正文**（REQ-34 / REQ-21）：`changed` 只给契约路径名，`detail` 只给装载说明，
 *      名单条数与昵称、`secrets` 真值都不进返回值与日志。
 *
 * 已知不覆盖的面（按现状登记，不做 silently）：`transport.*` 改端口 / 绑定要重启进程才生效
 * （监听套接字已建），`persist.*` 同理；这两条在 Go 侧也是重启才生效。
 */
export async function reloadConfigFromDisk(
  ctx: GatewayContext,
  reason = "file",
): Promise<ConfigReloadResult | UnavailableReloadResult> {
  const { logger, now, options, paths } = ctx;
  const boot = loadBootstrap(paths);
  if (!boot.config) {
    // 与 applyConfig 的 filter.reload 腿同形制：装载失败整帧拒，旧生效值原样留着
    logger.warn("config", "配置重读被拒绝：在盘配置不可用", {
      state: boot.state,
      fields: boot.issues.map((i) => i.path).join(","),
    });
    return {
      ok: false,
      reasonCode: "invalid",
      changed: [],
      restartSource: false,
      clientsNotified: 0,
      detail: boot.message,
      issues: boot.issues,
    };
  }

  const effective = ctx.effective;
  const next = effectiveFromConfig(boot.config);
  if (options.seed !== undefined) next.seed = options.seed;
  if (options.source !== undefined) next.active = options.source;

  const changed: string[] = [];
  const diff = (path: string, before: unknown, after: unknown): void => {
    if (before !== after) changed.push(path);
  };
  diff("source.active", effective.active, next.active);
  diff("source.seed", effective.seed, next.seed);
  diff("thresholds.giftCoin", effective.giftCoin, next.giftCoin);
  diff("audio.volume", effective.volume, next.volume);
  diff("audio.enabled", effective.audioEnabled, next.audioEnabled);
  diff("feed.maxItems", effective.maxItems, next.maxItems);
  diff("feed.opsBuffer", effective.opsBuffer, next.opsBuffer);
  diff("source.enhancer.enabled", effective.enhancer.enabled, next.enhancer.enabled);
  diff("source.enhancer.ackRisk", effective.enhancer.ackRisk, next.enhancer.ackRisk);
  diff("filter.rules", effective.filterRules, next.filterRules);
  // 主题只比归一化后的投影：`theme` 段没动时不该把 rev 推前（rev 是界面上的「换过一次主题」计数）
  const themeChanged =
    JSON.stringify(boot.config.theme ?? null) !== JSON.stringify(ctx.configDoc?.theme ?? null);

  if (changed.length === 0 && !themeChanged) {
    // 自己写盘也会触发文件监视，这条臂保证「自己写的」不会变成一次可见的重载
    logger.debug("config", "配置重读无差异", { reason });
    return {
      ok: true,
      changed: [],
      restartSource: false,
      clientsNotified: 0,
      detail: "在盘配置与生效值一致，未改动",
    };
  }

  const previous = effective;
  const wasEnhancerChannel = ctx.registry.kind === "enhancer";
  ctx.bootstrap = boot; // `/status.bootstrap` 与源上下文里的 roomRef / codeRef 随这次重读换值
  ctx.effective = next;
  adoptConfigDoc(ctx, boot.config as unknown as Record<string, unknown>, true);
  ctx.registry.setGiftCoin(ctx.effective.giftCoin);
  ctx.registry.setEnhancer(ctx.effective.enhancer.enabled);
  if (themeChanged) {
    ctx.themeState = {
      rev: ctx.themeState.rev + 1,
      theme: resolveTheme(boot.config.theme),
      config: boot.config.theme ? toThemeConfig(boot.config.theme) : { ...DEFAULT_THEME_CONFIG },
    };
  }

  const restart =
    changed.includes("source.active") ||
    changed.includes("source.seed") ||
    changed.includes("thresholds.giftCoin") ||
    (wasEnhancerChannel &&
      (previous.enhancer.enabled !== ctx.effective.enhancer.enabled ||
        previous.enhancer.ackRisk !== ctx.effective.enhancer.ackRisk));
  if (restart) await restartSource(ctx, `配置盘重读（${reason}）`);

  // 补发快照：ops 页的「权威对齐」档位认的就是下一次 `session.snapshot`（DEC-94），
  // 不补发则界面要等客户端重连才对齐——那正是热更调试最费时间的部分。
  const hub = ctx.hub;
  let notified = 0;
  ctx.clients.eachOpen((hubClient) => {
    const snapshotSeq = hubClient.seq + 1;
    hub.sendDirect(
      hubClient,
      "session.snapshot",
      hub.snapshotPayloadFor(hubClient.id, snapshotSeq),
      snapshotSeq,
    );
    if (themeChanged) {
      hub.sendDirect(hubClient, "theme.state", themeStatePayload(ctx), hubClient.seq + 1);
    }
    notified += 1;
  });

  logger.info("config", "配置已从盘重读并生效", {
    fields: changed.join(","),
    themeRev: ctx.themeState.rev,
    restartSource: restart,
    clientsNotified: notified,
    active: ctx.effective.active,
    filterRules: ctx.filter.terms.length,
  });
  return {
    ok: true,
    changed,
    restartSource: restart,
    clientsNotified: notified,
    detail: changed.length > 0 ? changed.join(",") : "仅主题段变化",
  };
}
