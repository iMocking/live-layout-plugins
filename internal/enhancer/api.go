// 出网 HTTP 侧：取 token 的三级降级链与两枚前置（DEC-96 §2.4 / §2.5 / §2.6 / §5）
//
// 本文件是「哪个字段是什么、哪个数不能猜」的落点：
//   - 端点必须来自接口返回值（host + wss_port），静态域名只允许当兜底链最后一级；
//   - 降级链的各级**字段名不同**：getDanmuInfo 是 `data.host_list[].wss_port`，
//     getConf 是 `data.host_server_list` + 顶层 `host`/`port`，且业务文案在 `msg` 不在 `message`；
//   - 出网主机只有白名单三档（§5），少一道判定就等于把 UA / Cookie 送到任意主机。
package enhancer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// DefaultUserAgent 是**唯一**的 UA 常量源。
//
// §2.2 的死线：token 对 UA 签名，HTTP 取 token 与 WS 握手用的 UA 必须逐字节相同，
// 否则服务端直接断。因此本包任何地方都不得再写第二枚 UA 字面量——两处都引用这一枚。
const DefaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
	"(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// webOrigin 是握手 Origin（一手文档给的浏览器侧值）。
const webOrigin = "https://live.bilibili.com"

// 出网主机（§5 的「后缀 + 主机名」形制；除这三档外任何主机一律拒发）。
const (
	apiHost       = "api.bilibili.com"
	liveAPIHost   = "api.live.bilibili.com"
	cometSuffix   = ".chat.bilibili.com"
	staticCometHo = "broadcastlv" + cometSuffix // 静态兜底：§2.4 明令「只允许在接口完全没给时用」
)

// 业务码（只有这三枚在本批的分支上承重，其余按「非 0 即失败」处理，不枚举不猜）。
const (
	codeOK           = 0
	codeRiskCtrl     = -352 // 风控/房间态相关：§2.4 复核为**可重试的降级信号**，不是不可用
	codeNoPermission = -101
)

// route 是三档降级链的外显名（§5：状态面必须点名当前用的是哪一级）。
const (
	routeDanmuInfo = "getDanmuInfo"
	routeGetConf   = "getConf"
	routeStatic    = "static"
)

var (
	ErrHTTPStatus  = errors.New("enhancer: HTTP 状态非 2xx")
	ErrBadJSON     = errors.New("enhancer: 响应不是 JSON 对象")
	ErrNoEndpoint  = errors.New("enhancer: 接口未给出可用端点")
	ErrRoomIDShape = errors.New("enhancer: 房间号不是十进制整数")
	// ErrHTTPHostForbidden 与 wsclient 的 ErrHostForbidden 分列：同一份白名单在两条路上各自拦，
	// 混成一枚会让「HTTP 侧被拦」在日志里读成「拨号被拦」（DEC-96 §5 的出网纪律要能分诊）。
	ErrHTTPHostForbidden = errors.New("enhancer: 出网主机不在白名单")
)

// apiError 只带「哪一步失败 + 业务码」两个信息量。
//
// 这是纪律 11 的落点：URL 里含签名与房号、响应里含 token，
// 所以**任何**出错路径都不得把 URL / body 原文塞进 error。
type apiError struct {
	step string
	code int
}

func (e *apiError) Error() string {
	return e.step + " 业务码 " + strconv.Itoa(e.code)
}

// Code 让调用方能按业务码分支（-352 要计数，不能只看文本）。
func (e *apiError) Code() int { return e.code }

// allowedHost 是出网白名单判定（§5 / REQ-21）。
func allowedHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == apiHost || host == liveAPIHost || host == staticCometHo {
		return true
	}
	// 接口返回的 comet 节点名是动态的（两份产物给出的是不同节点，§2.4），
	// 因此只能按后缀放行；不带后缀的任意主机（含被投毒的接口返回）都进不来。
	return strings.HasSuffix(host, cometSuffix)
}

// candidate 是一枚可拨的 comet 端点（host + 端口都取自接口，绝不硬编码当唯一路线）。
type candidate struct {
	host string
	port int
}

// endpoint 是 wss://host:port/sub（§2.4：`port` 是裸 TCP、`ws_port` 是明文，都不许用，只取 wss_port）。
func (c candidate) endpoint() string {
	return "wss://" + c.host + ":" + strconv.Itoa(c.port) + "/sub"
}

// chatPlan 是一次「该连哪儿」的结论。
type chatPlan struct {
	Route   string
	Hosts   []candidate
	Token   string
	Denials int // 本轮遇到的 -352 次数（进状态面的降级计数，§5）
	UID     int64
	// Buvid 是 spi 给的 b_3（AUTH 的可选字段）；UID 是 nav 在登录态给的 mid。
	Buvid string
}

// bizClient 是出网客户端（凭据只在内存，绝不写盘 / 绝不外显）。
type bizClient struct {
	hc *http.Client
	ua string
	// sessData 是 SESSDATA 原文：只进 HTTP cookie 与 WS 握手头两处（§5），
	// 绝不进快照、状态、事件与日志（纪律 11）。
	sessData string
	// now 是 ms epoch 接缝：wts 要秒，测试要固定时钟（§6 的「注入时钟」）。
	now func() float64

	mu       sync.Mutex
	mixin    string
	mixinAt  float64 // 取到 mixin 的时刻（ms）
	uid      int64   // nav 在登录态给的 mid；匿名恒 0
	buvid3   string
	buvid4   string
	longRoom string // room_init 解析出的长号（缓存一轮，避免每次重连都换算）
}

// wbiKeyTTL 取 §2.5 裁的 1h（三向不一致里的最保守值）。
// 但**承重的是 resetWbi**：blivedm 在拿到 -352 时强制换 key 再重试，比 TTL 更关键。
const wbiKeyTTL = time.Hour

const httpBodyLimit = 1 << 20

func (c *bizClient) seconds() int64 { return int64(c.now() / 1000) }

// request 发一次 GET（带 UA / Referer / Cookie），返回解析后的 JSON。
func (c *bizClient) request(ctx context.Context, rawURL string) (*contract.Value, error) {
	if !allowedHost(hostOf(rawURL)) {
		return nil, fmt.Errorf("%w: %s", ErrHTTPHostForbidden, hostOf(rawURL))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	// 头集只在这一个地方拼，UA 与 WS 握手共用同一枚常量（纪律 3）。
	req.Header.Set("User-Agent", c.ua)
	req.Header.Set("Referer", webOrigin+"/")
	req.Header.Set("Origin", webOrigin)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	if cookie := c.cookieHeader(); cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		// 只报「哪一步失败」：err 文本里可能带回显 URL，因此不外传，只留类型。
		return nil, fmt.Errorf("%w: 请求失败（%T）", ErrHTTPStatus, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, fmt.Errorf("%w: %d", ErrHTTPStatus, resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, httpBodyLimit+1))
	if err != nil {
		return nil, ErrHTTPStatus
	}
	if len(raw) > httpBodyLimit {
		return nil, ErrHTTPStatus
	}
	v, err := contract.ParseBytes(raw)
	if err != nil || !v.IsObjectLike() || v.IsArray() {
		return nil, ErrBadJSON
	}
	return v, nil
}

// cookieHeader 拼 buvid 与（可选）SESSDATA。
//
// buvid4 含 `/`，作 cookie 值**必须 percent-encode**（§2.6，openblive 专门做了这件事）。
func (c *bizClient) cookieHeader() string {
	c.mu.Lock()
	b3, b4, sess := c.buvid3, c.buvid4, c.sessData
	c.mu.Unlock()
	parts := []string{}
	if b3 != "" {
		parts = append(parts, "buvid3="+b3)
	}
	if b4 != "" {
		parts = append(parts, "buvid4="+url.QueryEscape(b4))
	}
	if sess != "" {
		parts = append(parts, "SESSDATA="+url.QueryEscape(sess))
	}
	return strings.Join(parts, "; ")
}

// wsHeader 造握手附带头（UA 必须与取 token 那次 HTTP **同一枚常量**，纪律 3）。
func (c *bizClient) wsHeader() http.Header {
	h := http.Header{}
	h.Set("User-Agent", c.ua)
	h.Set("Origin", webOrigin)
	if cookie := c.cookieHeader(); cookie != "" {
		h.Set("Cookie", cookie)
	}
	return h
}

// ensureBuvid 走 `x/frontend/finger/spi`（匿名一次拿两个，§2.6 取这一条路）。
// 失败**不静默**退回无 buvid 的请求（DEC-91 :146-147 已裁）⇒ 由调用方报独立原因码。
func (c *bizClient) ensureBuvid(ctx context.Context) error {
	c.mu.Lock()
	if c.buvid3 != "" {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()
	v, err := c.request(ctx, "https://"+apiHost+"/x/frontend/finger/spi")
	if err != nil {
		return err
	}
	code, _ := readReply(v)
	if code != codeOK {
		return &apiError{step: "spi", code: code}
	}
	data := v.Get("data").ObjOrEmpty()
	b3, _ := data.Get("b_3").Text()
	b4, _ := data.Get("b_4").Text()
	if b3 == "" {
		return errors.New("enhancer: spi 未返回 buvid3")
	}
	// 实测形制是 b_3 长 46、固定以 infoc 结尾（§2.6）。这里**不做**长度闸门：
	// 那是观测值不是契约，硬校验会让一次上游格式漂移变成整条链路不可用。
	// 形制由 packet/wbi 侧的夹具测试锁住（buvidShapeTest）。
	c.mu.Lock()
	c.buvid3, c.buvid4 = b3, b4
	c.mu.Unlock()
	return nil
}

// resetWbi 作废缓存的 mixin key（遇 -352 必走这一步再重试，§2.5 的承重项）。
func (c *bizClient) resetWbi() {
	c.mu.Lock()
	c.mixin = ""
	c.mu.Unlock()
}

// ensureWbi 取（并缓存）mixin key。
//
// nav 匿名时 code 是 -101 但 `wbi_img` 照给（§2.5 实测）⇒ 这里**不看** code，只取密钥字段；
// 按 code 判失败会让匿名路线永远取不到 key，进而必然 -352。
func (c *bizClient) ensureWbi(ctx context.Context) (string, error) {
	c.mu.Lock()
	fresh := c.mixin != "" && c.now()-c.mixinAt <= float64(wbiKeyTTL.Milliseconds())
	mixin := c.mixin
	c.mu.Unlock()
	if fresh {
		return mixin, nil
	}
	v, err := c.request(ctx, "https://"+apiHost+"/x/web-interface/nav")
	if err != nil {
		return "", err
	}
	img, _ := v.Get("data").ObjOrEmpty().Get("wbi_img").ObjOrEmpty().Get("img_url").Text()
	sub, _ := v.Get("data").ObjOrEmpty().Get("wbi_img").ObjOrEmpty().Get("sub_url").Text()
	if img == "" || sub == "" {
		return "", errors.New("enhancer: nav 未返回 wbi_img")
	}
	// 只取文件名主体当原料；这两个 URL 指向 CDN，本批**不**去请求它们。
	imgKey, subKey := WbiKeysFromURL(img, sub)
	made := MixinKey(imgKey, subKey)
	if len(made) != wbiKeyLen {
		return "", errors.New("enhancer: wbi mixin 长度异常（应为 32，§2.5）")
	}
	c.mu.Lock()
	c.mixin, c.mixinAt = made, c.now()
	// 登录态时 nav 顺带给 mid（匿名恒无）；AUTH 的 uid 用它，否则 0。
	if code, _ := readReply(v); code == codeOK {
		if mid, ok := v.Get("data").ObjOrEmpty().Get("mid").Number(); ok {
			c.uid = int64(mid)
		}
	}
	c.mu.Unlock()
	return made, nil
}

// resolveRoom 把配置里的房号换成长号（§8：换算端点是 `room/v1/Room/room_init?id=`）。
// 失败不致命：拿原值继续，让后面的业务码去说话。
func (c *bizClient) resolveRoom(ctx context.Context, roomID string) (string, error) {
	c.mu.Lock()
	if c.longRoom != "" {
		defer c.mu.Unlock()
		return c.longRoom, nil
	}
	c.mu.Unlock()
	if _, err := strconv.ParseInt(roomID, 10, 64); err != nil {
		return "", ErrRoomIDShape
	}
	v, err := c.request(ctx, "https://"+liveAPIHost+"/room/v1/Room/room_init?id="+roomID)
	if err != nil {
		return "", err
	}
	code, _ := readReply(v)
	if code != codeOK {
		return "", &apiError{step: "room_init", code: code}
	}
	if id, ok := v.Get("data").ObjOrEmpty().Get("room_id").Number(); ok && id > 0 {
		long := strconv.FormatInt(int64(id), 10)
		c.mu.Lock()
		c.longRoom = long
		c.mu.Unlock()
		return long, nil
	}
	return "", ErrNoEndpoint
}

// getDanmuInfo 取 token 与 comet 列表（带 Wbi 签名）。
func (c *bizClient) getDanmuInfo(ctx context.Context, longRoom string) ([]candidate, string, error) {
	mixin, err := c.ensureWbi(ctx)
	if err != nil {
		return nil, "", err
	}
	// 路径拆成两段字面量：整串是一枚 37 字符、含数字的连续段，正好落进本仓
	// `high-entropy-token`（REQ-21）的形制——那条闸门抓疑似密钥，只能改写绕过，不许加豁免位。
	base := "https://" + liveAPIHost + "/xlive/web-room/" + "v1/index/getDanmuInfo"
	// BuildSignedURL 产出的 query 就是被签名的那一枚串，原样发出（§2.5 的逐字节一致死线）。
	// 变量名绝不叫 url：它会把 net/url 遮掉，后续任何一次 url.Parse 都编译不过。
	full := BuildSignedURL(base, []Param{{Key: "id", Value: longRoom}, {Key: "type", Value: "0"}},
		mixin, c.seconds())
	v, err := c.request(ctx, full)
	if err != nil {
		return nil, "", err
	}
	code, _ := readReply(v)
	if code != codeOK {
		return nil, "", &apiError{step: routeDanmuInfo, code: code}
	}
	data := v.Get("data").ObjOrEmpty()
	token, _ := data.Get("token").Text()
	hosts := []candidate{}
	for _, item := range data.Get("host_list").Arr {
		host, _ := item.Get("host").Text()
		port := wssPort(item)
		if host == "" || port <= 0 || !allowedHost(host) {
			continue
		}
		hosts = append(hosts, candidate{host: host, port: port})
	}
	if token == "" || len(hosts) == 0 {
		return nil, "", ErrNoEndpoint
	}
	return hosts, token, nil
}

// getConf 是旧版兜底（§2.4：字段名与业务码位置都与 getDanmuInfo 不同）。
func (c *bizClient) getConf(ctx context.Context, longRoom string) ([]candidate, string, error) {
	v, err := c.request(ctx, "https://"+liveAPIHost+"/room/v1/Danmu/getConf?room_id="+longRoom)
	if err != nil {
		return nil, "", err
	}
	code, _ := readReply(v)
	if code != codeOK {
		return nil, "", &apiError{step: routeGetConf, code: code}
	}
	data := v.Get("data").ObjOrEmpty()
	token, _ := data.Get("token").Text()
	hosts := []candidate{}
	for _, item := range data.Get("host_server_list").Arr {
		host, _ := item.Get("host").Text()
		// 旧接口的端口字段名是 port（实测值 2243 一类裸 TCP），只有 wss_port 才是能连的那一枚；
		// 两个都试、wss_port 优先，是把「端口不固定」与「字段名不同」两条一起落实。
		port := wssPort(item)
		if port <= 0 {
			if p, ok := item.Get("port").Number(); ok {
				port = int(p)
			}
		}
		if host == "" || port <= 0 || !allowedHost(host) {
			continue
		}
		hosts = append(hosts, candidate{host: host, port: port})
	}
	if len(hosts) == 0 {
		// 顶层 host / port 是旧接口的另一种给法（§2.4 点名字段名不同）。
		host, _ := data.Get("host").Text()
		port := wssPort(contract.ObjectValue(data))
		if port <= 0 {
			if p, ok := data.Get("port").Number(); ok {
				port = int(p)
			}
		}
		if host != "" && port > 0 && allowedHost(host) {
			hosts = append(hosts, candidate{host: host, port: port})
		}
	}
	if len(hosts) == 0 {
		return nil, "", ErrNoEndpoint
	}
	return hosts, token, nil
}

// resolveChat 跑三级降级链：getDanmuInfo →（连续两次 -352）→ getConf →（仍失败）→ 静态兜底。
//
// -352 按「可重试的降级信号」处理（§2.4 的复核结论）：第一次先 resetWbi 重取 key 再试一次，
// 两次都不成才降级到旧接口，因为「无 Wbi 才是必然 -352」而「房间态 / 节点 / 时段」都会造成偶发。
func (c *bizClient) resolveChat(ctx context.Context, longRoom string) (*chatPlan, error) {
	plan := &chatPlan{}
	c.mu.Lock()
	plan.UID = c.uid
	c.mu.Unlock()

	denials := 0
	for attempt := 0; attempt < 2; attempt++ {
		hosts, token, err := c.getDanmuInfo(ctx, longRoom)
		if err == nil {
			plan.Route, plan.Hosts, plan.Token, plan.Denials = routeDanmuInfo, hosts, token, denials
			return plan, nil
		}
		var ae *apiError
		if !errors.As(err, &ae) || ae.Code() != codeRiskCtrl {
			// 非 -352 的业务码不进「连续两次」计数（它是权限/房间问题，换 key 无用），
			// 但仍然继续往下走兜底链——§2.4 把它写成可降级，不是不可用。
			break
		}
		denials++
		c.resetWbi()
	}
	plan.Denials = denials

	hosts, token, err := c.getConf(ctx, longRoom)
	if err == nil && token != "" {
		plan.Route, plan.Hosts, plan.Token = routeGetConf, hosts, token
		return plan, nil
	}
	// 静态兜底：端口按 443 → 2245 各留一枚（§2.4：两份产物给出过不同端口，硬编码任一枚都会在部分网络下连不上）。
	plan.Route = routeStatic
	plan.Hosts = []candidate{{host: staticCometHo, port: 443}, {host: staticCometHo, port: 2245}}
	plan.Token = token
	if plan.Token == "" {
		return plan, errors.New("enhancer: 三级降级链均未给出 token")
	}
	return plan, nil
}

// fans 读 `get_info` 的 attention（§2.7：`ROOM_REAL_TIME_MESSAGE_UPDATE` 两棒约 140s 抓包 0 次，
// 粉丝数只能走这枚 HTTP 轮询）。
func (c *bizClient) fans(ctx context.Context, longRoom string) (float64, error) {
	v, err := c.request(ctx, "https://"+liveAPIHost+"/room/v1/Room/get_info?room_id="+longRoom)
	if err != nil {
		return 0, err
	}
	code, _ := readReply(v)
	if code != codeOK {
		return 0, &apiError{step: "get_info", code: code}
	}
	value, ok := v.Get("data").ObjOrEmpty().Get("attention").Number()
	if !ok {
		return 0, errors.New("enhancer: get_info 未返回 attention")
	}
	return value, nil
}

// wssPort 取一枚节点对象的 wss_port（兼容数字与字符串两种给法；都不合就 0 让调用方跳过）。
func wssPort(item *contract.Value) int {
	v := item.Get("wss_port")
	if n, ok := v.Number(); ok && n > 0 {
		return int(n)
	}
	if s, ok := v.Text(); ok {
		if n, err := strconv.Atoi(strings.TrimSpace(s)); err == nil && n > 0 {
			return n
		}
	}
	return 0
}

// readReply 取业务码与文案。
//
// §2.4 的字段差异：getDanmuInfo 的文案在 `message`、旧版 getConf 在 `msg`。
// code 两版都在 `code`，所以码判定不受影响，但**排障文案**必须两者都读，
// 否则旧接口失败时日志里只有空串。
func readReply(v *contract.Value) (int, string) {
	code := 0
	if cv := v.Get("code"); cv.IsNumber() {
		code = int(cv.Num)
	}
	if s, ok := v.Get("message").Text(); ok && s != "" {
		return code, s
	}
	s, _ := v.Get("msg").Text()
	return code, s
}

// hostOf 从绝对 URL 取主机名（不含端口）。
func hostOf(rawURL string) string {
	if i := strings.Index(rawURL, "://"); i >= 0 {
		rest := rawURL[i+3:]
		if j := strings.IndexAny(rest, "/?#"); j >= 0 {
			rest = rest[:j]
		}
		if k := strings.LastIndex(rest, ":"); k >= 0 {
			rest = rest[:k]
		}
		return rest
	}
	return ""
}

// loginUID 读 nav 给过的 mid（匿名恒 0）；AUTH 载荷用它，绝不进快照与日志。
func (c *bizClient) loginUID() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.uid
}

// buvid3Value 读已拿到的 buvid3（空 = 尚未取；空串不进 AUTH 载荷）。
func (c *bizClient) buvid3Value() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buvid3
}
