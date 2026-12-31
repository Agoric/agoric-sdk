package main

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"time"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/util"
)

// How often to print progress, and after how many entries to take note of it.
const (
	meterInterval = time.Minute
	meterStride   = 1 << 12
)

// A meter tells how much of a DB has been read, by size on disk. The largest
// store determines how long that takes, so it also tells which are left.
type meter struct {
	db    *leveldb.DB
	what  string
	tasks []*meterTask
	stop  chan struct{}
	ended chan struct{}
}

// A meterTask is one range, which a single goroutine reads in order.
type meterTask struct {
	label string
	parts []util.Range // what will be read of it
	total int64
	n     int
	key   atomic.Pointer[[]byte] // roughly the last one that was read
	done  atomic.Bool
}

// startMeter prints progress until finish is called. Nothing else may write to
// out in the meantime. There is one task per range, in the same order.
func startMeter(out io.Writer, db *leveldb.DB, what string, ranges []keyRange, parts func(keyRange) []util.Range) (*meter, error) {
	m := &meter{db: db, what: what, stop: make(chan struct{}), ended: make(chan struct{})}
	for _, r := range ranges {
		t := &meterTask{label: r.label(), parts: parts(r)}
		var err error
		if t.total, err = sizeBefore(db, t.parts, nil); err != nil {
			return nil, err
		}
		m.tasks = append(m.tasks, t)
	}
	go func() {
		defer close(m.ended)
		ticker := time.NewTicker(meterInterval)
		defer ticker.Stop()
		for {
			select {
			case <-m.stop:
				return
			case <-ticker.C:
				// Failing to tell the progress is no reason to stop.
				if line, err := m.line(); err == nil {
					fmt.Fprintln(out, line)
				}
			}
		}
	}()
	return m, nil
}

func (m *meter) finish() {
	close(m.stop)
	<-m.ended
}

func (m *meter) line() (string, error) {
	var read, total int64
	var left []string
	for _, t := range m.tasks {
		size := t.total
		if !t.done.Load() {
			size = 0
			if key := t.key.Load(); key != nil {
				var err error
				if size, err = sizeBefore(m.db, t.parts, *key); err != nil {
					return "", err
				}
			}
			if t.total > 0 {
				left = append(left, fmt.Sprintf("%s %d%%", t.label, percent(size, t.total)))
			}
		}
		read += size
		total += t.total
	}
	line := fmt.Sprintf("%s: %d%% of %.1f GB", m.what, percent(read, total), float64(total)/1e9)
	if len(left) > 0 {
		line += ", not done: " + strings.Join(left, ", ")
	}
	return line, nil
}

func percent(n, total int64) int64 {
	if total == 0 {
		return 100
	}
	return n * 100 / total
}

// at notes that the entry with this key was read.
func (t *meterTask) at(key []byte) {
	if t.n++; t.n%meterStride == 0 {
		k := bytes.Clone(key)
		t.key.Store(&k)
	}
}

// sizeBefore returns the approximate size on disk of what the ranges have before
// a key, or of everything they have if it is nil.
func sizeBefore(db *leveldb.DB, ranges []util.Range, key []byte) (int64, error) {
	var before []util.Range
	for _, r := range ranges {
		if key != nil && bytes.Compare(r.Start, key) >= 0 {
			continue
		}
		if key != nil && (r.Limit == nil || bytes.Compare(key, r.Limit) < 0) {
			r.Limit = key
		}
		if r.Limit == nil {
			r.Limit = []byte{0xff, 0xff, 0xff, 0xff}
		}
		before = append(before, r)
	}
	sizes, err := db.SizeOf(before)
	if err != nil {
		return 0, err
	}
	return sizes.Sum(), nil
}
