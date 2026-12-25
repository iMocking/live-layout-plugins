//go:build lh_live

// 真网络探针（带构建门：默认 `go test ./...` 绝不碰网，本件只在人工点名下跑）。
// 用途是把「AUTH 已发出但链路掉线」这一类失效拆到包级：逐包打印 op 与正文形状。
// 正文只给长度与首 12 字节，不把观众内容整条抄进终端日志。
package enhancer

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

func TestLiveProbe(t *testing.T) {
	room := os.Getenv("LH_PROBE_ROOM")
	if room == "" {
		t.Skip("LH_PROBE_ROOM 未给")
	}
	secs := 15
	if v := os.Getenv("LH_PROBE_SECS"); v != "" {
		secs, _ = strconv.Atoi(v)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(secs+60)*time.Second)
	defer cancel()

	c := &bizClient{
		hc:  &http.Client{Timeout: 10 * time.Second},
		ua:  DefaultUserAgent,
		now: func() float64 { return float64(time.Now().UnixMilli()) },
	}
	long, err := c.resolveRoom(ctx, room)
	fmt.Printf("resolveRoom long=%s err=%v\n", long, err)
	if err != nil {
		t.Fatalf("resolveRoom: %v", err)
	}
	fmt.Printf("ensureBuvid err=%v buvid3len=%d\n", c.ensureBuvid(ctx), len(c.buvid3))
	plan, err := c.resolveChat(ctx, long)
	if err != nil {
		t.Fatalf("resolveChat: %v", err)
	}
	fmt.Printf("resolveChat route=%s denials=%d tokenLen=%d uid=%d buvidLen=%d hosts=%d\n",
		plan.Route, plan.Denials, contract.JsLen(plan.Token), plan.UID, len(plan.Buvid), len(plan.Hosts))
	for i, cand := range plan.Hosts {
		fmt.Printf("  host[%d] endpointLen=%d\n", i, len(cand.endpoint()))
	}

	d := NewClientDialer()
	roomID, _ := strconv.ParseInt(long, 10, 64)
	auth := contract.ObjectOf(
		"protover", VerBrotli, "platform", "web", "clientver", "1.15.0",
		"type", 2, "key", plan.Token, "roomid", roomID, "uid", plan.UID,
	)
	if plan.Buvid != "" {
		auth.Set("buvid", contract.Str(plan.Buvid))
	}
	body := []byte(contract.Encode(auth))
	fmt.Printf("AUTH bodyBytes=%d protover=%d\n", len(body), VerBrotli)

	for _, cand := range plan.Hosts {
		conn, err := d.Dial(ctx, cand.endpoint(), c.wsHeader())
		if err != nil {
			fmt.Printf("dial 失败：%v\n", err)
			continue
		}
		fmt.Printf("dial OK\n")
		t0 := time.Now()
		if err := conn.WriteMessage(OpcodeBinary, EncodePacket(OpAuth, body)); err != nil {
			fmt.Printf("写 AUTH 失败：%v\n", err)
		}
		fmt.Printf("AUTH sent +%dms\n", time.Since(t0).Milliseconds())
		deadline := time.Now().Add(time.Duration(secs) * time.Second)
		msgs, ops := 0, map[string]int{}
		for time.Now().Before(deadline) {
			opcode, data, err := conn.ReadMessage()
			if err != nil {
				fmt.Printf("read 结束 +%dms err=%v（已读 %d 帧 ops=%v）\n",
					time.Since(t0).Milliseconds(), err, msgs, ops)
				break
			}
			msgs++
			packets, derr := DecodePackets(data)
			if derr != nil {
				fmt.Printf("帧解码失败 opcode=%d bytes=%d err=%v\n", opcode, len(data), derr)
			}
			for _, p := range packets {
				key := fmt.Sprintf("op%d", p.Op)
				if p.Op == OpMessage {
					key = "op5:" + cmdOf(p.Body)
				}
				ops[key]++
				if ops[key] <= 2 || p.Op == OpAuthReply {
					fmt.Printf("  %s ver=%d bodyBytes=%d head=%q\n", key, p.Ver, len(p.Body), headOf(p.Body))
				}
			}
		}
		fmt.Printf("结论：帧 %d，+%dms，ops=%v\n", msgs, time.Since(t0).Milliseconds(), ops)
		_ = conn.Close()
		break
	}
}

// cmdOf 只取业务包的 cmd 名（正文不进日志）。
func cmdOf(body []byte) string {
	v, err := contract.ParseBytes(body)
	if err != nil || v == nil || v.Kind != contract.KindObject {
		return "(非JSON)"
	}
	return v.Get("cmd").StringOr("(无cmd)")
}

func headOf(body []byte) string {
	if len(body) > 12 {
		return string(body[:12])
	}
	return string(body)
}
