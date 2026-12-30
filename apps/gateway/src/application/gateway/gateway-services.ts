/**
 * 网关用例层（DDD 分层批自 `apps/gateway/src/server.ts` 拆出；判据出处随原文件：
 * T-1.2 / T-2.2 / T-2b.2 / DEC-51 / DEC-61～DEC-64 / DEC-85 / DEC-108 补充轮 / REQ-19 / REQ-21 / REQ-24 / REQ-26 / REQ-27 / REQ-34）
 *
 * 这里放的是**与「怎么进来」无关的动作**：数据源接线、六条入站写通道（`config.apply` /
 * `action.pin` / `rundown.save` / `filter.append` / `storage.save` / `secrets.set`）、主题写盘，
 * 以及开发载体的从盘重读。后两条是 DEC-112 补的最后一对写通道（落库开关 + 本机凭据）。
 * 帧面（`interfaces/ws`）拿到 `InboundApi` 后直接调用它们，HTTP 面（`interfaces/http`）
 * 与 `handle.*` 也只是转手——所以 Go 的 `internal/transport/server.go` 里那些**混在
 * handler 体内**的写盘与判定，在本层是独立可测的函数（DEC-109 的对账表按这条分行）。
 *
 * 不变量原样继承 `server.ts`：**不抛**（REQ-27）。失败一律转成日志 + 计数 + 可读结果；
 * 写通道**先验证再落盘**，失败时旧的生效值 / 名单 / 主题 / 底稿一个都不动。
 */
import {
  DEFAULT_THEME_CONFIG,
  maskSecret,
  resolveTheme,
  toThemeConfig,
  validateOverlayConfig,
  validateThemeConfig,
  type ConfigIssue,
  type Envelope,
  type LinkStatus,
  type OverlayConfig,
  type SecretsDocument,
  type SourceContext,
  type ThemeConfig,
} from "@soforge/live-layout-shared/server";
import { loadBootstrap } from "../../infrastructure/config/bootstrap.js";
import { readYamlFile } from "../../infrastructure/config/paths.js";
import {
  planFilterAppend,
  readRundownDoc,
  saveRundown as saveRundownFile,
  stageLocalYamlEdits,
  stageLocalYamlPatch,
  stageLocalYamlSecrets,
  writeAtomic,
} from "../../infrastructure/persistence/persist.js";
import { openliveCredential } from "../../infrastructure/config/openlive-credentials.js";
import {
  applyPatch,
  deepMerge,
  effectiveFromConfig,
  type GatewayConfigPatch,
} from "../../domain/config/runtime-config.js";
import type {
  InboundApi,
  InboundSecretsResult,
  InboundSecretsState,
  InboundStorageResult,
  InboundStorageState,
  InboundThemeResult,
} from "../session/hub.js";
import type { GatewaySource } from "../source/sources.js";
import {
  adoptConfigDoc,
  currentSource,
  persistEnabledTarget,
  rulesOf,
  storageStatus,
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
    /* ---------------- 落库开关（DEC-88 / DEC-112） ---------------- */

    storageState() {
      return storageStateOf(ctx);
    },
    saveStorage(payload: unknown): InboundStorageResult {
      const issues: WriteIssue[] = [];
      if (!isPlain(payload)) {
        // Go 的形制：载荷整体不是对象时，报的是 `enabled` 一枚 type issue，而不是「载荷不是对象」
        issues.push({ path: "enabled", code: "type", message: "enabled 必须是布尔值" });
      } else {
        for (const key of Object.keys(payload)) {
          if (key !== "enabled") {
            issues.push({ path: key, code: "unknown-key", message: `未知字段 ${key}` });
            continue;
          }
          if (typeof payload[key] !== "boolean") {
            issues.push({ path: "enabled", code: "type", message: "enabled 必须是布尔值" });
          }
        }
        if (!Object.hasOwn(payload, "enabled")) {
          issues.push({ path: "enabled", code: "missing", message: "缺少 enabled" });
        }
      }
      if (issues.length > 0) {
        logger.warn("storage", "落库开关载荷校验未通过", {
          fields: issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "invalid-payload",
          issues: issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const enabled = (payload as { enabled: boolean }).enabled;
      const rejected = (detail: string, checked?: { issues: ConfigIssue[] }) => {
        logger.warn("storage", "在盘配置字段非法，拒绝用落库开关写入覆盖", {
          fields: (checked?.issues ?? []).map((i) => i.path).join(","),
          detail,
        });
        return {
          ok: false as const,
          reasonCode: "config-invalid",
          ...(checked
            ? { issues: checked.issues.map((i) => ({ path: i.path, message: i.message })) }
            : {}),
        };
      };
      const baseRead = readYamlFile(paths.configBaseFile);
      if (!baseRead.ok) {
        logger.warn("storage", "在盘配置不可读，拒绝用落库开关写入覆盖", {
          reason: baseRead.reason,
        });
        return { ok: false, reasonCode: "config-invalid" };
      }
      if (!isPlain(baseRead.value))
        return rejected("模板根节点不是映射", validateOverlayConfig(baseRead.value));
      const staged = stageLocalYamlEdits(
        paths.configLocalFile,
        [{ path: ["persist", "enabled"], value: enabled }],
        {
          headComment:
            "config/config.local.yaml — 本机覆盖写（已被 .gitignore 忽略）；" +
            "storage.save 只改 persist.enabled 键，其余覆盖与 secrets 保留",
        },
      );
      if (!staged.ok) {
        logger.warn("storage", "本机覆盖配置非法，拒绝用落库开关写入覆盖", {
          reasonCode: staged.reasonCode,
          detail: staged.detail,
        });
        return { ok: false, reasonCode: "config-invalid" };
      }
      const merged = deepMerge(baseRead.value, staged.value);
      if (!isPlain(merged)) return rejected("合并后的配置形状非法");
      // secrets 不是 OverlayConfig 的字段，留着它会让校验表判「未知字段」（装载侧同处理）
      delete merged["secrets"];
      const verdict = validateOverlayConfig(merged);
      if (!verdict.ok) return rejected("合并后字段非法", verdict);
      const wrote = writeAtomic(paths.configLocalFile, staged.text);
      if (!wrote.ok) {
        logger.warn("storage", "落库开关写盘失败", {
          reasonCode: wrote.reasonCode,
          detail: wrote.detail,
        });
        return { ok: false, reasonCode: wrote.reasonCode };
      }
      // 只换底稿、不重读、**不启停存储**（DEC-88 的「重启生效」由 state.restartRequired 外显）：
      // 热启停一条落库旁路会让 `/status.storage` 在无人重启的情况下换语义，
      // 而 DEC-112 定的驱动档位与库文件都在构造期决定，做不到「就地换档」。
      adoptConfigDoc(ctx, merged, false);
      logger.info("storage", "落库开关已写入本机配置（重启生效）", {
        enabled,
        bytes: wrote.bytes,
      });
      return { ok: true, state: storageStateOf(ctx) };
    },

    /* ---------------- 本机凭据写盘（DEC-95 卡 A / DEC-112） ---------------- */

    secretsState() {
      return secretsStateOf(ctx);
    },
    async saveSecrets(payload: unknown): Promise<InboundSecretsResult> {
      const parsed = parseSecretsPayload(payload);
      if (parsed.issues.length > 0) {
        logger.warn("secrets", "凭据载荷校验未通过", {
          detail: parsed.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "invalid-payload",
          issues: parsed.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      // 目标键名取自**在盘生效配置**（Go 同）：读不到引用名就不知道往哪写，宁拒不可造孤儿键——
      // 写 `secrets.rooms.primary` 而配置念的是别的引用名，界面会显示「已写入」而源永远读不到。
      const roomView = ctx.bootstrap.room;
      const credRef = openliveCredential(ctx.bootstrap.secrets).ref;
      if (!roomView || roomView.idRef === "" || roomView.codeRef === "") {
        logger.warn("secrets", "在盘配置不可读，拒绝写凭据（引用名未知）", {
          detail: "secrets-ref-unknown",
        });
        return { ok: false, reasonCode: "config-invalid" };
      }
      const baseRead = readYamlFile(paths.configBaseFile);
      if (!baseRead.ok) {
        logger.warn("secrets", "在盘配置不可读，拒绝用凭据写入覆盖", { reason: baseRead.reason });
        return { ok: false, reasonCode: "config-invalid" };
      }
      if (!isPlain(baseRead.value)) {
        const checked = validateOverlayConfig(baseRead.value);
        logger.warn("secrets", "在盘配置字段非法，拒绝用凭据写入覆盖", {
          detail: checked.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: checked.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const staged = stageLocalYamlSecrets(
        paths.configLocalFile,
        { idRef: roomView.idRef, codeRef: roomView.codeRef, credRef },
        { room: parsed.room, sessdata: parsed.sessdata, authCode: parsed.authCode },
      );
      if (!staged.ok) {
        logger.warn("secrets", "本机覆盖配置的 secrets 段形状非法，拒绝写凭据", {
          reasonCode: staged.reasonCode,
          detail: staged.detail,
        });
        // Go 的两支也分流：非映射的中间层报错时带 `secrets` 一条 issue，读盘/解析失败只给原因码
        return staged.reasonCode === "write-failed"
          ? {
              ok: false,
              reasonCode: "config-invalid",
              issues: [{ path: "secrets", message: staged.detail }],
            }
          : { ok: false, reasonCode: "config-invalid" };
      }
      const merged = deepMerge(baseRead.value, staged.value);
      if (!isPlain(merged)) {
        logger.warn("secrets", "合并后的配置形状非法，拒绝写凭据", { detail: "(空)" });
        return { ok: false, reasonCode: "config-invalid" };
      }
      // 校验的是「去掉 secrets 之后剩下的覆盖面」：secrets 段本身不在声明式 schema 里（DEC-87）
      delete merged["secrets"];
      const verdict = validateOverlayConfig(merged);
      if (!verdict.ok) {
        logger.warn("secrets", "在盘配置字段非法，拒绝用凭据写入覆盖", {
          detail: verdict.issues.map((i) => i.path).join(","),
        });
        return {
          ok: false,
          reasonCode: "config-invalid",
          issues: verdict.issues.map((i) => ({ path: i.path, message: i.message })),
        };
      }
      const wrote = writeAtomic(paths.configLocalFile, staged.text);
      if (!wrote.ok) {
        logger.warn("secrets", "凭据写盘失败", {
          reasonCode: wrote.reasonCode,
          detail: wrote.detail,
        });
        return { ok: false, reasonCode: wrote.reasonCode };
      }
      // 写盘成功即重装载（DEC-95 §2.4 的「无需重启」由这条腿兑现）：与 `persist.enabled` 不同，
      // 房间号与 SESSDATA 今天读不到就是「无弹幕」，等不起一次重启。
      // 走 `loadBootstrap` 而不是直接用刚算好的 merged —— 只有装载侧给出口径一致的房间解析
      // 与脱敏视图（`secrets.state` 的 idRef / credentialRef 都取自它）。
      const boot = loadBootstrap(paths);
      if (!boot.config) {
        logger.warn("secrets", "凭据已写盘但重装载失败，需重启网关", {
          state: boot.state,
          detail: boot.message,
        });
        return { ok: false, reloadFailed: true, state: secretsStateOf(ctx) };
      }
      ctx.bootstrap = boot;
      adoptConfigDoc(ctx, boot.config as unknown as Record<string, unknown>, true);
      // 换了房号或登录态就要重拨：一条 WS 只允许一次 AUTH，也不存在「一连接订多房」（DEC-96 §2.2）。
      // stub 不吃任何凭据，重拨只会打断时间线，因此不动（Go `restartSourceForSecrets` 同判据）。
      const kind = ctx.registry.kind;
      if (kind === "enhancer" || kind === "open") {
        await restartSource(ctx, `本机凭据已改（${kind} 需重拨）`);
      }
      const state = secretsStateOf(ctx);
      logger.info("secrets", "本机凭据已写入覆盖文件", {
        idRef: roomView.idRef,
        room: maskSecret(parsed.room),
        sessdata: maskSecret(parsed.sessdata),
        // 只念条目名与脱敏位：身份码原文绝不进日志（与 sessdata 同档，REQ-34）
        credentialRef: credRef,
        authCode: maskSecret(parsed.authCode),
        bytes: wrote.bytes,
      });
      return { ok: true, state };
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

/* ---------------- 本机凭据与落库开关的状态投影（DEC-88 / DEC-95 卡 A / DEC-112） ---------------- */

/** 写帧自己的字段级问题（`ConfigIssue` 还要求 expected / received，载荷校验给不出也不该编） */
interface WriteIssue {
  path: string;
  code: string;
  message: string;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 房间号的收值形制：纯数字 1～15 位（B 站长号今天 9～10 位，上限留余量）。
 * 刻意不含空白与符号：写进 secrets 的值要能被引用解析原样取回当 WS 参数用。
 */
const ROOM_ID_PATTERN = /^[0-9]{1,15}$/;

/** SESSDATA 的长度上限（按 UTF-16 码元计）：现网实测 88 字符上下，上限只挡「把整段 HTML 粘进来」 */
const SESSDATA_MAX_CHARS = 512;

/**
 * 主播身份码的长度上限：现网形制是 32 位十六进制串，这里给 4 倍余量。
 * 这一枚刻意比 SESSDATA 松（不要求字符集，只要求非空与无控制符），因为它是开播期会被
 * 界面反复覆盖写的临时值（2026-12-27 现网复核：**长期有效直到主动重置**，旧记载「5 分钟」已作废）。
 */
const AUTH_CODE_MAX_CHARS = 128;

/**
 * `storage.state` 的投影：配置目标值（`configDoc.persist.enabled`）+ 运行期快照
 * （与 `/status.storage` 同一份 `storageStatus()`）+ 恒 true 的 `restartRequired`。
 *
 * 「目标值」与「已生效」是两件事，这一帧把两件事分列外显：界面显示 `enabled: true` 而
 * `storage.state: "disabled"` 就是「写了但没重启」，不是落库坏了（DEC-88 的判据形状）。
 */
export function storageStateOf(ctx: GatewayContext): InboundStorageState {
  return {
    enabled: persistEnabledTarget(ctx),
    storage: storageStatus(ctx),
    restartRequired: true,
  };
}

/** 取 `secrets.<表>.<引用名>` 的原文；**引用名为空给 null**（Go `secretRefValue` 的两分支） */
function secretRefValue(
  secrets: SecretsDocument | undefined,
  table: "rooms" | "codes",
  ref: string,
): unknown {
  if (ref === "") return null;
  return secrets?.[table]?.[ref];
}

/** 取 `secrets.credentials.<ref>.<key>` 的原文（只在函数间流转，调用方一律先过 `maskSecretAt`） */
function credentialValue(
  secrets: SecretsDocument | undefined,
  ref: string,
  key: "accessKey" | "accessSecret" | "authCode",
): unknown {
  if (ref === "") return null;
  return secrets?.credentials?.[ref]?.[key];
}

/**
 * 把「盘上任意节点」折成脱敏表述，逐分支对位 Go 的 `contract.MaskSecret`：
 * 键不存在 → `missing`；存在但不是串（null / 数字 / 布尔 / 容器）→ `placeholder`；
 * 是串 → `placeholder`（占位词形）或 `set(len=N)`。
 *
 * 共享包的 `maskSecret()` 只吃 `string | undefined`，直接把 `null` 交给它会念成 `missing`，
 * 于是「用户写了 `room:`（空值）」与「根本没有这一行」在界面上变成同一句话——这一层就是补这个差。
 */
function maskSecretAt(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null || typeof value !== "string") return "placeholder";
  return maskSecret(value);
}

/**
 * 本机凭据的**脱敏**视图（对位 Go `inboundAPI.SecretsState`）：现读盘 + 本进程装载值各算一次，
 * 两者的差异就是 `reloadRequired`。
 *
 * 两条轴分开外显：`room` / `sessdata` / 官方通道三枚是盘上真值的脱敏表述，`appId` 是数字所以
 * 只出三态（走 `openliveCredential().appIdState`，不经 `maskSecret`）。引用名（`idRef` /
 * `credentialRef`）不是秘密——运营要靠它们核对「界面写的是哪条」。
 */
export function secretsStateOf(ctx: GatewayContext): InboundSecretsState {
  // 现读盘（与 `/status` 的清单段同口径，DEC-51）：内存态只回答「本进程装载的是什么」，
  // 两者不一致才是 reloadRequired 的真含义——手改文件而未重启时它为 true（DEC-95 §2.4）。
  const disk = loadBootstrap(ctx.paths);
  const inMemory = ctx.bootstrap;
  const room = disk.room ?? inMemory.room;
  const idRef = room?.idRef ?? "";
  const codeRef = room?.codeRef ?? "";
  const diskRoom = secretRefValue(disk.secrets, "rooms", idRef);
  const diskSessdata = secretRefValue(disk.secrets, "codes", codeRef);
  // 官方通道四条腿都在 credentials 同一条目下，因此整段用同一个解析器读——
  // 它也是 Start 时真正喂给源的那份，两面不会各判一次。
  const diskCred = openliveCredential(disk.secrets);
  const memCred = openliveCredential(inMemory.secrets);
  return {
    idRef,
    sessdataRef: codeRef,
    room: maskSecretAt(diskRoom),
    sessdata: maskSecretAt(diskSessdata),
    credentialRef: diskCred.ref,
    accessKey: maskSecretAt(credentialValue(disk.secrets, diskCred.ref, "accessKey")),
    accessSecret: maskSecretAt(credentialValue(disk.secrets, diskCred.ref, "accessSecret")),
    authCode: maskSecretAt(credentialValue(disk.secrets, diskCred.ref, "authCode")),
    appId: diskCred.appIdState,
    // 盘上值与已装载值不一致：正常写入后恒 false，手改文件未重启时为 true。
    // 房间号与 SESSDATA 比的是**脱敏后**的串（同长度的改动读不出来），官方通道三枚比原文 ——
    // 这是 Go 侧现盘形制，照抄不改：这一位的用途是「有没有人对过盘」，不是「值变了几个字符」。
    reloadRequired:
      maskSecretAt(diskRoom) !== maskSecretAt(secretRefValue(inMemory.secrets, "rooms", idRef)) ||
      maskSecretAt(diskSessdata) !==
        maskSecretAt(secretRefValue(inMemory.secrets, "codes", codeRef)) ||
      diskCred.accessKeyId !== memCred.accessKeyId ||
      diskCred.accessKeySecret !== memCred.accessKeySecret ||
      diskCred.authCode !== memCred.authCode ||
      diskCred.appIdState !== memCred.appIdState,
  };
}

/**
 * 严格校验 `secrets.set` 载荷，返回去空白后的三枚值（未给的是空串）与 issue 序列。
 * 文案逐字对位 Go `parseSecretsPayload`（界面与用例都吃这些串）：未知键整帧拒，
 * 与 `storage.save` 同严格度——「多塞一枚键就静默忽略」会让界面上的拼写错误变成看不见的失效。
 */
function parseSecretsPayload(payload: unknown): {
  room: string;
  sessdata: string;
  authCode: string;
  issues: WriteIssue[];
} {
  const issues: WriteIssue[] = [];
  let room = "";
  let sessdata = "";
  let authCode = "";
  const scalarText = (key: "sessdata" | "authCode", raw: unknown, maxChars: number): string => {
    if (typeof raw !== "string") {
      issues.push({ path: key, code: "type", message: `${key} 必须是字符串` });
      return "";
    }
    const trimmed = raw.trim();
    if (trimmed === "") {
      issues.push({
        path: key,
        code: "empty",
        message: `${key} 给了就得是非空串（清空请改配置文件）`,
      });
      return "";
    }
    if (trimmed.length > maxChars) {
      issues.push({ path: key, code: "too-long", message: `${key} 超过 ${maxChars} 字符` });
      return "";
    }
    if (/[\x00-\x1F\x7F]/.test(trimmed)) {
      issues.push({ path: key, code: "format", message: `${key} 含控制字符` });
      return "";
    }
    return trimmed;
  };
  if (!isPlain(payload)) {
    issues.push({
      path: "(root)",
      code: "type",
      message: "载荷必须是对象，且 room / sessdata / authCode 至少给一枚",
    });
    return { room, sessdata, authCode, issues };
  }
  for (const key of Object.keys(payload)) {
    const raw = payload[key];
    if (key === "room") {
      if (typeof raw !== "string") {
        issues.push({ path: "room", code: "type", message: "room 必须是字符串" });
        continue;
      }
      const trimmed = raw.trim();
      if (trimmed === "") {
        issues.push({
          path: "room",
          code: "empty",
          message: "room 给了就得是数字串（清空请改配置文件）",
        });
        continue;
      }
      if (!ROOM_ID_PATTERN.test(trimmed)) {
        issues.push({ path: "room", code: "format", message: "房间号只能是 1～15 位数字" });
        continue;
      }
      room = trimmed;
    } else if (key === "sessdata") {
      sessdata = scalarText("sessdata", raw, SESSDATA_MAX_CHARS);
    } else if (key === "authCode") {
      // 官方通道的主播身份码（REQ-26 / 用户裁决：走运营面输入框，不落 CLI、不加新端点）。
      // 它与 SESSDATA **不同格**：写在 `credentials.<ref>.authCode` 而不是 `codes.<codeRef>`，
      // 因为后者今天装的是观众态 SESSDATA，两格共用会让官方通道把 SESSDATA 当身份码去打线上。
      authCode = scalarText("authCode", raw, AUTH_CODE_MAX_CHARS);
    } else {
      issues.push({ path: key, code: "unknown-key", message: `未知字段 ${key}` });
    }
  }
  if (issues.length === 0 && room === "" && sessdata === "" && authCode === "") {
    issues.push({
      path: "room",
      code: "missing",
      message: "room / sessdata / authCode 至少要给一枚",
    });
  }
  return { room, sessdata, authCode, issues };
}
