// Package openlive 是官方直播开放平台通道（M3 / T-3.2～T-3.6 / REQ-26 / REQ-21）。
//
// 本包只做官方那一套：`/v2/app/start` 换长连地址、`/v2/app/heartbeat` 续场次、
// `/v2/app/end` 收尾，以及长连上的报文归一化。密钥只在网关进程内使用，
// 绝不进浏览器产物（REQ-26 / AC 的产物扫描面）。
//
// 与非官方通道 `internal/enhancer` 刻意无依赖关系：后者可被 `lh_no_enhancer`
// 整体摘除，官方通道是 v1 的合规主路，不能挂在一块可摘除的面板上。
package openlive

import (
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strconv"
	"time"
)

// 签名常量：取值见本文件头「协议事实」段（对齐上游可运行实现 blivedm open_live.py）。
const (
	// SignatureMethod 是 x-bili-signature-method 的唯一取值。
	SignatureMethod = "HMAC-SHA256"
	// SignatureVersion 是 x-bili-signature-version 的取值。
	//
	// 「1.0」= 应用级签名，不需要 OAuth access-token；「2.0」那一档要求用户授权令牌
	// （哔哩哔哩开放平台文档中心的接口族走 2.0），本通道不走那一档。
	// 这条取值属未做真机联调前的读码结论，联调首轮须实测复核（T-3.2 验收方法）。
	SignatureVersion = "1.0"

	headerAccessKeyID     = "x-bili-accesskeyid"
	headerContentMD5      = "x-bili-content-md5"
	headerSignatureMethod = "x-bili-signature-method"
	headerSignatureNonce  = "x-bili-signature-nonce"
	headerSignatureVer    = "x-bili-signature-version"
	headerTimestamp       = "x-bili-timestamp"
)

// Signer 给请求体产出全套签名头。
//
// 两个注入位是为机检服务的：`Now` 让签名串可复算，`Nonce` 让 Authorization 稳定可比。
// 留 nil 时走真实时钟与 crypto/rand。
type Signer struct {
	AccessKeyID     string
	AccessKeySecret string
	Now             func() time.Time
	Nonce           func() string
}

// Headers 返回该请求要发的头（含 `Authorization` 与 `Content-Type` / `Accept`）。
// body 必须是**实际发出的那批字节**：`x-bili-content-md5` 按它算，差一个字节即 4008。
func (s *Signer) Headers(body []byte) map[string]string {
	now := time.Now()
	if s.Now != nil {
		now = s.Now()
	}
	nonce := randomNonce()
	if s.Nonce != nil {
		nonce = s.Nonce()
	}
	sum := md5.Sum(body)
	signed := map[string]string{
		headerAccessKeyID:     s.AccessKeyID,
		headerContentMD5:      hex.EncodeToString(sum[:]),
		headerSignatureMethod: SignatureMethod,
		headerSignatureNonce:  nonce,
		headerSignatureVer:    SignatureVersion,
		headerTimestamp:       strconv.FormatInt(now.Unix(), 10),
	}
	headers := make(map[string]string, len(signed)+2)
	for k, v := range signed {
		headers[k] = v
	}
	headers["Authorization"] = sign(SignString(signed), s.AccessKeySecret)
	headers["Content-Type"] = "application/json"
	headers["Accept"] = "application/json"
	return headers
}

// SignString 把参与签名的头按字典序拼成 `k:v` 以换行连接的待签串。
//
// 换行只作分隔符，末尾不追加（多一个换行就是 4002 签名异常）。
func SignString(headers map[string]string) string {
	keys := make([]string, 0, len(headers))
	for k := range headers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := ""
	for i, k := range keys {
		if i > 0 {
			out += "\n"
		}
		out += k + ":" + headers[k]
	}
	return out
}

// sign 是 HMAC-SHA256 小写十六进制。
func sign(payload, key string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

// randomNonce 是防重放的每次请求唯一串（长度对齐上游的 uuid hex 形制：32 位小写十六进制）。
func randomNonce() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	return hex.EncodeToString(b[:])
}
