// 官方通道（internal/openlive）在网关侧的接线面（T-3.6 / REQ-26）。
//
// 与 enhancer 的接法有两处刻意的差别：
//  1. **没有反向构建门**：官方通道是合规主路（DEC-96 Q1 的 A 档把 enhancer 做成可摘除，
//     而不是把 openlive 也做成可摘除），因此本文件不带 build tag，全仓唯一 import
//     `internal/openlive` 的就是这里；
//  2. **凭据从 secrets.credentials 读，而不是从房间引用读**：官方通道的身份是应用级
//     access_key/access_secret + 项目 app_id + 主播身份码，与 SESSDATA 那格无关。
//
// 原文流向与 REQ-21 / REQ-34 同一条纪律：真值只走 `source.Context.Open` 这一条内存通道，
// 不进状态、日志、事件；本文件唯一的外显形态是 `missing | placeholder | set(len=N)` 与条目名。
package transport

import (
	"strconv"
	"strings"
	"sync"

	"github.com/iMocking/live-layout-plugins/internal/contract"
	"github.com/iMocking/live-layout-plugins/internal/logging"
	"github.com/iMocking/live-layout-plugins/internal/openlive"
	"github.com/iMocking/live-layout-plugins/internal/source"
)

// openliveDefaultCredential 是官方通道**首选**的凭据条目名。
// 取值来自 `contract.ExampleSecretsDocument` 里的 `credentials.default`——本轮不新增配置键
// （加一枚 `source.open.credentialRef` 要连改 docs/02 §6 的字段表与校验表，超出本批范围），
// 因此条目名固定，并留「表内恰好一条时用它」的兜底（见 openliveCredentials）。
const openliveDefaultCredential = "default"

// openliveCredential 是一条已解析的官方通道凭据（原文只在本机内存里，外显走 MaskSecret）。
type openliveCredential struct {
	ref             string
	accessKeyID     string
	accessKeySecret string
	authCode        string
	appID           int64
	// appIDState 是 `missing | placeholder | present`（contract.Ref* 三态）。
	// app_id **不能**走 MaskSecret：它是数字，而 MaskSecret 对非字符串一律念 placeholder，
	// 于是「填对了」也会显示成「没填」——这一枚必须自己判。
	appIDState string
	// entryExists 区分「条目不在」与「条目在但字段缺」，运营面的下一步文案要靠它分流。
	entryExists bool
}

// openliveCredentials 从合并后的 secrets 段挑一条凭据并读它的四枚字段。
//
// 选取规则（固定条目名而不做配置键的代价与让步都写在这里）：
//  1. `credentials.default` 在盘 ⇒ 用它（模板里的名字，用户照抄示例即命中）；
//  2. 否则表内**恰好一条** ⇒ 用它（没有第二种选择，不存在歧义）；
//  3. 否则（表空 / 多条且没有 default）⇒ 仍报 default 的缺项。
//
// 第 3 条为什么不在多条目里挑第一条：`Object.Keys()` 的序是插入序而不是任何用户可预期序，
// 拿 A 项目的密钥去开 B 项目的场会产出「连上了但下发的不是我的房间」这类最难归因的状态。
// 宁可报未配置，让运营面把条目名列出来。
//
// 「条目在不在盘、是不是对象」判定**不在这里重做**：走 `contract.ResolveCredential`——
// 它是本仓唯一的凭据可用性口径（缺段 / 非对象 / access 两键仍是模板占位都判不到 present），
// 复制一份谓词就会让「契约说没配、transport 说配了」两句话同时成立。本层只补它没有的
// 那条选择规则（default → 单条目兜底），并保留 RefPlaceholder 的条目继续读字段：
// 运营面要能说出「密钥还是占位、但身份码已经填上了」。
func openliveCredentials(secrets *contract.Object) openliveCredential {
	out := openliveCredential{ref: openliveDefaultCredential, appIDState: contract.RefMissing}
	if secrets == nil {
		return out
	}
	table := secrets.Get("credentials").ObjOrNil()
	if table == nil {
		return out
	}
	state, entry := contract.ResolveCredential(secrets, openliveDefaultCredential)
	if state == contract.RefMissing {
		if keys := table.Keys(); len(keys) == 1 {
			// default 不在表里且表里只有一条：这条兜底只换**条目名**，判定仍走同一枚契约口径。
			if altState, alt := contract.ResolveCredential(secrets, keys[0]); alt != nil {
				state, entry = altState, alt
				out.ref = keys[0]
			}
		}
	}
	if entry == nil {
		return out
	}
	out.entryExists = true
	out.accessKeyID = credentialFieldText(entry.Get("accessKey"))
	out.accessKeySecret = credentialFieldText(entry.Get("accessSecret"))
	out.authCode = credentialFieldText(entry.Get("authCode"))
	out.appID, out.appIDState = parseAppID(entry.Get("appId"))
	return out
}

// credentialFieldText 取「能当原文用的串」：缺键、非串、占位形态都归空串。
// 与 contract.IsPlaceholderValue 同判据，因此模板原样复制过来的 `<开放平台 access_key>`
// 在这里就是「没填」（T-3.6 的「未配置凭据」口径，也是 Available() 的输入）。
func credentialFieldText(v *contract.Value) string {
	if v == nil || contract.IsPlaceholderValue(v) {
		return ""
	}
	text, ok := v.Text()
	if !ok {
		return ""
	}
	return strings.TrimSpace(text)
}

// parseAppID 解析 `credentials.<ref>.appId`，返回 (值, 三态)。
// 吃数字与纯数字串两种形制：YAML 里 `appId: 1801...` 是标量数，而用户手加引号就成串，
// 两种都是「填了且填对了」，只认一种会让人被自己的引号判成未配置。
func parseAppID(v *contract.Value) (int64, string) {
	if v == nil || v.Kind == contract.KindMissing || v.IsNull() {
		return 0, contract.RefMissing
	}
	if v.IsFiniteNumber() {
		n := int64(v.Num)
		if n <= 0 || float64(n) != v.Num {
			// 0 / 负数 / 带小数 ⇒ 不是一枚项目 ID，按占位处理而不是「合法但为 0」。
			return 0, contract.RefPlaceholder
		}
		return n, contract.RefPresent
	}
	if v.IsString() {
		text := strings.TrimSpace(v.Str)
		if text == "" {
			return 0, contract.RefMissing
		}
		if contract.IsPlaceholderValue(v) {
			return 0, contract.RefPlaceholder
		}
		n, err := strconv.ParseInt(text, 10, 64)
		if err != nil || n <= 0 {
			return 0, contract.RefPlaceholder
		}
		return n, contract.RefPresent
	}
	// bool / 数组 / 对象：不是本项目 ID 该有的形制。
	return 0, contract.RefPlaceholder
}

// openliveFactory 返回**闭包持有的单例**工厂（同 enhancerFactory 的形制）。
//
// 注册表按通道缓存实例但每次都调工厂，两条同房间链路会各自开一个项目、各自发一次 start，
// 而官方侧对同一 app_id 的并发场次有限制——所以这里必须是单例，不是每次新建。
func openliveFactory(log *logging.Logger, now func() float64) func() source.Source {
	var once sync.Once
	var made *openlive.Source
	return func() source.Source {
		once.Do(func() {
			made = openlive.New(openlive.Options{
				Now: now,
				Log: func(level, msg string, fields *contract.Object) {
					if fields == nil {
						fields = contract.NewObject()
					}
					switch level {
					case "debug":
						log.Debug("openlive", msg, fields)
					case "error":
						log.Error("openlive", msg, fields)
					case "warn":
						log.Warn("openlive", msg, fields)
					default:
						log.Info("openlive", msg, fields)
					}
				},
			})
		})
		return made
	}
}

// attachOpenContext 把 secrets 段里的官方通道凭据填进 Start 上下文。
//
// 它必须在 `s.mu` 之外调用（本函数自己取锁）；secrets 原文只写进 ctx，由 openlive 持在内存里。
func (s *Server) attachOpenContext(ctx *source.Context) {
	s.mu.Lock()
	secrets := s.bootstrap.Secrets
	s.mu.Unlock()
	cred := openliveCredentials(secrets)
	ctx.Open.CredentialRef = cred.ref
	ctx.Open.AppID = cred.appID
	ctx.Open.AuthCode = cred.authCode
	ctx.Open.AccessKeyID = cred.accessKeyID
	ctx.Open.AccessKeySecret = cred.accessKeySecret
}
