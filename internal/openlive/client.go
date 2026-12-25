// 官方通道的 HTTP 面（T-3.2 收尾 / REQ-21 / REQ-26）。
//
// 三个端点：`/v2/app/start` 换场次与长连参数、`/v2/app/heartbeat` 续场次、
// `/v2/app/end` 收尾。请求体、出网主机、信封解码都在这里收口，长连循环
// （T-3.3～T-3.5）只消费本文件的返回值。
//
// 字段路径与错误码语义对齐上游可运行实现 blivedm `clients/open_live.py`
// （push 2026-08-19 那条线，取用于 2026-12-25），不是社区文档转述。
package openlive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

const (
	// DefaultBase 是本通道唯一允许的生产基点。**只允许 https**：签名头带
	// access_key_id，明文链路上等于把开发者身份连同一张有效签名一起送出去。
	DefaultBase = "https://live-open.biliapi.com"

	officialHost = "live-open.biliapi.com"

	pathStart     = "/v2/app/start"
	pathHeartbeat = "/v2/app/heartbeat"
	pathEnd       = "/v2/app/end"

	defaultTimeout = 10 * time.Second

	// maxRespBytes 是响应体上限。官方信封远小于它，超了就是上游行为变了，
	// 继续读只会被远端拿来撑本机内存。
	maxRespBytes = 1 << 20

	// maxMsgRunes 是错误文案里 message 的截断长度（REQ-34：日志面不放大远端文本）。
	maxMsgRunes = 120
)

// 错误码分类（只列现网/上游已知的形制，其余不猜）。
var (
	// signatureLayerCodes 出现即说明请求**没走到业务校验**，签名形制不对。
	// 取值来自 2026-12-25 的现网双臂读数（见 live_probe_test.go 文件头）。
	// 六位数写成下划线分隔形制（同 internal/contract/jsonv.go:220 那条先例）：
	// `lint:repo` 的 room-id-literal 只认「6~10 位裸数字」，错误码写得规整反而会被判成房间号。
	signatureLayerCodes = map[int]bool{4002: true, 4003: true, 4005: true, 4006: true, 127_002: true}

	// sessionGoneCodes 表示场次早已关闭。`end` 收到它算成功（对齐上游 _end_game 的
	// `(7000, 7003)` 分支）；`heartbeat` 收到它含义相反——项目异常关闭（多为心跳超时），
	// 循环层要据此重开项目而不是当成收尾完成，所以这里只作分类不作处置。
	sessionGoneCodes = map[int]bool{7000: true, 7003: true}
)

// ErrEgressDenied 是出网白名单兜底拒绝（同 internal/enhancer 的 `enhancer-egress-denied` 形制）。
// 请求根本没发出，因此不会带上任何签名头。
var ErrEgressDenied = errors.New("openlive: 目标主机不在出网白名单内")

// APIError 是官方信封（code / message / request_id）落进 Go 的形制。
type APIError struct {
	Op        string
	HTTP      int
	Code      int
	Message   string
	RequestID string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("openlive: %s 失败（http=%d code=%d request_id=%s）：%s",
		e.Op, e.HTTP, e.Code, e.RequestID, clip(e.Message, maxMsgRunes))
}

// IsSignatureLayer 报告错误是否落在签名层（形制问题，不是业务入参问题）。
func IsSignatureLayer(err error) bool {
	var api *APIError
	return errors.As(err, &api) && signatureLayerCodes[api.Code]
}

// IsSessionGone 报告错误是否表示场次已关闭（`end` 当成功、循环层当需要重开）。
func IsSessionGone(err error) bool {
	var api *APIError
	return errors.As(err, &api) && sessionGoneCodes[api.Code]
}

// Client 是带签名的官方端点客户端。零值不可用：至少要给 Signer。
type Client struct {
	// Base 留空走 DefaultBase；测试注入假服务时改这一枚。
	Base string
	// Signer 产出签名头，nil 时任何请求都在发出前失败（不给「忘配 key 就打线上」留路）。
	Signer *Signer
	// HTTP 为 nil 时用带 defaultTimeout 的客户端。注入时只取它的 Transport 与 TLS 配置，
	// 重定向策略由本文件固定为「不跟随」。
	HTTP *http.Client
	// EgressHosts 为 nil 时只认 officialHost。测试用环回假服务时显式列入那台主机。
	EgressHosts []string
}

// StartInfo 是 `/v2/app/start` 成功回执里循环层要用的字段。
type StartInfo struct {
	// GameID 是场次号，心跳与收尾都靠它。
	GameID string
	// AuthBody 是服务端给的认证包体，**原样**塞进长连 AUTH 帧，不解析也不改写。
	AuthBody string
	// WSSLinks 只含 `wss://` 的地址；其余进 InsecureLinks。
	WSSLinks []string
	// InsecureLinks 是被本文件挡下的非 wss 地址条数（明文链路上发 auth_body 等于送 token）。
	InsecureLinks int
	// RoomID / UID / OpenID 取自 anchor_info；这三枚缺失不影响连接，留空串。
	RoomID string
	UID    string
	OpenID string
}

// Start 用主播身份码换一次场次。authCode 与 appID 任一为空/非正在本地就拒，
// 省掉一次注定失败且带签名的外呼。
func (c *Client) Start(ctx context.Context, authCode string, appID int64) (*StartInfo, error) {
	if strings.TrimSpace(authCode) == "" {
		return nil, errors.New("openlive: 主播身份码为空，未发起 start")
	}
	if appID <= 0 {
		return nil, errors.New("openlive: app_id 未配置（后台「我的项目」里的项目 ID），未发起 start")
	}
	data, err := c.post(ctx, "start", pathStart, contract.ObjectOf("code", authCode, "app_id", appID))
	if err != nil {
		return nil, err
	}
	out := &StartInfo{}
	// game_id / auth_body / wss_link 少一枚就连不上长连，按硬要求处理（上游同样是直接下标取）。
	gameID, ok := data.Get("game_info").Get("game_id").Text()
	if !ok || gameID == "" {
		return nil, fmt.Errorf("openlive: start 回执缺 game_info.game_id")
	}
	out.GameID = gameID
	ws := data.Get("websocket_info")
	authBody, ok := ws.Get("auth_body").Text()
	if !ok || authBody == "" {
		return nil, fmt.Errorf("openlive: start 回执缺 websocket_info.auth_body")
	}
	out.AuthBody = authBody
	if links := ws.Get("wss_link"); links.IsArray() {
		for _, item := range links.Arr {
			link, _ := item.Text()
			// 按前缀判定而不是 url.Parse 的 scheme：`wss://` 之外一律不当可拨地址，
			// 包括解析不了的空串与相对形制。
			if strings.HasPrefix(link, "wss://") {
				out.WSSLinks = append(out.WSSLinks, link)
			} else {
				out.InsecureLinks++
			}
		}
	}
	if len(out.WSSLinks) == 0 {
		return nil, fmt.Errorf("openlive: start 回执里没有 wss:// 长连地址（%d 枚被挡下）", out.InsecureLinks)
	}
	anchor := data.Get("anchor_info")
	out.RoomID = numberText(anchor.Get("room_id"))
	out.UID = numberText(anchor.Get("uid"))
	out.OpenID, _ = anchor.Get("open_id").Text()
	return out, nil
}

// Heartbeat 是项目心跳（上游默认 20s 一次）。body 只有 game_id 这一枚字段。
func (c *Client) Heartbeat(ctx context.Context, gameID string) error {
	if gameID == "" {
		return errors.New("openlive: game_id 为空，未发起 heartbeat")
	}
	_, err := c.post(ctx, "heartbeat", pathHeartbeat, contract.ObjectOf("game_id", gameID))
	return err
}

// End 收尾场次；场次已关闭（7000 / 7003）按成功返回，因为它要达到的状态已经成立。
func (c *Client) End(ctx context.Context, appID int64, gameID string) error {
	if gameID == "" {
		return errors.New("openlive: game_id 为空，未发起 end")
	}
	_, err := c.post(ctx, "end", pathEnd, contract.ObjectOf("app_id", appID, "game_id", gameID))
	if IsSessionGone(err) {
		return nil
	}
	return err
}

// post 发一次带签名的 POST，返回信封里的 data。body 与签名共用同一批字节：
// `x-bili-content-md5` 算的就是它，中途重新序列化（键序 / 空格一变）即撞 4008。
func (c *Client) post(ctx context.Context, op, path string, payload *contract.Object) (*contract.Value, error) {
	if c.Signer == nil {
		return nil, errors.New("openlive: 未配置签名器（缺凭据），未发起 " + op)
	}
	base := c.Base
	if base == "" {
		base = DefaultBase
	}
	endpoint, err := url.Parse(base + path)
	if err != nil {
		return nil, fmt.Errorf("openlive: 端点地址不可解析：%w", err)
	}
	if endpoint.Scheme != "https" {
		return nil, fmt.Errorf("openlive: 拒绝在非 https 的基点上签名（%s）", endpoint.Scheme)
	}
	hosts := c.EgressHosts
	if hosts == nil {
		hosts = []string{officialHost}
	}
	if !contract.ContainsAny(hosts, endpoint.Hostname()) {
		return nil, fmt.Errorf("%w：%s", ErrEgressDenied, endpoint.Hostname())
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	for k, v := range c.Signer.Headers(body) {
		req.Header.Set(k, v)
	}
	res, err := c.httpClient().Do(req)
	if err != nil {
		return nil, fmt.Errorf("openlive: %s 请求未抵达服务端：%w", op, err)
	}
	defer res.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(res.Body, maxRespBytes+1))
	if err != nil {
		return nil, fmt.Errorf("openlive: %s 响应读取中断：%w", op, err)
	}
	if len(raw) > maxRespBytes {
		return nil, fmt.Errorf("openlive: %s 响应超过 %d 字节上限", op, maxRespBytes)
	}
	if res.StatusCode != http.StatusOK {
		// 3xx 也会走到这里：重定向策略是「不跟随」，见 httpClient()。
		return nil, &APIError{Op: op, HTTP: res.StatusCode, Message: http.StatusText(res.StatusCode)}
	}
	v, err := contract.ParseBytes(raw)
	if err != nil || !v.IsObjectLike() || v.IsArray() {
		return nil, fmt.Errorf("openlive: %s 响应不是约定信封（%d 字节）", op, len(raw))
	}
	// code 缺失或非数字都算信封不合：放行下去会变成「成功但 data 为空」，
	// 那是最难查的一种假绿（场次没建成，心跳还在按空 game_id 发）。
	codeVal, codeOK := v.Get("code").Number()
	if !codeOK {
		return nil, fmt.Errorf("openlive: %s 的信封里没有数字 code（%d 字节）", op, len(raw))
	}
	code := int(codeVal)
	msg, _ := v.Get("message").Text()
	reqID, _ := v.Get("request_id").Text()
	if code != 0 {
		return nil, &APIError{Op: op, HTTP: res.StatusCode, Code: code, Message: msg, RequestID: reqID}
	}
	return v.Get("data"), nil
}

// httpClient 固定「不跟随重定向」：一次跳转就能把带 Authorization 的请求转到任意主机，
// 而本通道的响应从来不需要跳转。克隆调用方给的客户端以保住它的 Transport / TLS 配置。
func (c *Client) httpClient() *http.Client {
	cl := c.HTTP
	if cl == nil {
		cl = &http.Client{Timeout: defaultTimeout}
	} else {
		cp := *cl
		cl = &cp
	}
	cl.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return cl
}

// numberText 把 anchor_info 里的数字换成十进制串（不用 %v，浮点会打成 1e+09）。
func numberText(v *contract.Value) string {
	f, ok := v.Number()
	if !ok {
		return ""
	}
	return contract.FormatNumber(f)
}

// SignerFromCredential 把契约侧的凭据条目换成签名器（`contract.ResolveCredential` 的
// RefPresent 那一支的输出）。占位与缺键都回 false：调用方据此走 T-3.6 的「未配置凭据」
// 降级，而不是拿模板里的占位串去打线上。
func SignerFromCredential(entry *contract.Object) (*Signer, bool) {
	if entry == nil {
		return nil, false
	}
	id, secret := entry.Get("accessKey"), entry.Get("accessSecret")
	if contract.IsPlaceholderValue(id) || contract.IsPlaceholderValue(secret) {
		return nil, false
	}
	return SignerFromValues(id.StringOr(""), secret.StringOr(""))
}

// SignerFromValues 是明文两值形态的入口（配置侧已判过占位时用这一枚）。
func SignerFromValues(accessKeyID, accessKeySecret string) (*Signer, bool) {
	if accessKeyID == "" || accessKeySecret == "" {
		return nil, false
	}
	return &Signer{AccessKeyID: accessKeyID, AccessKeySecret: accessKeySecret}, true
}

func clip(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}
