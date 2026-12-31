package main

import (
	"bytes"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestMeter(t *testing.T) {
	var out bytes.Buffer
	m := startMeter(&out, time.Millisecond, "reading", 5)
	m.done.Add(3)
	time.Sleep(100 * time.Millisecond)
	m.finish()
	require.Contains(t, out.String(), "reading: 3 of 5 parts\n")
	n := out.Len()
	time.Sleep(20 * time.Millisecond)
	require.Equal(t, n, out.Len(), "still printing")
}
