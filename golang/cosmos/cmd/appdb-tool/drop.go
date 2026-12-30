package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/syndtr/goleveldb/leveldb"
	"github.com/syndtr/goleveldb/leveldb/opt"
	"github.com/syndtr/goleveldb/leveldb/util"
)

const (
	// originalSuffix is for the DB as it was before dropDB.
	originalSuffix = ".original"
	// frozenSuffix is for a twin of the result of dropDB that no node ever
	// uses, to check while a node is running on the result itself.
	frozenSuffix = ".frozen"
)

// dropDB replaces a DB by one without some of its data, by sharing the files
// that have any other data. This takes little time and space. The original stays
// next to it, unchanged, and still takes up its space until it is deleted.
//
// This checks which files were left out, and compares everything that is in other
// files than before to the original. Reading the rest too takes hours for a large
// DB, so that is left to checkSource, while the node is running.
func dropDB(out io.Writer, path string, skip []string, dropOrphans bool) error {
	// Operators can have a link to another disk. Work there, and keep the link.
	path, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	partial, frozen, original := path+partialSuffix, path+frozenSuffix, path+originalSuffix
	for _, p := range []string{partial, frozen, original} {
		if _, err := os.Lstat(p); err == nil {
			return fmt.Errorf("%s already exists", p)
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && int(stat.Uid) != os.Geteuid() {
		return fmt.Errorf("run this as the owner of %s (user id %d), or the node may not be able to use the result", path, stat.Uid)
	}
	// This also keeps a node from starting until the end.
	source, err := openReadOnly(path)
	if err != nil {
		return err
	}
	defer source.Close()
	ranges, err := findRanges(source)
	if err != nil {
		return err
	}
	if err := checkNames(out, ranges, skip); err != nil {
		return err
	}
	opts := copyOptions{skip: skip, dropOrphans: dropOrphans}
	var drop, keep []util.Range
	for _, r := range ranges {
		drop = append(drop, opts.dropped(r)...)
		keep = append(keep, opts.kept(r)...)
	}
	if len(drop) == 0 {
		return errors.New("nothing to drop")
	}

	kept, dropped, err := linkDB(path, partial, drop)
	if err != nil {
		return fmt.Errorf("linking: %s", err)
	}
	fmt.Fprintf(out, "dropped %d files, kept %d\n", dropped, kept)
	if err := checkDropped(path, partial, keep); err != nil {
		return fmt.Errorf("checking which files were dropped: %s", err)
	}

	// Files at the edges of a range also have other data, so they are still
	// there. They can also have earlier values of entries from dropped files.
	dest, err := leveldb.OpenFile(partial, &opt.Options{ErrorIfMissing: true, Strict: opt.StrictAll, Filter: tableFilter})
	if err != nil {
		return err
	}
	defer dest.Close()
	var left int
	for _, r := range drop {
		n, err := clearRange(dest, r)
		if err != nil {
			return fmt.Errorf("deleting what is left: %s", err)
		}
		left += n
	}
	fmt.Fprintf(out, "deleted %d entries from files with other data\n", left)
	if err := errors.Join(flush(dest), dest.Close()); err != nil {
		return err
	}

	if _, _, err := linkDB(partial, frozen, nil); err != nil {
		return fmt.Errorf("linking %s: %s", frozen, err)
	}
	dest, err = openReadOnly(frozen)
	if err != nil {
		return err
	}
	defer dest.Close()
	compared, err := checkChanged(path, frozen, source, dest, keep)
	if err != nil {
		return fmt.Errorf("checking the files that changed: %s", err)
	}
	fmt.Fprintf(out, "all %d entries to keep from files that changed match the original\n", compared)
	if err := checkLatest(out, dest, skip); err != nil {
		return err
	}
	if err := dest.Close(); err != nil {
		return err
	}
	if err := os.Chmod(partial, info.Mode().Perm()); err != nil {
		return err
	}

	// Rename first, so that the original never has a name that suggests that it
	// can be deleted. A supervisor may also try to start the node at any time,
	// which would create an empty DB if there was none.
	if err := os.Rename(partial, original); err != nil {
		return err
	}
	if err := exchange(original, path); err != nil {
		return errors.Join(fmt.Errorf("putting the result in place: %s", err), os.Rename(original, partial))
	}
	if err := syncDir(filepath.Dir(path)); err != nil {
		return err
	}

	flags := ""
	if len(skip) > 0 {
		flags += " -skip " + strings.Join(skip, ",")
	}
	if dropOrphans {
		flags += " -drop-orphans"
	}
	fmt.Fprintf(out, `
The node can start again, but its history is not checked yet. To do so, run this
while the node is running:
  appdb-tool check -source %[2]s%[4]s %[3]s
If that succeeds, delete the original and the twin to free the space:
  rm -r %[2]s %[3]s
Otherwise stop the node and go back to the original:
  mv %[1]s %[1]s.bad && mv %[2]s %[1]s
Never start a node on the original or the twin before the check is done.
`, path, original, frozen, flags)
	return nil
}

// exchangeByRenaming is for systems that cannot swap a and b at once.
func exchangeByRenaming(a, b string) error {
	const temporary = ".swap"
	if err := os.Rename(b, b+temporary); err != nil {
		return err
	}
	if err := os.Rename(a, b); err != nil {
		return errors.Join(err, os.Rename(b+temporary, b))
	}
	return os.Rename(b+temporary, a)
}

// checkDropped reads both manifests again. No file that is only in src may have
// keys in any range to keep, and nothing else may differ. This deliberately does
// not share the logic that selects the files.
func checkDropped(src, dst string, keep []util.Range) error {
	before, err := readManifest(src)
	if err != nil {
		return err
	}
	after, err := readManifest(dst)
	if err != nil {
		return err
	}
	for num, t := range before.tables {
		is, found := after.tables[num]
		switch {
		case !found:
			first, last := userKey(t.first), userKey(t.last)
			for _, r := range keep {
				if (r.Limit == nil || bytes.Compare(first, r.Limit) < 0) && bytes.Compare(last, r.Start) >= 0 {
					return fmt.Errorf("file %d is missing, with keys %q to %q", num, first, last)
				}
			}
		case is.level != t.level || is.size != t.size || !bytes.Equal(is.first, t.first) || !bytes.Equal(is.last, t.last):
			return fmt.Errorf("file %d is listed differently", num)
		}
		delete(after.tables, num)
	}
	if len(after.tables) > 0 {
		return fmt.Errorf("%d unexpected files", len(after.tables))
	}
	if before.seq != after.seq || before.journal != after.journal || before.prevJournal != after.prevJournal || before.nextFile != after.nextFile {
		return errors.New("the manifests differ")
	}
	return nil
}
