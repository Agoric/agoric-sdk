package main

import (
	"bytes"
	"crypto/sha256"
	"encoding"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"
)

const (
	// progressFile is kept in the partial destination until it is complete.
	// goleveldb ignores files with names like this.
	progressFile   = "appdb-tool-progress.json"
	progressFormat = 1
)

// progress is how far a copy got, and what it was asked to do. Everything that
// it covers is safely on disk in the destination, which can also have some
// later entries. Copying these again is harmless, since the source is the same.
type progress struct {
	Format      int
	Source      string // see sourceID
	Skip        []string
	Latest      []string
	DropOrphans bool

	Ranges  []rangeProgress // in the order of findRanges
	LastKey []byte          // set if the last one of Ranges is not finished
}

type rangeProgress struct {
	Entries int64
	Bytes   int64
	Hash    []byte // the internal state, to continue from
	Latest  int64
}

func newProgress(source string, opts copyOptions) *progress {
	return &progress{
		Format:      progressFormat,
		Source:      source,
		Skip:        slices.Sorted(slices.Values(opts.skip)),
		Latest:      slices.Sorted(slices.Values(opts.latest)),
		DropOrphans: opts.dropOrphans,
	}
}

// at returns the same task with different progress.
func (p *progress) at(copied []copiedRange, lastKey []byte) (*progress, error) {
	next := *p
	next.LastKey = bytes.Clone(lastKey)
	next.Ranges = make([]rangeProgress, len(copied))
	for i, c := range copied {
		state, err := c.hash.(encoding.BinaryMarshaler).MarshalBinary()
		if err != nil {
			return nil, err
		}
		next.Ranges[i] = rangeProgress{c.Entries, c.Bytes, state, c.latest}
	}
	return &next, nil
}

func (p *progress) restore(ranges []keyRange) ([]copiedRange, error) {
	if len(p.Ranges) > len(ranges) {
		return nil, errors.New("progress does not match the source")
	}
	var copied []copiedRange
	for i, r := range p.Ranges {
		d := newDigest()
		d.Entries, d.Bytes = r.Entries, r.Bytes
		if err := d.hash.(encoding.BinaryUnmarshaler).UnmarshalBinary(r.Hash); err != nil {
			return nil, err
		}
		copied = append(copied, copiedRange{ranges[i], d, r.Latest})
	}
	return copied, nil
}

// checkSameTask makes sure that continuing gives the same result as a new copy.
func (p *progress) checkSameTask(want *progress) error {
	switch {
	case p.Format != want.Format:
		return errors.New("it was made by another version of this tool")
	case p.Source != want.Source:
		return errors.New("the source is different or was modified")
	case !slices.Equal(p.Skip, want.Skip) || !slices.Equal(p.Latest, want.Latest) || p.DropOrphans != want.DropOrphans:
		return fmt.Errorf("it was started with other options: -skip %q -latest %q -drop-orphans=%t",
			strings.Join(p.Skip, ","), strings.Join(p.Latest, ","), p.DropOrphans)
	}
	return nil
}

func loadProgress(dir string) (*progress, error) {
	data, err := os.ReadFile(filepath.Join(dir, progressFile))
	if err != nil {
		return nil, err
	}
	p := new(progress)
	if err := json.Unmarshal(data, p); err != nil {
		return nil, fmt.Errorf("%s: %s", progressFile, err)
	}
	return p, nil
}

// save replaces the progress file such that a crash leaves the old or new one.
func (p *progress) save(dir string) error {
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, progressFile)
	f, err := os.Create(path + ".new")
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := os.Rename(path+".new", path); err != nil {
		return err
	}
	return syncDir(dir)
}

// syncDir makes changes to the names in a directory survive a power failure.
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(d.Sync(), d.Close())
}

// flush puts all previous writes in tables, which are synced to disk. Syncing
// the journal is not enough: goleveldb does not sync a journal when it moves on
// to the next one, so a power failure could lose entries from the middle.
func flush(db *leveldb.DB) error {
	tr, err := db.OpenTransaction() // documented to flush what is in memory
	if err != nil {
		return err
	}
	tr.Discard()
	return nil
}

// sourceID changes whenever a DB is opened for writing, since goleveldb then
// starts a new manifest. The manifest lists all tables.
func sourceID(path string) (string, error) {
	current, err := os.ReadFile(filepath.Join(path, "CURRENT"))
	if err != nil {
		return "", err
	}
	f, err := os.Open(filepath.Join(path, filepath.Base(strings.TrimSpace(string(current)))))
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	h.Write(current)
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// clearRange deletes all entries in a range, and returns how many there were.
func clearRange(db *leveldb.DB, r util.Range) (int, error) {
	it := db.NewIterator(&r, &opt.ReadOptions{DontFillCache: true})
	defer it.Release()
	batch := new(leveldb.Batch)
	n := 0
	for it.Next() {
		batch.Delete(it.Key())
		n++
		if batch.Len() >= 10_000 {
			if err := db.Write(batch, nil); err != nil {
				return n, err
			}
			batch.Reset()
		}
	}
	return n, errors.Join(it.Error(), db.Write(batch, nil))
}
