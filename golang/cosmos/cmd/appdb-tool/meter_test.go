package main

import (
	"fmt"
	"io"
	"math/rand"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/util"
)

func TestMeter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "application.db")
	random := rand.New(rand.NewSource(1))
	change(t, path, func(db *leveldb.DB) {
		value := make([]byte, 200)
		for i := range 10 * meterStride {
			random.Read(value) // so that it does not compress
			require.NoError(t, db.Put(fmt.Appendf(nil, "%sbank/%08d", storePrefix, i), value, nil))
		}
		require.NoError(t, db.CompactRange(util.Range{}))
	})
	db, err := openReadOnly(path)
	require.NoError(t, err)
	defer db.Close()
	ranges, err := findRanges(db)
	require.NoError(t, err)

	m, err := startMeter(io.Discard, db, "reading", ranges, func(r keyRange) []util.Range { return []util.Range{r.Range} })
	require.NoError(t, err)
	defer m.finish()
	line, err := m.line()
	require.NoError(t, err)
	require.Contains(t, line, "reading: 0% of ")

	seen := map[string]bool{}
	for i, r := range ranges {
		task := m.tasks[i]
		it := db.NewIterator(&r.Range, nil)
		for it.Next() {
			task.at(it.Key())
			if task.n == 5*meterStride {
				line, err := m.line()
				require.NoError(t, err)
				require.Regexp(t, `^reading: (4[5-9]|5[0-5])% of [0-9.]+ GB, not done: bank (4[5-9]|5[0-5])%$`, line)
				seen[r.Store] = true
			}
		}
		it.Release()
		require.NoError(t, it.Error())
		task.done.Store(true)
	}
	require.True(t, seen["bank"])
	line, err = m.line()
	require.NoError(t, err)
	require.Regexp(t, `^reading: 100% of [0-9.]+ GB$`, line)
}
