package main

import (
	"crypto/tls"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/valyala/fasthttp"
)

const (
	uaDesktop = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"

	secChUaVal      = `"Chromium";v="136", "Google Chrome";v="136", "Not-A.Brand";v="99"`
	platformDesktop = `"Linux"`
)

type statsType struct {
	total   int64
	success int64
	failed  int64
	status  [6]int64
}

var stats statsType

type debugStats struct {
	mu     sync.Mutex
	errors map[string]int64
}

func buildClient() *fasthttp.Client {
	return &fasthttp.Client{
		TLSConfig: &tls.Config{
			InsecureSkipVerify:       true,
			CurvePreferences:         []tls.CurveID{tls.X25519, tls.CurveP256},
			PreferServerCipherSuites: true,
			MinVersion:               tls.VersionTLS12,
			MaxVersion:               tls.VersionTLS13,
			CipherSuites: []uint16{
				tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
				tls.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
				tls.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384,
				tls.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
				tls.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305,
				tls.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305,
			},
		},
		MaxConnsPerHost:     10000,
		MaxIdleConnDuration: 30 * time.Second,
		ReadTimeout:         10 * time.Second,
		WriteTimeout:        10 * time.Second,
	}
}

func setHeaders(req *fasthttp.Request) {
	req.Header.Set("User-Agent", uaDesktop)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
	req.Header.Set("Accept-Encoding", "gzip, deflate, br")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,id;q=0.8")
	req.Header.Set("Cache-Control", "max-age=0")
	req.Header.Set("Sec-Ch-Ua", secChUaVal)
	req.Header.Set("Sec-Ch-Ua-Mobile", "?0")
	req.Header.Set("Sec-Ch-Ua-Platform", platformDesktop)
	req.Header.Set("Sec-Fetch-Dest", "document")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Sec-Fetch-Site", "none")
	req.Header.Set("Sec-Fetch-User", "?1")
	req.Header.Set("Upgrade-Insecure-Requests", "1")
	req.Header.Set("Dnt", "1")
}

func makeRequest(client *fasthttp.Client, target string) (int, error) {
	req := fasthttp.AcquireRequest()
	resp := fasthttp.AcquireResponse()
	defer fasthttp.ReleaseRequest(req)
	defer fasthttp.ReleaseResponse(resp)

	req.SetRequestURI(target)
	req.Header.SetMethod(fasthttp.MethodGet)
	setHeaders(req)

	err := client.DoTimeout(req, resp, 10*time.Second)
	if err != nil {
		return 0, err
	}

	return resp.StatusCode(), nil
}

func statusBucket(statusCode int) int {
	if statusCode >= 100 && statusCode < 600 {
		return statusCode / 100
	}
	return 0
}

func normalizeErr(err error) string {
	if err == nil {
		return ""
	}

	msg := err.Error()
	switch {
	case strings.Contains(msg, "timeout"):
		return "timeout"
	case strings.Contains(msg, "connection refused"):
		return "connection refused"
	case strings.Contains(msg, "no such host"):
		return "dns no such host"
	case strings.Contains(msg, "cannot assign requested address"):
		return "local port exhausted"
	case strings.Contains(msg, "too many open files"):
		return "too many open files"
	default:
		if len(msg) > 80 {
			return msg[:80]
		}
		return msg
	}
}

func recordDebugError(debug *debugStats, err error) {
	if debug == nil || err == nil {
		return
	}

	key := normalizeErr(err)
	debug.mu.Lock()
	debug.errors[key]++
	debug.mu.Unlock()
}

func printDebugErrors(debug *debugStats) {
	if debug == nil {
		return
	}

	debug.mu.Lock()
	defer debug.mu.Unlock()

	if len(debug.errors) == 0 {
		fmt.Println("Errors      : none")
		return
	}

	fmt.Println("Errors      :")
	for errText, count := range debug.errors {
		fmt.Printf("  %s: %d\n", errText, count)
	}
}

func startDebugProgress(debug *debugStats, done <-chan struct{}) {
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()

		var lastTotal int64
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				total := atomic.LoadInt64(&stats.total)
				success := atomic.LoadInt64(&stats.success)
				failed := atomic.LoadInt64(&stats.failed)
				currentRate := total - lastTotal
				lastTotal = total

				s1xx := atomic.LoadInt64(&stats.status[1])
				s2xx := atomic.LoadInt64(&stats.status[2])
				s3xx := atomic.LoadInt64(&stats.status[3])
				s4xx := atomic.LoadInt64(&stats.status[4])
				s5xx := atomic.LoadInt64(&stats.status[5])

				debug.mu.Lock()
				errorKinds := len(debug.errors)
				debug.mu.Unlock()

				fmt.Printf("Debug: total=%d success=%d failed=%d rate=%d/s status=1xx:%d 2xx:%d 3xx:%d 4xx:%d 5xx:%d error_kinds=%d\n",
					total, success, failed, currentRate, s1xx, s2xx, s3xx, s4xx, s5xx, errorKinds)
			}
		}
	}()
}

func main() {
	if len(os.Args) < 4 {
		fmt.Println("Usage: hget <url> <duration_seconds> <rate_per_second>")
		fmt.Println("Example: hget https://example.com 10 100")
		os.Exit(1)
	}

	target := os.Args[1]
	duration, err := strconv.Atoi(os.Args[2])
	if err != nil || duration <= 0 {
		fmt.Println("Error: duration must be a positive integer (seconds)")
		os.Exit(1)
	}
	rate, err := strconv.Atoi(os.Args[3])
	if err != nil || rate <= 0 {
		fmt.Println("Error: rate must be a positive integer (req/s)")
		os.Exit(1)
	}
	debugEnabled := len(os.Args) >= 5 && os.Args[4] == "-debug"
	var debug *debugStats
	var debugDone chan struct{}
	if debugEnabled {
		debug = &debugStats{errors: make(map[string]int64)}
		debugDone = make(chan struct{})
		startDebugProgress(debug, debugDone)
	}

	client := buildClient()

	tickEvery := 10 * time.Millisecond
	ticker := time.NewTicker(tickEvery)
	deadline := time.NewTimer(time.Duration(duration) * time.Second)
	defer deadline.Stop()

	var wg sync.WaitGroup
	var rateCarry int

	fmt.Printf("Starting fasthttp requests to %s\n", target)
	fmt.Printf("Duration: %ds | Rate: %d req/s\n\n", duration, rate)

	start := time.Now()

loop:
	for {
		select {
		case <-deadline.C:
			break loop
		case <-ticker.C:
			rateCarry += rate
			requestsThisTick := rateCarry / 100
			rateCarry %= 100

			for i := 0; i < requestsThisTick; i++ {
				wg.Add(1)
				atomic.AddInt64(&stats.total, 1)
				go func() {
					defer wg.Done()

					statusCode, err := makeRequest(client, target)
					if err != nil {
						atomic.AddInt64(&stats.failed, 1)
						recordDebugError(debug, err)
						return
					}

					atomic.AddInt64(&stats.status[statusBucket(statusCode)], 1)
					if statusCode >= 200 && statusCode < 500 {
						atomic.AddInt64(&stats.success, 1)
					} else {
						atomic.AddInt64(&stats.failed, 1)
					}
				}()
			}
		}
	}

	ticker.Stop()
	wg.Wait()
	if debugEnabled {
		close(debugDone)
	}
	elapsed := time.Since(start).Seconds()

	fmt.Println("========== SUMMARY ==========")
	fmt.Printf("Target      : %s\n", target)
	fmt.Printf("Duration    : %.2fs\n", elapsed)
	fmt.Printf("Total Req   : %d\n", stats.total)
	fmt.Printf("Success     : %d\n", stats.success)
	fmt.Printf("Failed      : %d\n", stats.failed)
	fmt.Printf("Avg Rate    : %.2f req/s\n", float64(stats.total)/elapsed)
	if debugEnabled {
		fmt.Printf("Status 1xx  : %d\n", stats.status[1])
		fmt.Printf("Status 2xx  : %d\n", stats.status[2])
		fmt.Printf("Status 3xx  : %d\n", stats.status[3])
		fmt.Printf("Status 4xx  : %d\n", stats.status[4])
		fmt.Printf("Status 5xx  : %d\n", stats.status[5])
		printDebugErrors(debug)
	}
	fmt.Println("=============================")
}
