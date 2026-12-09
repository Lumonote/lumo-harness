// Package gateway 模型访问面的转发核心：OpenAI 兼容上游的流式/非流式代理。
//
// 计量截面在此（设计说明 §4 生命周期 ④-⑦）：流式逐 chunk 转发（首 chunk 不因
// 计量延迟——TTFT 预算 §21.1），usage 从流中扫描（有界缓冲，禁止无界）；
// 非流式收全量再转发。网关给上游注入 stream_options.include_usage——计量完整性
// 不能依赖调用方的善意。
package gateway

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/lumo-harness/platform/observability"
)

// Upstream 一次调用的上游句柄（由 store.Provider 提供）。
type Upstream struct {
	BaseURL string
	APIKey  string
}

// Gateway 转发器。meter 按调用传入（闭包携带本次请求的归因/费率——构造期挂
// 全局回调会把请求态泄漏进服务态）。
type Gateway struct {
	client      *http.Client
	usage       *providerTracker
	sharedUsage ProviderUsageStore
	onWarn      func(format string, args ...any)
}

func New(client *http.Client, onWarn func(string, ...any)) *Gateway {
	if client == nil {
		client = observability.ConfiguredHTTPClient(30 * time.Second)
	}
	if onWarn == nil {
		onWarn = func(string, ...any) {}
	}
	return &Gateway{client: client, onWarn: onWarn, usage: newProviderTracker()}
}

// forward 转发一次 chat completion。body 是客户端原始 JSON（已过归因/reserve/路由）。
// respHeaders 回传上游 Content-Type（SSE vs JSON 由上游声明）。
func (g *Gateway) forward(ctx context.Context, up Upstream, body []byte, stream bool) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "POST",
		strings.TrimRight(up.BaseURL, "/")+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if up.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	return g.client.Do(req)
}
