package main

import "time"

type modifierState struct {
	modifiers  int
	checkUntil time.Time
}

func (s *modifierState) sample(now time.Time, down func(uintptr) bool) int {
	// 位序与 AVOIDANCE_MODIFIER_SIDES 对齐, 左右各为 Win, Alt, Ctrl, Shift.
	mask := 0
	for bit, key := range [...]uintptr{0x5B, 0xA4, 0xA2, 0xA0, 0x5C, 0xA5, 0xA3, 0xA1} {
		if down(key) {
			mask |= 1 << bit
		}
	}
	// 只在修饰键变化后的双击判定期检查组合键, 空闲时只查询 8 个修饰键.
	if mask != s.modifiers {
		s.modifiers = mask
		s.checkUntil = now.Add(320 * time.Millisecond)
	}
	if now.Before(s.checkUntil) && hasOtherKey(down) {
		mask |= 256
	}
	return mask
}

// 跳过鼠标, 修饰键及其不分左右的别名, 不保存或传出普通键的键值.
func hasOtherKey(down func(uintptr) bool) bool {
	for key := uintptr(8); key <= 0xFE; key++ {
		if (key >= 0x10 && key <= 0x12) || key == 0x5B || key == 0x5C || (key >= 0xA0 && key <= 0xA5) {
			continue
		}
		if down(key) {
			return true
		}
	}
	return false
}
