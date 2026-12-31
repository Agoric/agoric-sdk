package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/filter"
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
	// checkpointSize is how much to copy between checkpoints.
	checkpointSize = 4 * opt.GiB
)

// tableFilter is what cosmos-db uses. Tables written without it still work, but
// a node could not skip them when looking for a key that they do not have.
var tableFilter = filter.NewBloomFilter(10)

type copyOptions struct {
	skip        []string // stores to leave out
	latest      []string // stores to only keep the latest height of
	dropOrphans bool     // leave out what orphanRange describes
	blockstore  string   // optional path, to check commit infos

	// For tests: other values than checkpointSize, and a call after each one.
	checkpointSize int
	onCheckpoint   func() error
}

type copiedRange struct {
	keyRange
	*digest
	// latest is how many entries the store has if only its latest height was
	// kept, in which case there is no digest to compare.
	latest int64
}

// copyDB copies every key of src to a new DB at dst, except for the stores to
// skip. For stores in latest, it only keeps the latest height. It then reads
// back dst and compares it to what was read from src.
// Orphan records are left out if dropOrphans is set.
// The result only appears at dst once it passed all checks. Until then, doing
// the same copy again continues from the last checkpoint.
func copyDB(out io.Writer, src, dst string, opts copyOptions) error {
	partial := dst + partialSuffix
	if _, err := os.Lstat(dst); err == nil {
		return fmt.Errorf("%s already exists", dst)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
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

	if err := checkNames(out, ranges, slices.Concat(opts.skip, opts.latest)); err != nil {
		return err
	}
	for _, name := range opts.latest {
		if slices.Contains(opts.skip, name) {
			return fmt.Errorf("cannot both skip and keep %q", name)
		}
	}

	id, err := sourceID(src)
	if err != nil {
		return err
	}
	task := newProgress(id, opts)
	switch err := os.Mkdir(partial, 0o755); {
	case err == nil:
		if err := task.save(partial); err != nil {
			return err
		}
	case errors.Is(err, os.ErrExist):
		previous, err := loadProgress(partial)
		if err == nil {
			err = previous.checkSameTask(task)
		}
		if err != nil {
			return fmt.Errorf("%s already exists, and cannot be continued: %s", partial, err)
		}
		task = previous
	default:
		return err
	}

	copied, err := writeCopy(out, source, partial, ranges, opts, task)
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
	if err := os.Rename(partial, dst); err != nil {
		return err
	}
	// Otherwise a power failure could undo the rename but not the removal.
	if err := syncDir(filepath.Dir(dst)); err != nil {
		return err
	}
	return os.Remove(filepath.Join(dst, progressFile))
}

func checkNames(out io.Writer, ranges []keyRange, names []string) error {
	// A skip list means unknown stores are kept. Reject names that match
	// nothing, since a typo would otherwise silently keep the store.
	var found []string
	for _, r := range ranges {
		if r.Store != "" {
			found = append(found, r.Store)
		}
	}
	fmt.Fprintf(out, "stores found: %s\n", strings.Join(found, " "))
	for _, name := range names {
		if !slices.Contains(found, name) {
			return fmt.Errorf("store not found: %q", name)
		}
	}
	return nil
}

// dropped returns which parts of a range to leave out. The range can also be
// only a part of a store.
func (opts copyOptions) dropped(r keyRange) []util.Range {
	switch {
	case r.Store == "":
		return nil
	case slices.Contains(opts.skip, r.Store):
		return []util.Range{r.Range}
	case opts.dropOrphans:
		orphans := orphanRange(r.Store)
		if bytes.Compare(orphans.Start, r.Start) < 0 {
			orphans.Start = r.Start
		}
		if bytes.Compare(orphans.Limit, r.Limit) > 0 {
			orphans.Limit = r.Limit
		}
		if bytes.Compare(orphans.Start, orphans.Limit) < 0 {
			return []util.Range{orphans}
		}
	}
	return nil
}

// kept returns the other parts.
func (opts copyOptions) kept(r keyRange) []util.Range {
	var parts []util.Range
	start := r.Start
	for _, d := range opts.dropped(r) {
		if !bytes.Equal(start, d.Start) {
			parts = append(parts, util.Range{Start: start, Limit: d.Start})
		}
		start = d.Limit
	}
	if start == nil || !bytes.Equal(start, r.Limit) {
		parts = append(parts, util.Range{Start: start, Limit: r.Limit})
	}
	return parts
}

// writeCopy copies what task does not cover yet, to the DB in an existing
// directory. It updates the progress file there.
func writeCopy(out io.Writer, source *leveldb.DB, path string, ranges []keyRange, opts copyOptions, task *progress) (copied []copiedRange, err error) {
	copied, err = task.restore(ranges)
	if err != nil {
		return nil, err
	}
	dest, err := leveldb.OpenFile(path, &opt.Options{
		// A crash can leave a damaged journal. Dropping the bad parts is fine,
		// since checkpoints do not rely on it.
		Strict:              opt.StrictAll &^ opt.StrictJournal,
		Filter:              tableFilter,
		WriteBuffer:         tableSize,
		CompactionTableSize: tableSize,
	})
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, dest.Close()) }()

	checkpoint := func(p *progress) error {
		if err := flush(dest); err != nil {
			return err
		}
		if err := p.save(path); err != nil {
			return err
		}
		if opts.onCheckpoint != nil {
			return opts.onCheckpoint()
		}
		return nil
	}
	interval := checkpointSize
	if opts.checkpointSize > 0 {
		interval = opts.checkpointSize
	}

	// Read and write at the same time, recycling the batches.
	type step struct {
		batch *leveldb.Batch
		then  *progress // if set, what to save once the batch is written
	}
	full := make(chan step, 4)
	empty := make(chan *leveldb.Batch, cap(full)+2)
	for range cap(empty) {
		empty <- leveldb.MakeBatch(batchSize + batchSize/4)
	}
	written := make(chan error, 1)
	stop := make(chan struct{}) // closed when writing fails
	go func() {
		var failed error
		for s := range full {
			if failed == nil {
				failed = dest.Write(s.batch, nil)
				if failed == nil && s.then != nil {
					failed = checkpoint(s.then)
				}
				if failed != nil {
					close(stop)
				}
			}
			s.batch.Reset()
			empty <- s.batch
		}
		written <- failed
	}()

	readErr := func() error {
		defer close(full)
		batch := <-empty
		size, sinceCheckpoint := 0, 0
		// send hands over the batch, and saves progress if needed.
		send := func(lastKey []byte, save bool) error {
			s := step{batch: batch}
			if save {
				var err error
				if s.then, err = task.at(copied, lastKey); err != nil {
					return err
				}
				sinceCheckpoint = 0
			}
			full <- s
			batch, size = <-empty, 0
			return nil
		}

		lastKey := task.LastKey
		done := len(copied)
		if lastKey != nil {
			done--
		}
		if len(copied) > 0 {
			var n int64
			for _, c := range copied {
				n += c.Entries
			}
			fmt.Fprintf(out, "continuing an interrupted copy, after %d entries\n", n)
		}
		for _, r := range ranges[done:] {
			if lastKey == nil {
				copied = append(copied, copiedRange{keyRange: r, digest: newDigest()})
			}
			c := copied[len(copied)-1]
			if r.Store != "" && (slices.Contains(opts.skip, r.Store) || slices.Contains(opts.latest, r.Store)) {
				if slices.Contains(opts.skip, r.Store) {
					fmt.Fprintf(out, "%-24s skipped\n", r.label())
				}
				continue
			}
			// Not even reading the orphans saves a lot of time on an archive.
			for _, part := range opts.kept(r) {
				if lastKey != nil {
					if part.Limit != nil && bytes.Compare(lastKey, part.Limit) >= 0 {
						continue
					}
					if bytes.Compare(lastKey, part.Start) >= 0 {
						part.Start = append(bytes.Clone(lastKey), 0) // the next possible key
					}
				}
				it := source.NewIterator(&part, &opt.ReadOptions{DontFillCache: true})
				for it.Next() {
					k, v := it.Key(), it.Value()
					c.add(k, v)
					batch.Put(k, v)
					size += len(k) + len(v)
					sinceCheckpoint += len(k) + len(v)
					if save := sinceCheckpoint >= interval; save || size >= batchSize {
						if err := send(k, save); err != nil {
							it.Release()
							return err
						}
						select {
						case <-stop:
							it.Release()
							return nil // the writer has the error
						default:
						}
					}
				}
				it.Release()
				if err := it.Error(); err != nil {
					return fmt.Errorf("reading %s: %s", r.label(), err)
				}
			}
			lastKey = nil
			if r.Store != "" || c.Entries > 0 {
				fmt.Fprintf(out, "%-24s copied %d entries, %d bytes\n", r.label(), c.Entries, c.Bytes)
			}
		}
		return send(nil, true)
	}()
	if err := errors.Join(readErr, <-written); err != nil {
		return nil, err
	}

	for i, c := range copied {
		if c.Store == "" || !slices.Contains(opts.latest, c.Store) || c.latest > 0 {
			continue
		}
		// An interrupted copy can have left some of it behind.
		if _, err := clearRange(dest, c.Range); err != nil {
			return nil, fmt.Errorf("%s: %s", c.Store, err)
		}
		n, err := copyLatest(source, dest, c.Store)
		if err != nil {
			return nil, fmt.Errorf("%s: %s", c.Store, err)
		}
		fmt.Fprintf(out, "%-24s kept the latest height only, %d entries\n", c.Store, n)
		copied[i].latest = n
		next, err := task.at(copied, nil)
		if err != nil {
			return nil, err
		}
		if err := checkpoint(next); err != nil {
			return nil, err
		}
	}
	return copied, nil
}
