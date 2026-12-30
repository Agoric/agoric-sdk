package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/iterator"
	"github.com/syndtr/goleveldb/leveldb/journal"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/storage"
	tablepkg "github.com/syndtr/goleveldb/leveldb/table"
	"github.com/syndtr/goleveldb/leveldb/util"
)

// checkChanged compares the entries to keep between a DB and one that shares
// most of its files. An entry can only differ if its key is in a table that is
// not in both, or not at the same level, or in a journal. So this finds any
// difference without reading the tables that both have. It returns how many
// entries it compared.
//
// This only relies on the manifests, not on how the files were selected.
func checkChanged(srcDir, dstDir string, src, dst *leveldb.DB, keep []util.Range) (int64, error) {
	before, err := readManifest(srcDir)
	if err != nil {
		return 0, err
	}
	after, err := readManifest(dstDir)
	if err != nil {
		return 0, err
	}
	if after.seq < before.seq {
		// goleveldb would ignore entries that are newer than this.
		return 0, fmt.Errorf("sequence number went from %d to %d", before.seq, after.seq)
	}

	var compared atomic.Int64
	compare := func(key []byte) error {
		if !slices.ContainsFunc(keep, func(r util.Range) bool {
			return bytes.Compare(key, r.Start) >= 0 && (r.Limit == nil || bytes.Compare(key, r.Limit) < 0)
		}) {
			return nil
		}
		want, wantErr := src.Get(key, nil)
		got, gotErr := dst.Get(key, nil)
		for _, err := range []error{wantErr, gotErr} {
			if err != nil && !errors.Is(err, leveldb.ErrNotFound) {
				return err
			}
		}
		if (wantErr == nil) != (gotErr == nil) || !bytes.Equal(want, got) {
			return fmt.Errorf("entry %q differs from the original", key)
		}
		compared.Add(1)
		return nil
	}

	var work []func() error
	for _, x := range []struct {
		dir       string
		is, other *manifest
	}{{srcDir, before, after}, {dstDir, after, before}} {
		for num, t := range x.is.tables {
			if o, found := x.other.tables[num]; found && o.level == t.level && o.size == t.size {
				continue
			}
			first, last := userKey(t.first), userKey(t.last)
			if slices.ContainsFunc(keep, func(r util.Range) bool {
				return (r.Limit == nil || bytes.Compare(first, r.Limit) < 0) && bytes.Compare(last, r.Start) >= 0
			}) {
				work = append(work, func() error { return eachTableKey(x.dir, t, compare) })
			}
		}
		work = append(work, func() error { return eachJournalKey(x.dir, x.is, compare) })
	}

	todo := make(chan func() error)
	errs := make([]error, runtime.GOMAXPROCS(0))
	var wg sync.WaitGroup
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for f := range todo {
				if errs[i] == nil {
					errs[i] = f()
				}
			}
		}()
	}
	for _, f := range work {
		todo <- f
	}
	close(todo)
	wg.Wait()
	return compared.Load(), errors.Join(errs...)
}

// eachTableKey calls f for each key in a table, whether it is current or not.
func eachTableKey(dir string, t table, f func(key []byte) error) error {
	path, err := tablePath(dir, t.num)
	if err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	fd := storage.FileDesc{Type: storage.TypeTable, Num: int64(t.num)}
	r, err := tablepkg.NewReader(file, int64(t.size), fd, nil, nil, &opt.Options{Strict: opt.StrictAll})
	if err != nil {
		return err
	}
	defer r.Release()
	it := r.NewIterator(nil, nil)
	defer it.Release()
	if err := eachUserKey(it, f); err != nil {
		return fmt.Errorf("%s: %s", path, err)
	}
	return nil
}

func eachUserKey(it iterator.Iterator, f func(key []byte) error) error {
	var last []byte
	for first := true; it.Next(); first = false {
		if len(it.Key()) < internalKeySuffix {
			return fmt.Errorf("invalid internal key %x", it.Key())
		}
		key := userKey(it.Key())
		if !first && bytes.Equal(key, last) {
			continue // another value of the same entry
		}
		last = append(last[:0], key...)
		if err := f(last); err != nil {
			return err
		}
	}
	return it.Error()
}

// Each journal record starts with a sequence number and a count, which are not
// part of what goleveldb considers the batch.
const journalHeaderSize = 8 + 4

// eachJournalKey calls f for each key in the journals that a DB still needs.
func eachJournalKey(dir string, m *manifest, f func(key []byte) error) error {
	paths, err := m.journals(dir)
	if err != nil {
		return err
	}
	for _, path := range paths {
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		records := journal.NewReader(bytes.NewReader(content), nil, true, true)
		for {
			r, err := records.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			var data []byte
			if err == nil {
				data, err = io.ReadAll(r)
			}
			if err == nil && len(data) < journalHeaderSize {
				err = errors.New("truncated record")
			}
			var batch leveldb.Batch
			if err == nil {
				err = batch.Load(data[journalHeaderSize:])
			}
			keys := journalKeys{f: f}
			if err == nil {
				err = errors.Join(batch.Replay(&keys), keys.err)
			}
			if err != nil {
				return fmt.Errorf("%s: %s", path, err)
			}
		}
	}
	return nil
}

type journalKeys struct {
	f   func(key []byte) error
	err error
}

func (j *journalKeys) Put(key, _ []byte) { j.Delete(key) }
func (j *journalKeys) Delete(key []byte) {
	if j.err == nil {
		j.err = j.f(key)
	}
}
