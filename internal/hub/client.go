// 每连接状态（承接退役前的 apps/gateway/src/hub.ts 的 `HubClient` 接口与 server.ts 的
// `makeHubClient` 闭包）
//
// 形状差异（有意，且规格 §1.2 禁边 3 要求）：TS 把 `send` / `close` 挂在连接对象上，
// 由 `server.ts` 的 `makeHubClient` 用 socket 闭包填充；Go 侧收成一枚注入的 `Sender`，
// 于是 hub 全程不知道 ws / http 的存在。TS 用「抛异常」表达写不进去，Go 用 `error` 返回。
//
// 并发：JS 是单线程，Go 不是。连接状态由 Hub 的全局锁与连接自身的锁共同守护
// （加锁顺序恒为 `Hub.mu → Client.mu`，`Sender` 实现**不得**回调 Hub）。
package hub

import "sync"

// Sender 是传输层注入的「发一帧 / 关连接」能力（规格 §1.2 禁边 3 的替代面）。
type Sender interface {
	// SendText 同步写出一帧文本；返回非 nil 等价于 TS 里 `client.send()` 抛错。
	SendText(text string) error
	// CloseCode 关闭底层连接。实现方**不得**在此回调 Hub 的方法（会与 Hub 的锁互撞）。
	CloseCode(code int, reason string)
}

// Client 对应 HubClient：hub 拥有每连接状态，transport 只提供 Sender。
//
// `Origin` / `HasOrigin` 三态合一（TS 是 `origin?: string | null`）：
//   - `HasOrigin == false` 表「握手那帧没有 Origin 头」= 本机脚本面 → 来源门槛放行；
//   - `HasOrigin == true` 表头存在，`Origin` 是原值（**包括空串**，空串不在白名单里 → 拒）。
type Client struct {
	// ID / RemoteAddress 在连接生命周期内不变，故直接导出为字段。
	ID            int
	RemoteAddress string
	Origin        string
	HasOrigin     bool

	mu          sync.Mutex
	sender      Sender
	view        string // "" = TS 的 null（未声明）
	declaredVer *float64
	helloTs     *float64
	connectedTs float64
	lastSeenTs  float64
	lastPongTs  *float64
	seq         int
	framesSent  int
	bytesQueued int64
	alive       bool
	closed      bool
}

// NewClient 装配一条尚未 hello 的连接（TS 侧 server.ts 的 makeHubClient 初值：
// view/declaredVersion/helloTs/lastPongTs 皆空、seq/framesSent/bytesQueued 为 0、
// alive 为 true、closed 为 false）。
func NewClient(
	id int,
	remoteAddress, origin string,
	hasOrigin bool,
	connectedTs float64,
	sender Sender,
) *Client {
	return &Client{
		ID:            id,
		RemoteAddress: remoteAddress,
		Origin:        origin,
		HasOrigin:     hasOrigin,
		sender:        sender,
		connectedTs:   connectedTs,
		lastSeenTs:    connectedTs,
		alive:         true,
	}
}

/* ---------------- 只读访问器 ---------------- */

// Sender 取注入的发送面（传输层回查用）。
func (c *Client) Sender() Sender { return c.sender }

// View 返回声明的视图；未声明返回空串（TS 的 null）。
func (c *Client) View() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.view
}

// HasView 对应 `client.view !== null`。
func (c *Client) HasView() bool { return c.View() != "" }

// DeclaredVersion 对应 `declaredVersion: number | null`。
func (c *Client) DeclaredVersion() (float64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.declaredVer == nil {
		return 0, false
	}
	return *c.declaredVer, true
}

// HelloTs 对应 `helloTs: number | null`。
func (c *Client) HelloTs() (float64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.helloTs == nil {
		return 0, false
	}
	return *c.helloTs, true
}

// ConnectedTs 对应 `connectedTs: number`。
func (c *Client) ConnectedTs() float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.connectedTs
}

// LastSeenTs 对应 `lastSeenTs: number`。
func (c *Client) LastSeenTs() float64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lastSeenTs
}

// LastPongTs 对应 `lastPongTs: number | null`（陈旧判定谓词的输入之一，判定本身在传输层）。
func (c *Client) LastPongTs() (float64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lastPongTs == nil {
		return 0, false
	}
	return *c.lastPongTs, true
}

// Seq 是该连接当前的最后序号（`snapshotSeq = client.seq + 1` 一类的推算要用）。
func (c *Client) Seq() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seq
}

// FramesSent 对应 `framesSent: number`。
func (c *Client) FramesSent() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.framesSent
}

// BytesQueued 对应 `bytesQueued: number`（传输层由 socket.bufferedAmount 回填）。
func (c *Client) BytesQueued() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.bytesQueued
}

// Alive 对应 `alive: boolean`（心跳窗内的存活位）。
func (c *Client) Alive() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.alive
}

// Closed 对应 `closed: boolean`：为真时 fanout 跳过该连接。
func (c *Client) Closed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

/* ---------------- 写入面 ---------------- */

// MarkAlive 对应 `client.alive = true; client.lastPongTs = now()`（socket 的 ping / pong 两处）。
func (c *Client) MarkAlive(pongTs float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.alive = true
	pong := pongTs
	c.lastPongTs = &pong
}

// MarkStale 对应心跳里 `hubClient.alive = false`（发出 ping 即置为「尚未回执」）。
func (c *Client) MarkStale() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.alive = false
}

// MarkClosed 对应 socket 的 close / error / 心跳终止里的 `client.closed = true`。
func (c *Client) MarkClosed() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
}

// MarkSeen 对应 `client.lastSeenTs = now()`（收到任何入站帧时）。
func (c *Client) MarkSeen(ts float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastSeenTs = ts
}

// SetBytesQueued 对应 `client.bytesQueued = socket.bufferedAmount`。
func (c *Client) SetBytesQueued(n int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.bytesQueued = n
}

// setView 只在 applyHello 里调用（TS 直接赋值 client.view = view）。
func (c *Client) setView(view string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.view = view
}

func (c *Client) setDeclaredVersion(v *float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.declaredVer = v
}

func (c *Client) setHelloTs(ts float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.helloTs = &ts
}

func (c *Client) setLastSeen(ts float64) { c.MarkSeen(ts) }

// nextSeq 取 `++client.seq`（fanout 的重编序号）。TS 在构造帧时自增，因此**发送失败的
// 那一帧同样吃掉一个序号** —— 这里保持同序。
func (c *Client) nextSeq() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seq++
	return c.seq
}

// setSeq 对应 `sendDirect` 成功后的 `client.seq = seq`。
func (c *Client) setSeq(seq int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seq = seq
}

// sendText 是 `client.send(text)` 的对应物：error 非 nil 等价于 TS 抛错。
func (c *Client) sendText(text string) error {
	if c.sender == nil {
		return errNoSender
	}
	return c.sender.SendText(text)
}

func (c *Client) countFrame() {
	c.mu.Lock()
	c.framesSent++
	c.mu.Unlock()
}

func (c *Client) closeCode(code int, reason string) {
	if c.sender != nil {
		c.sender.CloseCode(code, reason)
	}
}
