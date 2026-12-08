package transcode

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestMain turns the test binary itself into a fake ffmpeg/ffprobe when the
// manager re-executes it via Caps.FFmpeg/Caps.FFprobe. This keeps the
// session-supersession tests cross-platform: unlike the shell-script fakes in
// manager_test.go, the fake encoder is a real long-lived process that
// EnsureSession starts and stop() kills, so process reaping and directory
// removal on Windows open-file semantics are exercised for real.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		args := strings.Join(os.Args[1:], "\x00")
		if strings.Contains(args, "-show_streams") {
			runFakeProbeTool()
			os.Exit(0)
		}
		if strings.Contains(args, "hls_segment_filename") {
			runFakeFFmpegTool()
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

// runFakeProbeTool answers ffprobe with a fixed 5.1 AAC/h264 media info and
// appends one line to the call counter the test points at via
// TESS_FAKE_CALLS.
func runFakeProbeTool() {
	if calls := os.Getenv("TESS_FAKE_CALLS"); calls != "" {
		if f, err := os.OpenFile(calls, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			fmt.Fprintln(f, "x")
			f.Close()
		}
	}
	out := os.Getenv("TESS_FAKE_PROBE_JSON")
	if out == "" {
		out = `{"streams":[{"codec_type":"video","codec_name":"h264"},` +
			`{"codec_type":"audio","codec_name":"aac","channels":6}],` +
			`"format":{"duration":"12.0"}}`
	}
	fmt.Print(out)
}

// runFakeFFmpegTool writes a ready HLS manifest + first segment next to the
// output playlist argument (the last argument buildArgs appends) and then
// stays alive until the manager cancels and kills it.
func runFakeFFmpegTool() {
	playlist := os.Args[len(os.Args)-1]
	dir := filepath.Dir(playlist)
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(filepath.Join(dir, "seg00000.ts"), []byte("fake-segment"), 0o644)
	_ = os.WriteFile(playlist, []byte("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.000,\nseg00000.ts\n"), 0o644)
	// Park on a timer-backed sleep rather than an empty select: an empty
	// select makes the re-execed test binary's runtime declare all-goroutines
	// deadlocked and exit 2. The Manager kills this process via context
	// cancellation when the session is superseded/reaped/closed.
	for {
		time.Sleep(time.Hour)
	}
}

// newSwitchTestManager builds a Manager whose ffmpeg/ffprobe are the test
// binary re-executed in fake mode. mode is a pointer-like closure the test
// mutates between switches.
func newSwitchTestManager(t *testing.T, mode *string, calls string) *Manager {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TESS_FAKE_CALLS", calls)
	t.Setenv("TESS_FAKE_PROBE_JSON",
		`{"streams":[{"codec_type":"video","codec_name":"h264"},`+
			`{"codec_type":"audio","codec_name":"aac","channels":6}],`+
			`"format":{"duration":"12.0"}}`)
	workDir := filepath.Join(t.TempDir(), "work")
	m, err := NewManager(&Caps{FFmpeg: exe, FFprobe: exe}, workDir,
		func(s Source) string { return "fake-input://" + s.key() },
		func() string { return *mode })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s: %s", timeout, msg)
}

func countCallLines(t *testing.T, calls string) int {
	t.Helper()
	b, err := os.ReadFile(calls)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(b), "x")
}

// Switching the surround policy and replaying the same source must mint a new
// policy session, stop+remove the old one immediately, leave exactly one
// session/directory for the source, and never rerun ffprobe.
func TestSwitchingSurroundSupersedesOldSession(t *testing.T) {
	mode := SurroundOff
	calls := filepath.Join(t.TempDir(), "ffprobe-calls")
	m := newSwitchTestManager(t, &mode, calls)
	src := SMBSource("", "Movies/movie.mkv")
	key := src.key()
	ctx := context.Background()

	s1, err := m.EnsureSession(ctx, src)
	if err != nil {
		t.Fatalf("first play: %v", err)
	}
	if s1.Plan.CopyAudio != true || s1.Plan.AudioEnc != "" {
		t.Fatalf("off policy for 5.1 AAC should copy audio, got copy=%v enc=%q (%s)",
			s1.Plan.CopyAudio, s1.Plan.AudioEnc, s1.Plan.Reason)
	}
	if got := m.sourceCur[key]; got != s1.ID {
		t.Fatalf("source index = %q, want %q", got, s1.ID)
	}
	dir1 := s1.Dir
	if !fileExists(filepath.Join(dir1, "seg00000.ts")) {
		t.Fatalf("first session did not produce a segment in %s", dir1)
	}
	if n := countCallLines(t, calls); n != 1 {
		t.Fatalf("initial play ran ffprobe %d times, want 1", n)
	}

	// Switch off -> AC-3 and replay the same file.
	mode = SurroundAC3
	s2, err := m.EnsureSession(ctx, src)
	if err != nil {
		t.Fatalf("ac3 play after switch: %v", err)
	}
	if s2.ID == s1.ID {
		t.Fatal("policy switch must produce a new session id")
	}
	if s2.Plan.AudioEnc != SurroundAC3 || s2.Plan.CopyAudio {
		t.Fatalf("ac3 policy plan wrong: copy=%v enc=%q (%s)",
			s2.Plan.CopyAudio, s2.Plan.AudioEnc, s2.Plan.Reason)
	}
	if _, ok := m.Session(s1.ID); ok {
		t.Fatal("old off-policy session still registered after switch")
	}
	if _, ok := m.Session(s2.ID); !ok {
		t.Fatal("new ac3 session not registered")
	}
	if got := m.sourceCur[key]; got != s2.ID {
		t.Fatalf("source index = %q, want new id %q", got, s2.ID)
	}
	waitFor(t, 3*time.Second, func() bool { return s1.isDone() }, "old ffmpeg to exit after supersede")
	waitFor(t, 3*time.Second, func() bool { return !fileExists(dir1) }, "old session dir removed after supersede")
	if s1.cmd != nil && s1.cmd.ProcessState == nil {
		t.Fatal("old ffmpeg process was not waited/reaped")
	}
	if n := countCallLines(t, calls); n != 1 {
		t.Fatalf("policy switch + replay reran ffprobe: %d calls, want 1 (cache must survive switch)", n)
	}

	// Switch AC-3 -> E-AC-3 and replay again; the ac3 session must be reaped.
	mode = SurroundEAC3
	s3, err := m.EnsureSession(ctx, src)
	if err != nil {
		t.Fatalf("eac3 play after switch: %v", err)
	}
	if s3.ID == s2.ID || s3.ID == s1.ID {
		t.Fatal("each policy must mint a distinct session id")
	}
	if s3.Plan.AudioEnc != SurroundEAC3 {
		t.Fatalf("eac3 policy plan wrong: enc=%q (%s)", s3.Plan.AudioEnc, s3.Plan.Reason)
	}
	dir2 := s2.Dir
	waitFor(t, 3*time.Second, func() bool { return s2.isDone() }, "ac3 ffmpeg to exit after second switch")
	waitFor(t, 3*time.Second, func() bool { return !fileExists(dir2) }, "ac3 session dir removed")

	m.mu.Lock()
	nSessions := len(m.sessions)
	m.mu.Unlock()
	if nSessions != 1 {
		t.Fatalf("live sessions for one source = %d, want exactly 1", nSessions)
	}
	entries, err := os.ReadDir(m.workDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("work dir contains %d session dirs %v, want only the current one", len(entries), names)
	}

	// Further Probe calls (the TV probes before playing) keep using the cache.
	for i := 0; i < 3; i++ {
		if _, _, err := m.Probe(ctx, src); err != nil {
			t.Fatal(err)
		}
	}
	if n := countCallLines(t, calls); n != 1 {
		t.Fatalf("probe calls grew to %d with repeated plays/probes, want 1 within TTL", n)
	}

	// After the TTL elapses the same source is probed again.
	realNow := nowFn
	defer func() { nowFn = realNow }()
	nowFn = func() time.Time { return realNow().Add(probeTTL + time.Second) }
	if _, _, err := m.Probe(ctx, src); err != nil {
		t.Fatal(err)
	}
	if n := countCallLines(t, calls); n != 2 {
		t.Fatalf("after TTL expiry ffprobe ran %d times, want 2", n)
	}
}

// Replacing the session for one file must not stop or remove the session of
// another file that is still being watched.
func TestSwitchingOneSourceKeepsOtherSource(t *testing.T) {
	mode := SurroundOff
	calls := filepath.Join(t.TempDir(), "ffprobe-calls")
	m := newSwitchTestManager(t, &mode, calls)
	ctx := context.Background()

	a := SMBSource("", "Movies/a.mkv")
	b := SMBSource("", "Movies/b.mkv")

	sA, err := m.EnsureSession(ctx, a)
	if err != nil {
		t.Fatalf("play A: %v", err)
	}
	sB, err := m.EnsureSession(ctx, b)
	if err != nil {
		t.Fatalf("play B: %v", err)
	}
	dirB := sB.Dir

	// Switch policy and replay A only.
	mode = SurroundAC3
	sA2, err := m.EnsureSession(ctx, a)
	if err != nil {
		t.Fatalf("replay A after switch: %v", err)
	}
	if sA2.ID == sA.ID {
		t.Fatal("A should get a new policy session")
	}

	if got, ok := m.Session(sB.ID); !ok || got != sB {
		t.Fatal("other file B's session was removed by A's policy switch")
	}
	waitFor(t, 2*time.Second, func() bool { return !sB.isDone() }, "B's encoder must keep running")
	if !fileExists(filepath.Join(dirB, "seg00000.ts")) {
		t.Fatal("B's segment directory was touched by A's replacement")
	}
	if m.sourceCur[b.key()] != sB.ID {
		t.Fatal("source index for B changed")
	}

	// Closing the manager reclaims every remaining session.
	m.Close()
	waitFor(t, 3*time.Second, func() bool { return sB.isDone() }, "B's encoder to stop on Close")
	waitFor(t, 3*time.Second, func() bool { return !fileExists(dirB) }, "B's dir removed on Close")
	if !sA2.isDone() {
		waitFor(t, 3*time.Second, func() bool { return sA2.isDone() }, "A2's encoder to stop on Close")
	}
}

// The idle sweep detaches and stops an idle session and clears its source
// index, returning the work directory to baseline.
func TestReapOnceClearsIdleSession(t *testing.T) {
	mode := SurroundOff
	calls := filepath.Join(t.TempDir(), "ffprobe-calls")
	m := newSwitchTestManager(t, &mode, calls)
	src := SMBSource("", "Movies/idle.mkv")
	s, err := m.EnsureSession(context.Background(), src)
	if err != nil {
		t.Fatal(err)
	}
	dir := s.Dir

	realNow := nowFn
	nowFn = func() time.Time { return realNow().Add(idleTimeout + time.Second) }
	defer func() { nowFn = realNow }()

	m.reapOnce(nowFn())
	if _, ok := m.Session(s.ID); ok {
		t.Fatal("idle session still in map after reap")
	}
	if m.sourceCur[src.key()] != "" {
		t.Fatal("source index not cleared after reap")
	}
	waitFor(t, 3*time.Second, func() bool { return !fileExists(dir) }, "idle session dir removed by reap")
}
