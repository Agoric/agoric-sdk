package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"

	"github.com/syndtr/goleveldb/leveldb/comparer"
	"github.com/syndtr/goleveldb/leveldb/journal"
	"github.com/syndtr/goleveldb/leveldb/util"
)

// A manifest is what goleveldb knows about its files: which tables make up the
// DB, with their first and last key, and from which journal on to replay.
// goleveldb has no API for this. The format is that of its session_record.go,
// which it shares with the original LevelDB.
type manifest struct {
	name        string // of the file
	comparer    []byte
	journal     uint64
	prevJournal uint64
	nextFile    uint64
	seq         uint64
	compactions map[uint64][]byte // by level
	tables      map[uint64]table  // by file number
}

type table struct {
	level, num, size uint64
	first, last      []byte // internal keys
}

// Tags of the manifest format.
const (
	tagComparer = 1 + iota
	tagJournal
	tagNextFile
	tagSeq
	tagCompaction
	tagDeleteTable
	tagAddTable
	_
	tagPrevJournal
)

// Internal keys end with a sequence number and type.
const internalKeySuffix = 8

func userKey(internal []byte) []byte { return internal[:len(internal)-internalKeySuffix] }

func (t table) inside(r util.Range) bool {
	return bytes.Compare(userKey(t.first), r.Start) >= 0 && (r.Limit == nil || bytes.Compare(userKey(t.last), r.Limit) < 0)
}

func (t table) insideAny(ranges []util.Range) bool {
	for _, r := range ranges {
		if t.inside(r) {
			return true
		}
	}
	return false
}

var manifestName = regexp.MustCompile(`^(MANIFEST-\d+)\n$`)

func readManifest(dir string) (*manifest, error) {
	// goleveldb leaves such a file if interrupted while switching manifests.
	if pending, err := filepath.Glob(filepath.Join(dir, "CURRENT.[0-9]*")); err != nil {
		return nil, err
	} else if len(pending) > 0 {
		return nil, fmt.Errorf("%s was not closed properly, start and stop the node first", dir)
	}
	current, err := os.ReadFile(filepath.Join(dir, "CURRENT"))
	if err != nil {
		return nil, err
	}
	match := manifestName.FindSubmatch(current)
	if match == nil {
		return nil, fmt.Errorf("unexpected content of CURRENT: %q", current)
	}
	m := &manifest{name: string(match[1]), compactions: map[uint64][]byte{}, tables: map[uint64]table{}}
	f, err := os.Open(filepath.Join(dir, m.name))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	records := journal.NewReader(f, nil, true, true)
	for {
		r, err := records.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err == nil {
			err = m.apply(bufio.NewReader(r))
		}
		if err != nil {
			return nil, fmt.Errorf("%s: %s", m.name, err)
		}
	}
	if string(m.comparer) != comparer.DefaultComparer.Name() || m.nextFile == 0 {
		return nil, fmt.Errorf("%s has comparer %q and next file %d", m.name, m.comparer, m.nextFile)
	}
	return m, nil
}

func (m *manifest) apply(r *bufio.Reader) error {
	var failed error
	number := func() uint64 {
		x, err := binary.ReadUvarint(r)
		if err != nil && failed == nil {
			failed = fmt.Errorf("truncated record: %s", err)
		}
		return x
	}
	data := func(atLeast uint64) []byte {
		n := number()
		if failed == nil && (n < atLeast || n > 1<<30) {
			failed = fmt.Errorf("invalid length %d", n)
		}
		if failed != nil {
			return nil
		}
		b := make([]byte, n)
		if _, err := io.ReadFull(r, b); err != nil {
			failed = fmt.Errorf("truncated record: %s", err)
		}
		return b
	}

	// Within a record, additions win over deletions of the same table.
	added := map[uint64]table{}
	for {
		tag, err := binary.ReadUvarint(r)
		if errors.Is(err, io.EOF) {
			break
		} else if err != nil {
			return err
		}
		switch tag {
		case tagComparer:
			m.comparer = data(1)
		case tagJournal:
			m.journal = number()
		case tagPrevJournal:
			m.prevJournal = number()
		case tagNextFile:
			m.nextFile = number()
		case tagSeq:
			m.seq = number()
		case tagCompaction:
			level := number()
			m.compactions[level] = data(internalKeySuffix)
		case tagDeleteTable:
			number() // level
			delete(m.tables, number())
		case tagAddTable:
			t := table{level: number(), num: number(), size: number(), first: data(internalKeySuffix), last: data(internalKeySuffix)}
			added[t.num] = t
		default:
			return fmt.Errorf("unknown tag %d", tag)
		}
		if failed != nil {
			return failed
		}
	}
	for num, t := range added {
		m.tables[num] = t
	}
	return nil
}

// write creates the manifest in dir, along with the file that points to it.
func (m *manifest) write(dir string) error {
	f, err := os.OpenFile(filepath.Join(dir, m.name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	records := journal.NewWriter(f)
	err = func() error {
		record, err := records.Next()
		if err != nil {
			return err
		}
		w := bufio.NewWriter(record)
		var scratch []byte
		numbers := func(xs ...uint64) {
			scratch = scratch[:0]
			for _, x := range xs {
				scratch = binary.AppendUvarint(scratch, x)
			}
			w.Write(scratch) // bufio reports errors when flushing
		}
		data := func(b []byte) {
			numbers(uint64(len(b)))
			w.Write(b)
		}
		numbers(tagComparer)
		data(m.comparer)
		numbers(tagJournal, m.journal, tagNextFile, m.nextFile, tagSeq, m.seq)
		if m.prevJournal != 0 {
			numbers(tagPrevJournal, m.prevJournal)
		}
		for level, key := range m.compactions {
			numbers(tagCompaction, level)
			data(key)
		}
		for _, t := range m.tables {
			numbers(tagAddTable, t.level, t.num, t.size)
			data(t.first)
			data(t.last)
		}
		return errors.Join(w.Flush(), records.Close())
	}()
	if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return writeSynced(filepath.Join(dir, "CURRENT"), []byte(m.name+"\n"))
}

func writeSynced(path string, content []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	_, err = f.Write(content)
	return errors.Join(err, f.Sync(), f.Close())
}

func tablePath(dir string, num uint64) (string, error) {
	path := filepath.Join(dir, fmt.Sprintf("%06d.ldb", num))
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		path = filepath.Join(dir, fmt.Sprintf("%06d.sst", num)) // from old versions
	} else if err != nil {
		return "", err
	}
	return path, nil
}

// journals returns the paths of the journals that goleveldb would replay.
func (m *manifest) journals(dir string) ([]string, error) {
	all, err := filepath.Glob(filepath.Join(dir, "*.log"))
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, path := range all {
		var num uint64
		if _, err := fmt.Sscanf(filepath.Base(path), "%d.log", &num); err == nil && (num >= m.journal || num == m.prevJournal) {
			paths = append(paths, path)
		}
	}
	return paths, nil
}

// linkDB creates a DB at dst out of the same tables as src, except for those
// that are entirely inside of one of the ranges to drop. Tables never change
// once written, so hard links are enough. The other files are copied.
//
// It only links tables that the manifest lists. A crash can leave others, and
// goleveldb would overwrite them, here and in src, when it gets to their number.
func linkDB(src, dst string, drop []util.Range) (kept, dropped int, err error) {
	m, err := readManifest(src)
	if err != nil {
		return 0, 0, err
	}
	if err := os.Mkdir(dst, 0o755); err != nil {
		return 0, 0, err
	}
	for num, t := range m.tables {
		if t.insideAny(drop) {
			delete(m.tables, num)
			dropped++
			continue
		}
		path, err := tablePath(src, num)
		if err != nil {
			return 0, 0, err
		}
		name := filepath.Base(path)
		if err := os.Link(path, filepath.Join(dst, name)); err != nil {
			return 0, 0, fmt.Errorf("both must be on the same filesystem, with support for hard links: %s", err)
		}
		if info, err := os.Lstat(filepath.Join(dst, name)); err != nil {
			return 0, 0, err
		} else if !info.Mode().IsRegular() || uint64(info.Size()) != t.size {
			return 0, 0, fmt.Errorf("%s is not a file of %d bytes", name, t.size)
		}
		kept++
	}

	journals, err := m.journals(src)
	if err != nil {
		return 0, 0, err
	}
	for _, path := range journals {
		content, err := os.ReadFile(path)
		if err != nil {
			return 0, 0, err
		}
		if err := writeSynced(filepath.Join(dst, filepath.Base(path)), content); err != nil {
			return 0, 0, err
		}
	}
	if err := m.write(dst); err != nil {
		return 0, 0, err
	}
	return kept, dropped, syncDir(dst)
}

// partSize is how much data to read in one go, on disk. Checks read several
// parts at the same time, or the largest store would determine how long they take.
var partSize uint64 = 8 << 30

// splitRanges cuts ranges into parts of about partSize, at the start of tables.
func splitRanges(dir string, ranges []keyRange) ([]keyRange, error) {
	m, err := readManifest(dir)
	if err != nil {
		return nil, err
	}
	tables := slices.SortedFunc(maps.Values(m.tables), func(a, b table) int {
		return bytes.Compare(userKey(a.first), userKey(b.first))
	})
	var cuts [][]byte
	size := uint64(0)
	for _, t := range tables {
		if size >= partSize {
			cuts = append(cuts, userKey(t.first))
			size = 0
		}
		size += t.size
	}

	var parts []keyRange
	for _, r := range ranges {
		for _, cut := range cuts {
			if bytes.Compare(cut, r.Start) > 0 && (r.Limit == nil || bytes.Compare(cut, r.Limit) < 0) {
				parts = append(parts, keyRange{r.Store, util.Range{Start: r.Start, Limit: cut}})
				r.Start = cut
			}
		}
		parts = append(parts, r)
	}
	return parts, nil
}
