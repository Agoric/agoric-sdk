package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"
)

const (
	// goleveldb's default of 2 MiB per table makes millions of files for an
	// archive, and it slows down as the number of tables grows.
	tableSize = 64 * opt.MiB
	batchSize = 4 * opt.MiB
	// partialSuffix marks a destination that is incomplete or not checked yet.
	partialSuffix = ".partial"
)

type copyOptions struct {
	skip        []string // stores to leave out
	latest      []string // stores to only keep the latest height of
	dropOrphans bool     // leave out what orphanRange describes
	blockstore  string   // optional path, to check commit infos
}

type copiedRange struct {
	keyRange
	*digest
	// latest is how many entries the store has if only its latest height was
	// kept, in which case there is no digest to compare.
	latest int64
}

// copyDB copies every key of src to a new DB at dst, except for the stores to
// skip. For stores in latest, it only keeps the latest height. It then reads back dst and compares it to what was read from src.
// Orphan records are left out if dropOrphans is set.
// The result only appears at dst once it passed all checks.
func copyDB(out io.Writer, src, dst string, opts copyOptions) error {
	partial := dst + partialSuffix
	for _, p := range []string{dst, partial} {
		if _, err := os.Lstat(p); err == nil {
			return fmt.Errorf("%s already exists", p)
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}

	source, err := openReadOnly(src)
	if err != nil {
		return err
	}
	defer source.Close()
	ranges, err := findRanges(source)
	if err != nil {
		return err
	}

	// A skip list means unknown stores are kept. Reject names that match
	// nothing, since a typo would otherwise silently keep the store.
	var found []string
	for _, r := range ranges {
		if r.Store != "" {
			found = append(found, r.Store)
		}
	}
	fmt.Fprintf(out, "stores found: %s\n", strings.Join(found, " "))
	for _, name := range slices.Concat(opts.skip, opts.latest) {
		if !slices.Contains(found, name) {
			return fmt.Errorf("store not found: %q", name)
		}
	}
	for _, name := range opts.latest {
		if slices.Contains(opts.skip, name) {
			return fmt.Errorf("cannot both skip and keep %q", name)
		}
	}

	copied, err := writeCopy(out, source, partial, ranges, opts)
	if err != nil {
		return fmt.Errorf("copying: %s", err)
	}

	fmt.Fprintln(out, "checking the copy")
	dest, err := openReadOnly(partial)
	if err != nil {
		return err
	}
	defer dest.Close()
	if err := checkDB(out, dest, ranges, copied, opts.skip, opts.blockstore); err != nil {
		return fmt.Errorf("checking %s: %s", partial, err)
	}
	if err := dest.Close(); err != nil {
		return err
	}
	return os.Rename(partial, dst)
}

func writeCopy(out io.Writer, source *leveldb.DB, path string, ranges []keyRange, opts copyOptions) (copied []copiedRange, err error) {
	dest, err := leveldb.OpenFile(path, &opt.Options{
		ErrorIfExist:        true,
		Strict:              opt.StrictAll,
		WriteBuffer:         tableSize,
		CompactionTableSize: tableSize,
	})
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, dest.Close()) }()

	// Read and write at the same time, recycling the batches.
	full := make(chan *leveldb.Batch, 4)
	empty := make(chan *leveldb.Batch, cap(full)+2)
	for range cap(empty) {
		empty <- leveldb.MakeBatch(batchSize + batchSize/4)
	}
	written := make(chan error, 1)
	go func() {
		var failed error
		for b := range full {
			if failed == nil {
				failed = dest.Write(b, nil)
			}
			b.Reset()
			empty <- b
		}
		if failed == nil {
			// Flush the journal to disk.
			last := new(leveldb.Batch)
			failed = dest.Write(last, &opt.WriteOptions{Sync: true})
		}
		written <- failed
	}()

	readErr := func() error {
		defer close(full)
		batch := <-empty
		size := 0
		for _, r := range ranges {
			c := copiedRange{keyRange: r, digest: newDigest()}
			if r.Store != "" && (slices.Contains(opts.skip, r.Store) || slices.Contains(opts.latest, r.Store)) {
				if slices.Contains(opts.skip, r.Store) {
					fmt.Fprintf(out, "%-24s skipped\n", r.label())
				}
				copied = append(copied, c)
				continue
			}
			parts := []util.Range{r.Range}
			if r.Store != "" && opts.dropOrphans {
				// Not even reading them saves a lot of time on an archive.
				orphans := orphanRange(r.Store)
				parts = []util.Range{{Start: r.Start, Limit: orphans.Start}, {Start: orphans.Limit, Limit: r.Limit}}
			}
			for _, part := range parts {
				it := source.NewIterator(&part, &opt.ReadOptions{DontFillCache: true})
				for it.Next() {
					k, v := it.Key(), it.Value()
					c.add(k, v)
					batch.Put(k, v)
					size += len(k) + len(v)
					if size >= batchSize {
						full <- batch
						batch, size = <-empty, 0
					}
				}
				it.Release()
				if err := it.Error(); err != nil {
					return fmt.Errorf("reading %s: %s", r.label(), err)
				}
			}
			if r.Store != "" || c.Entries > 0 {
				fmt.Fprintf(out, "%-24s copied %d entries, %d bytes\n", r.label(), c.Entries, c.Bytes)
			}
			copied = append(copied, c)
		}
		full <- batch
		return nil
	}()
	if err := errors.Join(readErr, <-written); err != nil {
		return nil, err
	}

	for i, c := range copied {
		if c.Store == "" || !slices.Contains(opts.latest, c.Store) {
			continue
		}
		n, err := copyLatest(source, dest, c.Store)
		if err != nil {
			return nil, fmt.Errorf("%s: %s", c.Store, err)
		}
		fmt.Fprintf(out, "%-24s kept the latest height only, %d entries\n", c.Store, n)
		copied[i].latest = n
	}
	return copied, nil
}
