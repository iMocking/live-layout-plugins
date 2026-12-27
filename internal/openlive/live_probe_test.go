//go:build lh_live

// 真网络签名探针（带构建门：默认 `go test ./...` 绝不碰网，只在人工点名下跑）。
//
// 目的只有一个：**在没有 app_id 的前提下验签名链**。故意传一组结构合法但无意义
// 的 app_id / code，只看服务端把请求拒在哪一层——
//   - 拒在签名层（4002 / 4003 / 4005 / 4006 / 127_002）⇒ `Signer` 的形制不对；
//   - 拒在应用层（7000 系 / 127_004 / 127_006 / 127_007 等）⇒ 签名已被接受，只差项目。
//
// 两臂（signature-version 1.0 / 2.0）都跑，是为了把「本通道走 1.0、2.0 需要
// OAuth access-token」这句读码结论换成一次现网读数。
//
// 2026-12-25 首轮现网读数：1.0 → `code=7007 身份码错误`（签名放行）；
// 2.0 → `code=4006 版本异常`。签名链至此不再属「未联调」。
//
// 出面对齐 internal/enhancer/live_probe_test.go：只念状态码、业务码、message、
// request_id 与长度，密钥与响应正文一律不进日志。
package openlive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

const startEndpoint = "https://live-open.biliapi.com/v2/app/start"

// readDevKeys 从被 gitignore 的本机配置里取密钥对（真值只在本机，REQ-27）。
func readDevKeys(t *testing.T) (string, string) {
	t.Helper()
	raw, err := os.ReadFile("../../config/config.local.yaml")
	if err != nil {
		t.Skip("本机配置不可读，探针不作数")
	}
	id := regexp.MustCompile(`(?m)^\s*accessKey:\s*"([^"]*)"`).FindSubmatch(raw)
	secret := regexp.MustCompile(`(?m)^\s*accessSecret:\s*"([^"]*)"`).FindSubmatch(raw)
	if len(id) != 2 || len(secret) != 2 {
		t.Skip("本机配置里没有 credentials 段")
	}
	return string(id[1]), string(secret[1])
}

func TestLiveSignProbe(t *testing.T) {
	accessKeyID, accessKeySecret := readDevKeys(t)
	if len(accessKeyID) < 8 || len(accessKeySecret) < 8 {
		t.Fatalf("本机凭据形制可疑（长度 %d / %d），探针中止", len(accessKeyID), len(accessKeySecret))
	}
	appID := int64(1)
	if v := os.Getenv("LH_PROBE_APP_ID"); v != "" {
		parsed, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			t.Fatalf("LH_PROBE_APP_ID 非数字：%v", err)
		}
		appID = parsed
	}
	code := "PROBE-AUTH-CODE"
	if v := os.Getenv("LH_PROBE_CODE"); v != "" {
		code = v
	}

	for _, version := range []string{"1.0", "2.0"} {
		t.Run("signature-version="+version, func(t *testing.T) {
			body, err := json.Marshal(map[string]any{"code": code, "app_id": appID})
			if err != nil {
				t.Fatal(err)
			}
			s := &Signer{AccessKeyID: accessKeyID, AccessKeySecret: accessKeySecret}
			headers := s.Headers(body)
			// 重新按本臂的 signature-version 算一遍签名：待签串只有那六枚 x-bili-* 头。
			signed := map[string]string{}
			for _, k := range []string{
				headerAccessKeyID, headerContentMD5, headerSignatureMethod,
				headerSignatureNonce, headerSignatureVer, headerTimestamp,
			} {
				v := headers[k]
				if k == headerSignatureVer {
					v = version
				}
				signed[k] = v
				headers[k] = v
			}
			headers["Authorization"] = sign(SignString(signed), accessKeySecret)

			req, err := http.NewRequest(http.MethodPost, startEndpoint, bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			req.Header.Set("User-Agent", "Mozilla/5.0")

			client := &http.Client{Timeout: 15 * time.Second}
			res, err := client.Do(req)
			if err != nil {
				t.Fatalf("请求未抵达服务端：%v", err)
			}
			defer res.Body.Close()
			raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<16))

			var envelope struct {
				Code      int             `json:"code"`
				Message   string          `json:"message"`
				Data      json.RawMessage `json:"data"`
				RequestID string          `json:"request_id"`
			}
			if err := json.Unmarshal(raw, &envelope); err != nil {
				t.Fatalf("响应非约定结构（HTTP %d，%d 字节）：%v", res.StatusCode, len(raw), err)
			}
			// 只念四个字段与长度；正文里可能含房间相关标识，绝不整段抄进日志（REQ-34）。
			t.Logf("HTTP=%d code=%d message=%q requestID=%s dataBytes=%d",
				res.StatusCode, envelope.Code, envelope.Message, envelope.RequestID, len(envelope.Data))
			if version == "1.0" {
				// 本通道走的那一档：签名层放行即成立。2026-12-25 现读为 code=7007「身份码错误」，
				// 说明服务端已接受签名、只在校验业务入参（app_id=1 都还没被拒，身份码更早）。
				if signatureLayerCodes[envelope.Code] {
					t.Errorf("signature-version=1.0 撞签名层错误码 %d：%s", envelope.Code, envelope.Message)
				}
				return
			}
			// 2.0 臂是反向臂：锁「版本位真被服务端校验」。哪天它不再报 4006，
			// 说明协议改了档，本包的常量就得跟着动——所以这一臂必须红在预期处。
			if envelope.Code != 4006 {
				t.Errorf("signature-version=2.0 未被拒（code=%d message=%q），版本位这条锁失效",
					envelope.Code, envelope.Message)
			}
		})
	}
}

// TestLiveSessionProbe 是「现网一整轮」探针：start 然后连发两次 heartbeat，最后无条件 end 收尾。
//
// 与上面的签名探针分档的原因：本探针会在平台侧**真的开一个项目**（占五路并发里的一路），
// 所以默认 Skip，必须显式 LH_PROBE_SESSION=1 才跑；跑完无论如何都发 end，不留悬场。
// 读数的价值：循环层那两条 20s 定时器与 180s 死线靠的都是「同一场次的重复心跳会被接受」
// 这句现网事实，而它此前只有离线假件证明。
//
// 出面纪律同签名探针：只念业务码、message、长度与布尔，game_id / auth_body 原文不进日志。
func TestLiveSessionProbe(t *testing.T) {
	if os.Getenv("LH_PROBE_SESSION") != "1" {
		t.Skip("会在平台侧开真项目，需显式 LH_PROBE_SESSION=1 才跑")
	}
	accessKeyID, accessKeySecret := readDevKeys(t)
	appID := mustProbeAppID(t)
	code := mustProbeCode(t)
	client := &Client{Signer: &Signer{AccessKeyID: accessKeyID, AccessKeySecret: accessKeySecret}}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	info, err := client.Start(ctx, code, appID)
	if err != nil {
		t.Fatalf("start 未成功（本轮探针不成立，未开项目）：%v", err)
	}
	t.Logf("start ok: gameIDLen=%d authBodyLen=%d links=%d insecure=%d openIDLen=%d roomIDLen=%d",
		len(info.GameID), len(info.AuthBody), len(info.WSSLinks), info.InsecureLinks, len(info.OpenID), len(info.RoomID))
	defer func() {
		ectx, ecancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer ecancel()
		if err := client.End(ectx, appID, info.GameID); err != nil {
			t.Logf("end 未被接受：%v", err)
			return
		}
		t.Logf("end ok（场次已收尾，不占并发）")
	}()

	// 两次心跳之间隔一个生产档位（20s）：单发只证明「此刻服务端认」，
	// 隔档再发才证明循环里那枚定时器依赖的语义在现网成立。
	for i := 0; i < 2; i++ {
		if i > 0 {
			time.Sleep(defaultProjectHeartbeat)
		}
		hctx, hcancel := context.WithTimeout(ctx, 15*time.Second)
		err := client.Heartbeat(hctx, info.GameID)
		hcancel()
		if err == nil {
			t.Logf("heartbeat #%d ok", i+1)
			continue
		}
		var api *APIError
		if errors.As(err, &api) {
			t.Errorf("heartbeat #%d 被拒：http=%d code=%d message=%q", i+1, api.HTTP, api.Code, api.Message)
			continue
		}
		t.Errorf("heartbeat #%d 失败（非业务码形制）：%v", i+1, err)
	}
}

// mustProbeAppID / mustProbeCode 从环境取两枚本机参数。缺任一枚即 Skip：
// 「没配」与「配了但被服务端拒」是两种读数，不能混着报（裁决 3 的同一条口径）。
func mustProbeAppID(t *testing.T) int64 {
	t.Helper()
	v := os.Getenv("LH_PROBE_APP_ID")
	if v == "" {
		t.Skip("LH_PROBE_APP_ID 未给，探针不作数")
	}
	parsed, err := strconv.ParseInt(v, 10, 64)
	if err != nil || parsed <= 0 {
		t.Fatalf("LH_PROBE_APP_ID 形制不对（长度 %d）", len(v))
	}
	return parsed
}

func mustProbeCode(t *testing.T) string {
	t.Helper()
	v := strings.TrimSpace(os.Getenv("LH_PROBE_CODE"))
	if v == "" {
		t.Skip("LH_PROBE_CODE 未给，探针不作数")
	}
	if len(v) < 8 {
		t.Fatalf("身份码长度异常（%d），探针中止", len(v))
	}
	return v
}
