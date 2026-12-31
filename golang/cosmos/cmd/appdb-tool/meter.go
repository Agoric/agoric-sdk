package main

import (
	"fmt"
	"io"
	"sync/atomic"
	"time"
)

// A meter counts how many ranges have been read.
type meter struct {
	done  atomic.Int64
	stop  chan struct{}
	ended chan struct{}
}

// startMeter prints progress at every interval until finish is called. Nothing
// else may write to out in the meantime.
func startMeter(out io.Writer, interval time.Duration, what string, total int) *meter {
	m := &meter{stop: make(chan struct{}), ended: make(chan struct{})}
	go func() {
		defer close(m.ended)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-m.stop:
				return
			case <-ticker.C:
				fmt.Fprintf(out, "%s: %d of %d parts\n", what, m.done.Load(), total)
			}
		}
	}()
	return m
}

func (m *meter) finish() {
	close(m.stop)
	<-m.ended
}
