// 密钥引用与脱敏表述（对应 packages/shared/src/secrets.ts，docs/02 §6 / REQ-1 / REQ-27 / DEC-1 / DEC-22）
//
// 归属：两端各有一份需同源（规格 §2.1）。纯函数：不碰文件系统（读文件在 paths / persist），
// 也不把原文写进任何日志或产物（REQ-34 / REQ-21）。
package contract

import "strings"

// RefPresent / RefMissing / RefPlaceholder 是引用在密钥文档中的解析状态。
const (
	RefPresent     = "present"
	RefMissing     = "missing"
	RefPlaceholder = "placeholder"
)

// RoomResolution 是房间引用的解析结果（原文只在本机内存中流转）。
type RoomResolution struct {
	State   string // configured / unconfigured
	IDRef   string
	CodeRef string
	RoomID  string
	Code    string
	Missing []string
	Summary string
	// HasRoomID / HasCode 表达 JS 的「键存在与否」（undefined 与空串在摘要里不同形制）。
	HasRoomID bool
	HasCode   bool
	// NeedRoom / NeedCode 是**当前数据源通道**对就绪判定的必需引用集（DEC-100）。
	//
	// `codes.<codeRef>` 在现盘的真实内容是观众态 SESSDATA（写入面 `internal/transport/secretscfg.go`，
	// 消费点 `internal/transport/server.go:512` → `internal/enhancer/enhancer.go:361`），而 enhancer
	// 空 SESSDATA 走匿名：2026-12-27 现网实测 uid=0、昵称打码、`chat.raw` 照常流入 ⇒ enhancer 不为
	// 它判「未配置」。官方通道的凭据是 `credentials.*.access_key/access_secret`（REQ-26），不吃这一格。
	// `stub` 与 `open`（含未知值）维持两枚都必需：默认通道是 `stub`，T-0.4 / AC-A-01 锁的「模板原样
	// 复制过去仍算未配置」就落在这一形制上；`open` 还没接流（占位源发 `source-not-ready`），
	// 宁可多报一条缺项，也不让它在缺凭据时静默出一屏空板。
	NeedRoom bool
	NeedCode bool
}

var placeholderPatterns = []string{
	`^$`, `^<.*>$`, `^\{\{.*\}\}$`, `(?i)^REPLACE_?ME$`, `(?i)^YOUR[_-].*`,
	`^(x|X){4,}$`, `^0+$`, `^\.\.\.$`,
}

var placeholderWords = []string{
	"example", "placeholder", "replace", "dummy", "fake", "todo", "changeme",
}

// IsPlaceholderValue 判定「明显不是真值」的占位形态（非字符串一律按占位处理）。
func IsPlaceholderValue(v *Value) bool {
	if v == nil || !v.IsString() {
		return true
	}
	trimmed := JsTrim(v.Str)
	for _, pattern := range placeholderPatterns {
		if matchesPattern(pattern, trimmed) {
			return true
		}
	}
	lower := strings.ToLower(trimmed)
	for _, word := range placeholderWords {
		if strings.Contains(lower, word) {
			return true
		}
	}
	return false
}

// MaskSecret 是脱敏表述：只说在不在、多长，绝不回显原文（REQ-34）。
func MaskSecret(value *Value) string {
	if value == nil || value.Kind == KindMissing {
		return "missing"
	}
	// 非字符串（null / bool / number / 数组）按占位形态处理——与 shared.maskSecret 的 vectors 同口径。
	if IsPlaceholderValue(value) {
		return "placeholder"
	}
	return "set(len=" + FormatInt(float64(JsLen(value.Str))) + ")"
}

func refState(table *Object, key string) string {
	if table == nil {
		return RefMissing
	}
	raw := table.Get(key)
	if raw.Kind == KindMissing {
		return RefMissing
	}
	if IsPlaceholderValue(raw) {
		return RefPlaceholder
	}
	return RefPresent
}

// roomRefsFor 是就绪判定对密钥引用的必需集（DEC-100；TS 侧 `secrets.ts` 的 `roomRefsFor` 同源）。
//
// 只有 `enhancer` 免掉 `codes.<codeRef>`：这一条是现网实测出来的，不是推断——空 SESSDATA 走完
// room_init → getDanmuInfo → WS AUTH 后 `DANMU_MSG` 正常流入（观众态匿名，uid=0）。免它不等于
// 它没用：填了就以登录态收流，所以外显要说「不要求」，不能说「用不上」。`open` 与未知值仍算必需
// （理由见 `RoomResolution.NeedCode`）。
func roomRefsFor(active string) (needRoom bool, needCode bool) {
	if active == "enhancer" {
		return true, false
	}
	return true, true
}

// ResolveRoomRefs 解析房间引用：缺文件、缺键、值是占位形态都是「未配置」，不抛异常。
//
// 「缺什么」按 `config.source.active` 取必需集（DEC-100）：enhancer 通道不因缺身份码而判未配置。
func ResolveRoomRefs(config *Object, secrets *Object) RoomResolution {
	idRef := ""
	codeRef := ""
	active := ""
	if config != nil {
		idRef = config.Get("room").ObjOrEmpty().Get("idRef").StringOr("")
		codeRef = config.Get("room").ObjOrEmpty().Get("codeRef").StringOr("")
		active = config.Get("source").ObjOrEmpty().Get("active").StringOr("")
	}
	needRoom, needCode := roomRefsFor(active)
	missing := []string{}
	if config == nil {
		missing = append(missing, "config（未找到运行配置文件）")
	}
	if secrets == nil {
		missing = append(missing, "secrets（未找到 config/config.local.yaml 的 secrets 段）")
	}

	var rooms, codes *Object
	if secrets != nil {
		rooms = secrets.Get("rooms").ObjOrNil()
		codes = secrets.Get("codes").ObjOrNil()
	}
	idState, codeState := RefMissing, RefMissing
	if secrets != nil {
		idState = refState(rooms, idRef)
		codeState = refState(codes, codeRef)
	}
	if secrets != nil && needRoom && idState != RefPresent {
		if idState == RefMissing {
			missing = append(missing, "rooms."+orEmptyRef(idRef))
		} else {
			missing = append(missing, "rooms."+idRef+"（占位值）")
		}
	}
	if secrets != nil && needCode && codeState != RefPresent {
		if codeState == RefMissing {
			missing = append(missing, "codes."+orEmptyRef(codeRef))
		} else {
			missing = append(missing, "codes."+codeRef+"（占位值）")
		}
	}

	out := RoomResolution{
		State:    "unconfigured",
		IDRef:    idRef,
		CodeRef:  codeRef,
		Missing:  missing,
		NeedRoom: needRoom,
		NeedCode: needCode,
	}
	if len(missing) == 0 {
		out.State = "configured"
		if needCode {
			out.Summary = "房间引用已解析（idRef=" + idRef + ", code=" +
				MaskSecret(codes.Get(codeRef)) + "）"
		} else {
			// 本通道不要求这一格：摘要既不许留 `code=missing` 的假缺项，也不许说成「用不上」（DEC-100）
			out.Summary = "房间引用已解析（idRef=" + idRef + "，本通道不要求身份码）"
		}
	} else {
		out.Summary = "未配置：" + strings.Join(missing, "、")
	}
	if secrets != nil && idState == RefPresent {
		out.RoomID = rooms.Get(idRef).Str
		out.HasRoomID = true
	}
	if secrets != nil && codeState == RefPresent {
		out.Code = codes.Get(codeRef).Str
		out.HasCode = true
	}
	return out
}

func orEmptyRef(ref string) string {
	if ref == "" {
		return "(空引用)"
	}
	return ref
}

// ResolveCredential 判定凭据是否可用（官方通道门控，REQ-26 / T-3.6）。
func ResolveCredential(secrets *Object, name string) (string, *Object) {
	if secrets == nil {
		return RefMissing, nil
	}
	creds := secrets.Get("credentials").ObjOrNil()
	if creds == nil {
		return RefMissing, nil
	}
	entry := creds.Get(name)
	if entry.Kind == KindMissing || !entry.IsObjectLike() || entry.IsArray() {
		return RefMissing, nil
	}
	ok := !IsPlaceholderValue(entry.Obj.Get("accessKey")) && !IsPlaceholderValue(entry.Obj.Get("accessSecret"))
	if ok {
		return RefPresent, entry.Obj
	}
	return RefPlaceholder, entry.Obj
}

// ResolveDsn 判定数据落库连接串是否可用（DEC-87；三态，同 ResolveCredential 形制）。
func ResolveDsn(secrets *Object, name string) (string, *Value) {
	if secrets == nil {
		return RefMissing, nil
	}
	dbs := secrets.Get("databases").ObjOrNil()
	if dbs == nil {
		return RefMissing, nil
	}
	entry := dbs.Get(name)
	if entry.Kind == KindMissing || !entry.IsObjectLike() || entry.IsArray() || entry.Obj == nil {
		return RefMissing, nil
	}
	dsn := entry.Obj.Get("dsn")
	// 缺键 / 非字符串 / 去空白后为空都算 dsn-missing；只有非空占位形态才是 dsn-placeholder
	if dsn.Kind == KindMissing || !dsn.IsString() || JsTrim(dsn.Str) == "" {
		return RefMissing, nil
	}
	if IsPlaceholderValue(dsn) {
		return RefPlaceholder, dsn
	}
	return RefPresent, dsn
}

// ExampleSecretsDocument 是示例密钥段（rooms / codes / credentials / databases 四表；值都是尖括号占位，不含真值形制）。
func ExampleSecretsDocument() *Object {
	return ObjectOf(
		"rooms", ObjectOf("primary", "<你的房间号>"),
		"codes", ObjectOf("host", "<主播身份码>"),
		"credentials", ObjectOf("default", ObjectOf(
			"accessKey", "<开放平台 access_key>",
			"accessSecret", "<开放平台 access_secret>",
		)),
		"databases", ObjectOf("events", ObjectOf("dsn", "<postgres DSN>")),
	)
}
