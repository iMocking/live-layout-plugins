// 密钥引用与脱敏表述（对应 packages/shared/src/secrets.ts，docs/02 §6 / REQ-1 / REQ-27 / DEC-1 / DEC-22）
//
// 归属：两端各有一份需同源（规格 §2.1）。纯函数：不碰文件系统（读文件在 paths / persist），
// 也不把原文写进任何日志或产物（REQ-34 / REQ-21）。
package contract

import "strings"

// SecretsFileName 是密钥文档的文件名（TS 侧同名导出 SECRETS_FILE_NAME）。
const SecretsFileName = "secrets.local.json"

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

// ResolveRoomRefs 解析房间引用：缺文件、缺键、值是占位形态都是「未配置」，不抛异常。
func ResolveRoomRefs(config *Object, secrets *Object) RoomResolution {
	idRef := ""
	codeRef := ""
	if config != nil {
		idRef = config.Get("room").ObjOrEmpty().Get("idRef").StringOr("")
		codeRef = config.Get("room").ObjOrEmpty().Get("codeRef").StringOr("")
	}
	missing := []string{}
	if config == nil {
		missing = append(missing, "config（未找到运行配置文件）")
	}
	if secrets == nil {
		missing = append(missing, "secrets（未找到 config/"+SecretsFileName+"）")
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
	if secrets != nil && idState != RefPresent {
		if idState == RefMissing {
			missing = append(missing, "rooms."+orEmptyRef(idRef))
		} else {
			missing = append(missing, "rooms."+idRef+"（占位值）")
		}
	}
	if secrets != nil && codeState != RefPresent {
		if codeState == RefMissing {
			missing = append(missing, "codes."+orEmptyRef(codeRef))
		} else {
			missing = append(missing, "codes."+codeRef+"（占位值）")
		}
	}

	out := RoomResolution{
		State:   "unconfigured",
		IDRef:   idRef,
		CodeRef: codeRef,
		Missing: missing,
	}
	if len(missing) == 0 {
		out.State = "configured"
		out.Summary = "房间引用已解析（idRef=" + idRef + ", code=" +
			MaskSecret(codes.Get(codeRef)) + "）"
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

// ExampleSecretsDocument 是示例密钥文档（逐字；值都是尖括号占位，不含真值形制）。
func ExampleSecretsDocument() *Object {
	return ObjectOf(
		"_readme",
		"复制为 config/secrets.local.json 后填入真值。本文件与 secrets.local.json 之外，"+
			"任何位置都不允许出现房间号、身份码或 access_secret（REQ-1 / REQ-21）。",
		"rooms", ObjectOf("primary", "<你的房间号>"),
		"codes", ObjectOf("host", "<主播身份码>"),
		"credentials", ObjectOf("default", ObjectOf(
			"accessKey", "<开放平台 access_key>",
			"accessSecret", "<开放平台 access_secret>",
		)),
	)
}
