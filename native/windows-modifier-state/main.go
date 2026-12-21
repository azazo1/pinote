//go:build windows

package main

import (
	"fmt"
	"io"
	"os"
	"syscall"
	"time"
)

var getAsyncKeyState = syscall.NewLazyDLL("user32.dll").NewProc("GetAsyncKeyState")

func down(key uintptr) bool {
	state, _, _ := getAsyncKeyState.Call(key)
	return state&0x8000 != 0
}

func main() {
	// 主进程异常退出时, 标准输入管道也会关闭.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}()
	start := time.Now()
	last := -1
	var keys modifierState
	for {
		now := time.Now()
		mask := keys.sample(now, down)
		if mask != last {
			if _, err := fmt.Fprintln(os.Stdout, mask, now.Sub(start).Milliseconds()); err != nil {
				return
			}
			last = mask
		}
		time.Sleep(10 * time.Millisecond)
	}
}
