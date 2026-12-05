package bridge

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/oh-my-webbridge/oh-my-webbridge/internal/config"
)

type Server struct {
	Config   config.Config
	Hub      *Hub
	Started  time.Time
	Shutdown func()
	// Restart ends the daemon so that it starts again on the installed binary.
	Restart func()
	// CheckUpdate triggers an immediate daemon release check and schedules
	// restart when idle if a new release is installed.
	CheckUpdate func(context.Context) (any, error)
	// FiltersStatus and UpdateFilters inspect or reload the cached filters.bin.
	FiltersStatus func() any
	UpdateFilters func(ctx context.Context, path string, raw []byte) (any, error)
	// SkillsStatus and RefreshSkills report or refresh tracked skill directories.
	SkillsStatus  func() any
	RefreshSkills func() (any, error)
	admitted      chan struct{}
	ordinary      map[string]chan struct{}
	artifacts     chan struct{}
	uploads       uploadBudget
	pairing       pairing
	// Channel holds the keys of encrypted extension connections. Without
	// it the daemon accepts only unencrypted (omw.v1) connections.
	Channel *ChannelKeys
}

func New(c config.Config) *Server {
	s := &Server{
		Config:  c,
		Hub:     NewHub(),
		Started: time.Now(),
		// Requests decoded or running at once: the ordinary slots and the
		// recovery reserve of both browsers.
		admitted:  make(chan struct{}, 2*(maxPending+recoveryReserve)),
		ordinary:  map[string]chan struct{}{Chrome: make(chan struct{}, maxPending), Firefox: make(chan struct{}, maxPending)},
		artifacts: make(chan struct{}, 2),
		pairing:   pairing{now: time.Now},
	}
	if c.Dir != "" {
		s.Hub.keepBindings(filepath.Join(c.Dir, BindingsFile))
	}
	return s
}

var jsonBufPool = sync.Pool{
	New: func() any { return bytes.NewBuffer(make([]byte, 0, 512)) },
}

func validSession(s string) bool {
	if s == "" {
		return false
	}
	ascii := true
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b >= 0x80 {
			ascii = false
			break
		}
		if (b < 'a' || b > 'z') && (b < 'A' || b > 'Z') && (b < '0' || b > '9') && b != '_' && b != '.' && b != '-' {
			return false
		}
	}
	if ascii {
		return len(s) <= 96
	}
	runes := 0
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && w == 1 {
			return false
		}
		runes++
		if runes > 96 {
			return false
		}
		if !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '_' && r != '.' && r != '-' {
			return false
		}
		i += w
	}
	return true
}

var chromeOrigin = regexp.MustCompile(`^chrome-extension://[a-p]{32}$`)

// Firefox assigns each installation a random UUID host.
var firefoxOrigin = regexp.MustCompile(`^moz-extension://[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// originBrowser names the browser of an extension Origin, or "" for any other origin.
func originBrowser(origin string) string {
	switch {
	case chromeOrigin.MatchString(origin):
		return Chrome
	case firefoxOrigin.MatchString(origin):
		return Firefox
	}
	return ""
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", s.status)
	mux.HandleFunc("GET /ping", s.ping)
	mux.HandleFunc("POST /pair", s.pair)
	mux.HandleFunc("POST /pairing", s.startPairing)
	mux.HandleFunc("GET /pairing", s.pairingState)
	mux.HandleFunc("POST /command", s.command)
	mux.HandleFunc("GET /extension", s.extension)
	mux.HandleFunc("GET /json/list", s.targets)
	mux.HandleFunc("GET /json/list/{$}", s.targets)
	mux.HandleFunc("GET /json", s.targets)
	mux.HandleFunc("GET /json/version", s.version)
	mux.HandleFunc("GET /json/version/{$}", s.version)
	mux.HandleFunc("GET /devtools/page/{tab}", s.pageCDP)
	mux.HandleFunc("GET /devtools/browser", s.browserCDP)
	mux.HandleFunc("POST /shutdown", func(w http.ResponseWriter, r *http.Request) {
		jsonOut(w, 200, map[string]bool{"stopping": true})
		if s.Shutdown != nil {
			go s.Shutdown()
		}
	})
	// omw update restarts the daemon on the binary it installed.
	mux.HandleFunc("POST /restart", func(w http.ResponseWriter, r *http.Request) {
		if s.Restart == nil {
			jsonOut(w, 501, map[string]any{"error": Fault{"unsupported", "this daemon cannot restart itself"}})
			return
		}
		jsonOut(w, 200, map[string]bool{"restarting": true})
		go s.Restart()
	})
	mux.HandleFunc("POST /update", func(w http.ResponseWriter, r *http.Request) {
		if s.CheckUpdate == nil {
			jsonOut(w, 501, map[string]any{"error": Fault{"unsupported", "update checks are unavailable"}})
			return
		}
		report, err := s.CheckUpdate(r.Context())
		if err != nil {
			replyError(w, "", &Fault{"update_failed", err.Error()})
			return
		}
		jsonOut(w, 200, report)
	})
	mux.HandleFunc("GET /filters", func(w http.ResponseWriter, r *http.Request) {
		if s.FiltersStatus == nil {
			jsonOut(w, 200, map[string]any{"browsers": s.Hub.Browsers()})
			return
		}
		jsonOut(w, 200, map[string]any{"cached": s.FiltersStatus(), "browsers": s.Hub.Browsers()})
	})
	mux.HandleFunc("GET /filters/payload", func(w http.ResponseWriter, r *http.Request) {
		sha, data := s.Hub.FiltersPayload()
		if sha == "" || len(data) == 0 {
			http.Error(w, "no cached filters", 404)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Checksum-Sha256", sha)
		_, _ = w.Write(data)
	})
	mux.HandleFunc("POST /filters", s.handleFiltersUpdate)
	mux.HandleFunc("GET /skills", func(w http.ResponseWriter, r *http.Request) {
		if s.SkillsStatus == nil {
			jsonOut(w, 200, map[string]any{"entries": []any{}})
			return
		}
		jsonOut(w, 200, s.SkillsStatus())
	})
	mux.HandleFunc("POST /skills", func(w http.ResponseWriter, r *http.Request) {
		if s.RefreshSkills == nil {
			jsonOut(w, 501, map[string]any{"error": Fault{"unsupported", "skill refresh is unavailable"}})
			return
		}
		report, err := s.RefreshSkills()
		if err != nil {
			replyError(w, "", &Fault{"skill_refresh_failed", err.Error()})
			return
		}
		jsonOut(w, 200, report)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil || host != "127.0.0.1" {
			http.Error(w, "loopback Host required", 403)
			return
		}
		origin := r.Header.Get("Origin")
		// Extension pages reach /extension, and /ping and /pair before they
		// have a token. Every other caller sends no Origin.
		extensionPath := r.URL.Path == "/extension" || r.URL.Path == "/ping" || r.URL.Path == "/pair" || r.URL.Path == "/filters/payload"
		if origin != "" && !(extensionPath && originBrowser(origin) != "") {
			http.Error(w, "web origins are not allowed", 403)
			return
		}
		// Browsers omit Origin on an extension page's GET, so /ping answers
		// without one; it reports only the version. Redeeming a code is a POST,
		// which always carries the extension Origin.
		if r.URL.Path == "/ping" {
			mux.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/pair" {
			if originBrowser(origin) == "" {
				http.Error(w, "extension origin required", 403)
				return
			}
			mux.ServeHTTP(w, r)
			return
		}
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if r.URL.Path == "/extension" {
			encrypted := false
			for _, protocol := range strings.Split(r.Header.Get("Sec-WebSocket-Protocol"), ",") {
				protocol = strings.TrimSpace(protocol)
				if strings.HasPrefix(protocol, "omw-token.") {
					token = strings.TrimPrefix(protocol, "omw-token.")
				}
				encrypted = encrypted || protocol == ChannelSubprotocol
			}
			// An encrypted connection proves the token in its handshake, so
			// the token stays off the wire.
			if encrypted {
				if originBrowser(origin) == "" {
					http.Error(w, "extension origin required", 403)
					return
				}
				mux.ServeHTTP(w, r)
				return
			}
		}
		if subtle.ConstantTimeCompare([]byte(token), []byte(s.Config.Token)) != 1 {
			http.Error(w, "authentication required", 401)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
func jsonOut(w http.ResponseWriter, code int, v any) {
	buf := jsonBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 64<<10 {
			buf.Reset()
			jsonBufPool.Put(buf)
		}
	}()
	if err := json.NewEncoder(buf).Encode(v); err != nil {
		const fallback = "{\"error\":{\"code\":\"internal_error\",\"message\":\"failed to encode JSON response\"}}\n"
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(fallback)))
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, fallback)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(buf.Len()))
	w.WriteHeader(code)
	_, _ = w.Write(buf.Bytes())
}

type statusMemory struct {
	Goroutines     int    `json:"goroutines"`
	HeapAllocBytes uint64 `json:"heap_alloc_bytes"`
	HeapSysBytes   uint64 `json:"heap_sys_bytes"`
	PeakRSSBytes   int64  `json:"peak_rss_bytes"`
}

type statusReply struct {
	Browsers           any          `json:"browsers"`
	ExtensionConnected bool         `json:"extension_connected"`
	Inflight           int          `json:"inflight"`
	Memory             statusMemory `json:"memory"`
	NativeCDP          bool         `json:"native_cdp"`
	Protocol           int          `json:"protocol"`
	Running            bool         `json:"running"`
	UptimeSeconds      int          `json:"uptime_seconds"`
	Version            string       `json:"version"`
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	jsonOut(w, 200, statusReply{
		Browsers:           s.Hub.Browsers(),
		ExtensionConnected: s.Hub.Connected(),
		Inflight:           s.Hub.Inflight(),
		Memory: statusMemory{
			Goroutines:     runtime.NumGoroutine(),
			HeapAllocBytes: mem.HeapAlloc,
			HeapSysBytes:   mem.HeapSys,
			PeakRSSBytes:   peakRSS(),
		},
		NativeCDP:     s.Config.CDP != "",
		Protocol:      Protocol,
		Running:       true,
		UptimeSeconds: int(time.Since(s.Started).Seconds()),
		Version:       Version,
	})
}

// commandBody is the body of POST /command. Its timeoutMs hides the one of
// Command, so an omitted deadline takes the default of 30 seconds and an
// explicit one outside 1–120000, 0 included, is rejected.
type commandBody struct {
	Command
	TimeoutMS *int `json:"timeoutMs"`
}

func (s *Server) command(w http.ResponseWriter, r *http.Request) {
	// Every command holds an admitted slot while its body is read and it runs.
	// Once its browser is resolved, an ordinary command also needs one of that
	// browser's ordinary slots, so close_session and dialog keep the recovery
	// reserve and commands waiting in one browser leave the other's slots free.
	select {
	case s.admitted <- struct{}{}:
		defer func() { <-s.admitted }()
	default:
		jsonOut(w, 429, Reply{Error: &Fault{"busy", "command capacity reached"}})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	var body commandBody
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(&body); err != nil {
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", err.Error()}})
		return
	}
	cmd := body.Command
	var extra json.RawMessage
	if err := d.Decode(&extra); err != io.EOF {
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", "expected one JSON object"}})
		return
	}
	if !validSession(cmd.Session) || cmd.Action == "" {
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", "action and session (1–96 letters, digits, _, ., -) required"}})
		return
	}
	if cmd.Browser != "" && cmd.Browser != Chrome && cmd.Browser != Firefox {
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", "browser must be chrome or firefox"}})
		return
	}
	switch {
	case body.TimeoutMS == nil:
		cmd.TimeoutMS = 30000
	case *body.TimeoutMS < 1 || *body.TimeoutMS > 120000:
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", "timeoutMs must be 1–120000"}})
		return
	default:
		cmd.TimeoutMS = *body.TimeoutMS
	}
	if cmd.ID == "" {
		cmd.ID = NewID()
	}
	if len(cmd.Args) == 0 {
		cmd.Args = json.RawMessage(`{}`)
	}
	artifact := cmd.Action == "screenshot" || cmd.Action == "save_as_pdf"
	if artifact {
		if _, err := artifactPath(cmd.Args); err != nil {
			jsonOut(w, 400, Reply{ID: cmd.ID, Error: fault(err)})
			return
		}
	}
	// The command takes the slot of the browser it resolves to, and Firefox
	// upload contents are inlined for it. CallResolved sends it only to that
	// browser, so a route change before dispatch neither uses the other
	// browser's slot nor delivers Firefox upload contents to Chrome.
	target, err := s.Hub.Resolve(cmd.Session, cmd.Browser)
	if err != nil {
		replyError(w, cmd.ID, err)
		return
	}
	if !recovery(cmd.Action) {
		select {
		case s.ordinary[target] <- struct{}{}:
			defer func() { <-s.ordinary[target] }()
		default:
			jsonOut(w, 429, Reply{ID: cmd.ID, Error: &Fault{"busy", "command capacity reached for " + target}})
			return
		}
	}
	// The Firefox extension cannot read local files; send their bytes instead.
	if target == Firefox && (cmd.Action == "upload" || cmd.Action == "batch") {
		held, err := inlineUploads(&cmd, &s.uploads)
		defer s.uploads.release(held)
		if err != nil {
			replyError(w, cmd.ID, err)
			return
		}
	}
	if artifact {
		select {
		case s.artifacts <- struct{}{}:
			defer func() { <-s.artifacts }()
		default:
			jsonOut(w, 429, Reply{ID: cmd.ID, Error: &Fault{"busy", "two artifact jobs are already running"}})
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(cmd.TimeoutMS)*time.Millisecond)
	defer cancel()
	result, err := s.Hub.CallResolved(ctx, target, cmd)
	if err == nil && artifact {
		result, err = s.saveArtifact(ctx, target, cmd, result)
	}
	if err != nil {
		replyError(w, cmd.ID, err)
		return
	}
	jsonOut(w, 200, Reply{ID: cmd.ID, Result: result})
}

// statusOf is the HTTP status of a fault code, for /command and the CDP
// endpoints alike.
func statusOf(code string) int {
	switch code {
	case "busy":
		return 429
	case "browser_offline":
		return 503
	case "outcome_unknown":
		return 504
	case "wait_timeout", "command_not_sent":
		return 408
	case "invalid_request", "invalid_args":
		return 400
	case "stale_ref", "tab_busy", "ambiguous_tab", "session_browser":
		return 409
	case "unsupported":
		return 501
	}
	return 502
}

func replyError(w http.ResponseWriter, id string, err error) {
	e := fault(err)
	jsonOut(w, statusOf(e.Code), Reply{ID: id, Error: e})
}
func (s *Server) extension(w http.ResponseWriter, r *http.Request) {
	browser := originBrowser(r.Header.Get("Origin"))
	if browser == "" {
		http.Error(w, "extension origin required", 403)
		return
	}
	if s.Hub.ConnectedTo(browser) {
		http.Error(w, "a "+browser+" browser is already connected", 409)
		return
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{ChannelSubprotocol, legacySubprotocol}, OriginPatterns: []string{"*"}, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	defer c.CloseNow()
	// The hello may exceed the 32 KiB default read limit; Attach raises the
	// limit to MaxMessage once the hello is answered.
	c.SetReadLimit(maxHello + frameOverhead)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	helloCtx, helloCancel := context.WithTimeout(ctx, handshakeTimeout)
	defer helloCancel()
	var seal *sealer
	if c.Subprotocol() == ChannelSubprotocol {
		if s.Channel == nil {
			_ = c.Close(websocket.StatusPolicyViolation, "this daemon has no channel keys")
			return
		}
		if seal, err = acceptChannel(helloCtx, c, s.Channel, s.Config.Token, browser); err != nil {
			slog.Warn("refused an extension handshake", "browser", browser, "error", err)
			_ = c.Close(websocket.StatusPolicyViolation, closeReason("handshake failed: "+err.Error()))
			return
		}
	}
	var hello Packet
	data, err := readFrame(helloCtx, c, seal)
	if err == nil {
		err = json.Unmarshal(data, &hello)
	}
	helloCancel()
	if err != nil || hello.Type != "hello" {
		_ = c.Close(websocket.StatusPolicyViolation, "invalid hello")
		return
	}
	if reason := checkHello(hello, browser); reason != "" {
		_ = c.Close(websocket.StatusPolicyViolation, reason)
		return
	}
	if hello.Protocol != Protocol {
		s.Hub.rejectProtocol(browser, hello)
		_ = c.Close(websocket.StatusPolicyViolation, fmt.Sprintf("protocol mismatch: daemon %s protocol %d", Version, Protocol))
		return
	}
	// The hello opened, so the extension holds the token: record the key it
	// enrolled in the handshake.
	if seal != nil && seal.enroll != "" {
		if err := s.Channel.Enroll(browser, seal.enroll); err != nil {
			slog.Error("record an extension key", "browser", browser, "error", err)
			_ = c.Close(websocket.StatusInternalError, "cannot save the extension key")
			return
		}
		seal.enroll = ""
	}
	offer := 0
	if seal == nil && s.Channel != nil {
		offer = ChannelVersion
	}
	if err = s.Hub.Attach(ctx, c, browser, hello, seal, offer); err != nil {
		var violation *channelViolation
		switch e := fault(err); {
		case e.Code == "browser_busy":
			_ = c.Close(websocket.StatusPolicyViolation, e.Message)
		case errors.As(err, &violation):
			slog.Warn("closed an extension connection", "browser", browser, "error", err)
			_ = c.Close(websocket.StatusPolicyViolation, closeReason(err.Error()))
		}
	}
}

// closeReason fits a reason into the 123 bytes a close frame carries.
func closeReason(reason string) string {
	if len(reason) <= 123 {
		return reason
	}
	cut := 120
	for cut > 0 && !utf8.RuneStart(reason[cut]) {
		cut--
	}
	return reason[:cut] + "..."
}

// readFrame reads one frame from an extension: JSON text on an unencrypted
// connection, or a sealed binary frame that seal opens.
func readFrame(ctx context.Context, c *websocket.Conn, seal *sealer) ([]byte, error) {
	kind, data, err := c.Read(ctx)
	if err != nil {
		return nil, err
	}
	if seal == nil {
		if kind != websocket.MessageText {
			return nil, &channelViolation{"expected a text frame"}
		}
		return data, nil
	}
	if kind != websocket.MessageBinary {
		return nil, &channelViolation{"expected an encrypted frame"}
	}
	plain, err := seal.open(data)
	if err != nil {
		return nil, &channelViolation{err.Error()}
	}
	return plain, nil
}

// channelViolation is a frame that breaks the connection's framing or
// encryption; the daemon closes the connection with its reason.
type channelViolation struct{ reason string }

func (v *channelViolation) Error() string { return v.reason }

// maxHello bounds the hello frame by the largest hello that checkHello
// accepts: MaxSessions names of up to 96 characters (validSession), at most
// utf8.UTFMax bytes each, with two quotes and a comma per name, and a
// browserVersion of up to 128 bytes. 4 KiB covers the other fields and their
// names. The extensions encode the hello with JSON.stringify, which leaves
// these characters unescaped.
const maxHello = MaxSessions*(96*utf8.UTFMax+3) + 128 + 4<<10

// checkHello validates the extension's hello against its Origin. Extensions
// without a browser field are Chrome extensions from before Firefox support.
var extensionRelease = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$`)
var sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (s *Server) handleFiltersUpdate(w http.ResponseWriter, r *http.Request) {
	if s.UpdateFilters == nil {
		jsonOut(w, 501, map[string]any{"error": Fault{"unsupported", "filters update is unavailable"}})
		return
	}
	const maxBody = 65 << 20
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", err.Error()}})
		return
	}
	var path string
	var raw []byte
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/octet-stream") {
		raw = body
	} else if len(bytes.TrimSpace(body)) > 0 {
		var req struct {
			Path string `json:"path"`
		}
		d := json.NewDecoder(bytes.NewReader(body))
		d.DisallowUnknownFields()
		if err := d.Decode(&req); err != nil {
			jsonOut(w, 400, Reply{Error: &Fault{"invalid_request", err.Error()}})
			return
		}
		if req.Path != "" && !filepath.IsAbs(req.Path) {
			jsonOut(w, 400, Reply{Error: &Fault{"invalid_args", "filters path must be absolute"}})
			return
		}
		path = req.Path
	}
	report, err := s.UpdateFilters(r.Context(), path, raw)
	if err != nil {
		replyError(w, "", &Fault{"filters_update_failed", err.Error()})
		return
	}
	jsonOut(w, 200, report)
}

func checkHello(hello Packet, browser string) string {
	claimed := hello.Browser
	if claimed == "" {
		claimed = Chrome
	}
	if claimed != browser {
		return "hello browser does not match the extension origin"
	}
	if len(hello.BrowserVersion) > 128 {
		return "hello browserVersion exceeds 128 bytes"
	}
	if hello.ExtensionVersion != "" && !extensionRelease.MatchString(hello.ExtensionVersion) {
		return "invalid extensionVersion"
	}
	if hello.FiltersSHA256 != "" && !sha256Pattern.MatchString(hello.FiltersSHA256) {
		return "invalid filtersSha256"
	}
	if len(hello.Sessions) > MaxSessions {
		return "hello lists more than 128 sessions"
	}
	for _, name := range hello.Sessions {
		if !validSession(name) {
			return "hello lists an invalid session name"
		}
	}
	return ""
}

// Reject unusable explicit destinations before asking Chrome to render. The
// final hard link still provides atomic protection if another writer wins later.
func artifactPath(raw json.RawMessage) (string, error) {
	var args struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(raw, &args); err != nil {
		return "", &Fault{"invalid_args", "artifact path: " + err.Error()}
	}
	if args.Path != "" {
		if !filepath.IsAbs(args.Path) {
			return "", &Fault{"invalid_args", "artifact path must be absolute"}
		}
		if _, err := os.Lstat(args.Path); err == nil {
			return "", &Fault{"invalid_args", "artifact path already exists; choose a new path"}
		} else if !os.IsNotExist(err) {
			return "", &Fault{"invalid_args", "inspect artifact destination: " + err.Error()}
		}
	}
	return args.Path, nil
}

// saveArtifact writes the artifact of cmd, which browser returned.
func (s *Server) saveArtifact(ctx context.Context, browser string, cmd Command, result json.RawMessage) (json.RawMessage, error) {
	var artifact struct {
		Data      string `json:"data"`
		Stream    string `json:"stream"`
		Format    string `json:"format"`
		MIME      string `json:"mimeType"`
		PageTitle string `json:"pageTitle"`
	}
	if err := json.Unmarshal(result, &artifact); err != nil {
		return nil, err
	}
	if artifact.Stream != "" {
		defer func() {
			cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			raw, _ := json.Marshal(map[string]string{"handle": artifact.Stream})
			_, _ = s.Hub.Cleanup(cleanup, browser, Command{Action: "artifact_close", Session: cmd.Session, Args: raw})
		}()
	}
	target, err := artifactPath(cmd.Args)
	if err != nil {
		return nil, err
	}
	// Failures at a path that the caller chose are invalid_args; failures in
	// the daemon's own artifacts directory stay internal.
	chosen := target != ""
	ext := ".png"
	if artifact.Format == "jpeg" {
		ext = ".jpg"
	}
	if cmd.Action == "save_as_pdf" {
		ext = ".pdf"
	}
	if !chosen {
		dir := filepath.Join(s.Config.Dir, "artifacts")
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		target = filepath.Join(dir, NewID()+ext)
	} else if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		return nil, &Fault{"invalid_args", "create the directory of the artifact path: " + err.Error()}
	}
	f, err := os.CreateTemp(filepath.Dir(target), ".omw-*")
	if err != nil {
		if chosen {
			return nil, &Fault{"invalid_args", "create a file in the directory of the artifact path: " + err.Error()}
		}
		return nil, err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	out := &artifactWriter{w: f}
	if artifact.Stream != "" {
		for {
			raw, _ := json.Marshal(map[string]string{"handle": artifact.Stream})
			r, err := s.Hub.CallResolved(ctx, browser, Command{Action: "artifact_read", Session: cmd.Session, Browser: cmd.Browser, Args: raw})
			if err != nil {
				return nil, err
			}
			var chunk struct {
				Data   string `json:"data"`
				EOF    bool   `json:"eof"`
				Base64 bool   `json:"base64Encoded"`
			}
			if err = json.Unmarshal(r, &chunk); err != nil {
				return nil, err
			}
			data := io.Reader(strings.NewReader(chunk.Data))
			if chunk.Base64 {
				data = base64.NewDecoder(base64.StdEncoding, data)
			}
			if err = out.write(data); err != nil {
				return nil, err
			}
			if chunk.EOF {
				break
			}
		}
	} else if err = out.write(base64.NewDecoder(base64.StdEncoding, strings.NewReader(artifact.Data))); err != nil {
		return nil, err
	}
	if out.total == 0 {
		return nil, fmt.Errorf("empty artifact")
	}
	if err = f.Sync(); err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	// Link refuses to overwrite an existing file; the temporary file and the
	// target share a directory, so they share a file system.
	if err = os.Link(f.Name(), target); err != nil {
		if chosen {
			return nil, linkFault(target, err)
		}
		return nil, fmt.Errorf("save artifact: %w", err)
	}
	return json.Marshal(map[string]any{"path": target, "sizeBytes": out.total, "mimeType": artifact.MIME, "pageTitle": artifact.PageTitle})
}

// artifactWriter writes the bytes of one artifact and fails with
// result_too_large once they exceed MaxArtifact.
type artifactWriter struct {
	w     io.Writer
	total int64
}

func (a *artifactWriter) write(data io.Reader) error {
	n, err := io.Copy(a.w, io.LimitReader(data, MaxArtifact-a.total+1))
	a.total += n
	if a.total > MaxArtifact {
		return &Fault{"result_too_large", "the artifact exceeds 100 MiB; capture a smaller area or fewer pages"}
	}
	return err
}

// linkFault describes a failed link of a finished artifact to the path that
// the caller chose: the path appeared after it was checked, or its file system
// has no hard links (one of noHardLinks).
func linkFault(target string, err error) error {
	switch {
	case errors.Is(err, os.ErrExist):
		return &Fault{"invalid_args", "artifact path already exists; choose a new path"}
	case slices.ContainsFunc(noHardLinks, func(errno syscall.Errno) bool { return errors.Is(err, errno) }):
		return &Fault{"invalid_args", fmt.Sprintf("the file system of %s has no hard links, which the daemon needs to save without overwriting; choose a path on another file system (%v)", filepath.Dir(target), err)}
	}
	return fmt.Errorf("save artifact: %w", err)
}

func ParseCDP(endpoint string) (*url.URL, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "ws" && u.Scheme != "wss" {
		return nil, fmt.Errorf("native CDP requires an explicit ws:// or wss:// browser endpoint")
	}
	if u.Host == "" || u.User != nil {
		return nil, fmt.Errorf("invalid native CDP endpoint")
	}
	return u, nil
}
