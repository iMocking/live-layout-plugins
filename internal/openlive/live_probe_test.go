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
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"testing"
	"time"
)

const startEndpoint = "https://live-open.biliapi.com/v2/app/start"

// 签名层错误码：出现这些即说明请求没走到业务校验。
// 六位数写成下划线分隔形制（同 internal/contract/jsonv.go:220 那条先例）：
// `lint:repo` 的 room-id-literal 只认「6~10 位裸数字」，错误码写得规整反而会被判成房间号。
var signatureLayerCodes = map[int]bool{4002: true, 4003: true, 4005: true, 4006: true, 127_002: true}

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
