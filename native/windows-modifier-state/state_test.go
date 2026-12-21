package main

import (
	"testing"
	"time"
)

func TestCtrl(t *testing.T) {
	var state modifierState
	// Windows 可能同时报告通用 VK_CONTROL 和某一侧 Ctrl, 不能把别名当作组合键.
	for _, step := range []struct {
		ms   int64
		keys []uintptr
		want int
	}{
		{0, []uintptr{0x11, 0xA2}, 4},
		{600, []uintptr{0x11, 0xA2}, 4},
		{630, nil, 0},
		{700, []uintptr{0x41}, 256},
		{740, []uintptr{0x11, 0xA3}, 64},
		{800, []uintptr{0x11, 0xA3, 0x44}, 64 | 256},
		{820, nil, 0},
	} {
		got := state.sample(time.UnixMilli(step.ms), func(key uintptr) bool {
			for _, held := range step.keys {
				if key == held {
					return true
				}
			}
			return false
		})
		if got != step.want {
			t.Fatalf("%d ms, got %d, want %d", step.ms, got, step.want)
		}
	}
}
