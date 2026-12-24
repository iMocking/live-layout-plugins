package source

import (
	"sync"
	"testing"
	"time"

	"github.com/iMocking/live-layout-plugins/internal/contract"
)

// 这一族用例锁的是桩源与定时器线程的交错（DEC-90 的单文件形态把它第一次暴露出来）：
// RealScheduler 用 time.AfterFunc 投递，回调与 Start 的登记循环、与其它回调彼此都可能并发，
// 而源的全部簿记原本是按「同一枚事件循环」写的——TS 里这个前提天然成立，Go 里不成立。
//
// 本机 `-race` 不可用（要 cgo，而交叉发布链必须 CGO_ENABLED=0），所以交错靠**构造**复现，
// 不靠运气：前两臂是确定性的，第三臂只是概率补强。

// inlineScheduler 在 SetTimeout 返回之前就把回调同步跑完——「定时器比登记先跑」的最省形态。
type inlineScheduler struct{ next int }

func (s *inlineScheduler) SetTimeout(fn func(), ms float64) int {
	s.next++
	fn()
	return s.next
}

func (s *inlineScheduler) ClearTimeout(int) {}

// TestStepFiringBeforeRegistrationLeavesNoPhantomTimer 打的是 handle 闭包竞态：
// 回调若在 `s.timers[handle] = true` 之前跑完，它删的是一枚还没登记的（0 号）键，
// 登记随后照样把真句柄写进表里 ⇒ 幽灵驻留。表现是 PendingSteps 虚高、收尾时 ClearTimeout 打空，
// 而「还有多少步没走」正是关播倒计时与 /status 的读数面。
func TestStepFiringBeforeRegistrationLeavesNoPhantomTimer(t *testing.T) {
	gift := 5000.0
	tl := BuildStubTimeline(7, gift)
	events := 0
	for _, step := range tl.Steps {
		if step.Kind != "status" {
			events++
		}
	}
	if events == 0 {
		t.Fatal("时间线里没有事件步，这条用例是空转")
	}

	src := NewStubSource(StubSourceOptions{GiftCoin: &gift, Scheduler: &inlineScheduler{}})
	envelopes := 0
	src.OnEvent(func(*contract.Object) { envelopes++ })
	src.Start(Context{Seed: 7, Now: func() float64 { return 1780000000000 }})

	if got := src.PendingSteps(); got != 0 {
		t.Errorf("全部步骤都已投递，PendingSteps 仍是 %d（幽灵句柄没归零）", got)
	}
	if got := src.Seq(); got != events {
		t.Errorf("源内序号 %d，应为事件步数 %d", got, events)
	}
	if envelopes != events {
		t.Errorf("派发 %d 条，应为 %d", envelopes, events)
	}
	if got := src.SkippedSteps(); got != 0 {
		t.Errorf("在播态不该有跳步，实得 %d", got)
	}

	// 对照臂：同一个断言在「没人投递」的调度器上必须报非零，否则上面那条 0 是恒真的。
	manual := NewStubSource(StubSourceOptions{GiftCoin: &gift, Scheduler: NewManual()})
	manual.Start(Context{Seed: 7, Now: func() float64 { return 1780000000000 }})
	if manual.PendingSteps() == 0 {
		t.Error("对照臂失效：Manual 调度器下一次都没投递，PendingSteps 却已经是 0")
	}
	if manual.Seq() != 0 {
		t.Error("对照臂失效：未投递却有序号推进")
	}
}

// TestFlushDoesNotReplayStepsTheSchedulerAlreadyRan 锁的是 Flush 与 consumed 的配对：
// 排程已把步骤跑完时，Flush 必须一步都不重放（重放 = 双份事件进 hub 与落库）。
//
// 这条不是本次加锁的红证：inline 调度下重放在修复前也复现不出来（切片在 consumed 已推完之后
// 才取），所以它的定位是**行为不变锁**，修复前后都应绿；红证是上面那条幽灵句柄与下面的概率臂。
func TestFlushDoesNotReplayStepsTheSchedulerAlreadyRan(t *testing.T) {
	gift := 5000.0
	tl := BuildStubTimeline(11, gift)
	src := NewStubSource(StubSourceOptions{GiftCoin: &gift, Scheduler: &inlineScheduler{}})
	envelopes := 0
	src.OnEvent(func(*contract.Object) { envelopes++ })
	src.Start(Context{Seed: 11, Now: func() float64 { return 1780000000000 }})
	// schedule 已把全部步骤跑完（inline），Flush 必须一步都不重放。
	if ran := src.Flush(); ran != 0 {
		t.Errorf("已跑完的场次 Flush 又跑了 %d 步", ran)
	}
	events := 0
	for _, step := range tl.Steps {
		if step.Kind != "status" {
			events++
		}
	}
	if envelopes != events {
		t.Errorf("事件总数 %d，应为 %d（重复派发）", envelopes, events)
	}
	if got := len(src.Emissions()); got != events {
		t.Errorf("Emissions %d 条，应为 %d", got, events)
	}
}

// TestConcurrentStartFlushStopNeverTears 是概率臂：paceScale=0 让所有步骤同刻到期，
// 登记循环与多枚回调线程同时命中同一份簿记。修复前实测第 0 轮就红（「序号 1 与投影 0 不配对」，
// 即 seq 已推进而 emitted 尚未落）；同一形制在生产路径上的更坏结局是
// `fatal error: concurrent map writes`——那是 runtime throw，recover 拦不住。
//
// 本机 -race 不可用（见文件头），所以这条按「红过一次的读数」记账，不当唯一依据：
// 确定性证据是上面的幽灵句柄臂。
func TestConcurrentStartFlushStopNeverTears(t *testing.T) {
	gift := 5000.0
	pace := 0.0
	for round := 0; round < 40; round++ {
		src := NewStubSource(StubSourceOptions{GiftCoin: &gift, PaceScale: &pace, Scheduler: NewRealScheduler()})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				src.Start(Context{Seed: float64(round), Now: func() float64 { return 1780000000000 }})
				src.Stop()
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				src.Flush()
				src.Snapshot()
				src.PendingSteps()
				_ = src.LastStatus()
				src.Emissions()
			}
		}()
		joined := make(chan struct{})
		go func() { wg.Wait(); close(joined) }()
		select {
		case <-joined:
		case <-time.After(15 * time.Second):
			t.Fatalf("第 %d 轮两侧未在 15s 内汇合（死锁或活锁）", round)
		}
		// 只断「两侧都停手后簿记自洽」：序号与投影同源，跑过几步就配几步。
		// 不断「至少派发了一条」——这一轮可能全被 Stop 抢先跳步，那是合法结果而不是缺陷。
		if seq, emitted := src.Seq(), len(src.Emissions()); seq != emitted {
			t.Fatalf("第 %d 轮序号 %d 与投影 %d 不配对", round, seq, emitted)
		}
		if got := src.PendingSteps(); got < 0 {
			t.Fatalf("第 %d 轮剩余步数为负：%d", round, got)
		}
	}
}
