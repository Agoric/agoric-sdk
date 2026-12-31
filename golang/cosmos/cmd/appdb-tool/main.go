// Command appdb-tool works offline on the application.db of a stopped node.
//
// SDK pruning never visits the data of a store that is no longer mounted, so
// removing a store in an upgrade does not free any space. This tool makes a DB
// without such stores. Other stores keep their full history, and old app
// hashes stay verifiable because commit infos keep every store's root hash.
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/syndtr/goleveldb/leveldb/util"
)

const usage = `Usage:
  appdb-tool list DB
      Show the stores in DB and their approximate size on disk, including how
      much of it is orphan records.
  appdb-tool copy [-skip STORE,...] [-latest STORE,...] [-drop-orphans]
                  [-blockstore DB] SOURCE DEST
      Copy SOURCE to DEST without the skipped stores, then check DEST.
      DEST only appears once it passed all checks. If interrupted, run the
      same command again to continue. To start over, delete DEST.partial.
      Stores given to -latest only keep their latest height. Software that
      still has these stores can run on DEST, but it cannot query any store at
      earlier heights.
      -drop-orphans leaves out records that iavl versions before v1 kept for
      pruning. This does not affect queries of any height, but DEST can no
      longer properly prune the heights from before iavl v1. Only use it for
      nodes that never prune, such as archive nodes.
  appdb-tool drop [-skip STORE,...] [-drop-orphans] DB
      Take stores or orphan records out of DB within minutes, by making a new
      directory that shares the files with other data. This checks the current
      state of all stores but not their history, puts the result in the place
      of DB, and tells how to check the rest while a node is already running.
      The original is kept as DB.original. Only deleting it frees its space. It
      is not a backup, since damage to a shared file affects both.
  appdb-tool roots HEIGHT DB
      Show the root hash of each store that the commit info of HEIGHT lists.
  appdb-tool check [-skip STORE,...] [-blockstore DB]
                   [-source DB [-drop-orphans]] DB
      Check root hashes against the commit info of each height, and commit
      infos against block headers if given a block store. Skipped stores must
      be absent. Also reports stores that commit infos list but have no data.
      This only finds missing or damaged history below the roots if given the
      source that DB was made from, by comparing all entries.

DB paths are goleveldb directories, such as ~/.agoric/data/application.db.
The node must be stopped, except to check a DB that it does not use. Only drop changes its input, by replacing it.
`

func main() {
	if err := run(os.Stdout, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "appdb-tool:", err)
		os.Exit(1)
	}
}

func run(out io.Writer, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("missing command\n%s", usage)
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	skipFlag := flags.String("skip", "", "comma-separated stores")
	latestFlag := flags.String("latest", "", "comma-separated stores")
	dropOrphans := flags.Bool("drop-orphans", false, "leave out orphan records")
	sourceFlag := flags.String("source", "", "path to the DB to compare to")
	blockstore := flags.String("blockstore", "", "path to blockstore.db")
	if err := flags.Parse(args[1:]); err != nil {
		return fmt.Errorf("%s\n%s", err, usage)
	}
	skip, latest := split(*skipFlag), split(*latestFlag)
	switch {
	case latest != nil && args[0] != "copy":
		return fmt.Errorf("-latest only applies to copy\n%s", usage)
	case *sourceFlag != "" && args[0] != "check":
		return fmt.Errorf("-source only applies to check\n%s", usage)
	case *dropOrphans && args[0] == "check" && *sourceFlag == "":
		return fmt.Errorf("check needs -source for -drop-orphans\n%s", usage)
	case *blockstore != "" && args[0] == "drop":
		return fmt.Errorf("-blockstore does not apply to drop\n%s", usage)
	}

	switch {
	case args[0] == "list" && flags.NArg() == 1 && flags.NFlag() == 0:
		return list(out, flags.Arg(0))
	case args[0] == "roots" && flags.NArg() == 2 && flags.NFlag() == 0:
		return roots(out, flags.Arg(0), flags.Arg(1))
	case args[0] == "copy" && flags.NArg() == 2:
		return copyDB(out, flags.Arg(0), flags.Arg(1), copyOptions{skip: skip, latest: latest, dropOrphans: *dropOrphans, blockstore: *blockstore})
	case args[0] == "drop" && flags.NArg() == 1:
		return dropDB(out, flags.Arg(0), skip, *dropOrphans)
	case args[0] == "check" && flags.NArg() == 1:
		db, err := openReadOnly(flags.Arg(0))
		if err != nil {
			return err
		}
		defer db.Close()
		if *sourceFlag != "" {
			return checkSource(out, *sourceFlag, db, copyOptions{skip: skip, dropOrphans: *dropOrphans, blockstore: *blockstore})
		}
		ranges, err := findRanges(db)
		if err != nil {
			return err
		}
		if ranges, err = splitRanges(flags.Arg(0), ranges); err != nil {
			return err
		}
		return checkDB(out, db, ranges, nil, skip, *blockstore)
	}
	return fmt.Errorf("bad arguments\n%s", usage)
}

func split(list string) []string {
	if list == "" {
		return nil
	}
	return strings.Split(list, ",")
}

func list(out io.Writer, path string) error {
	db, err := openReadOnly(path)
	if err != nil {
		return err
	}
	defer db.Close()
	ranges, err := findRanges(db)
	if err != nil {
		return err
	}
	for _, r := range ranges {
		bounded := r.Range
		if bounded.Limit == nil {
			bounded.Limit = []byte{0xff, 0xff, 0xff, 0xff}
		}
		sizes, err := db.SizeOf([]util.Range{bounded})
		if err != nil {
			return err
		}
		if size := sizes.Sum(); r.Store != "" || size > 0 {
			fmt.Fprintf(out, "%-24s %10.1f MB", r.label(), float64(size)/1e6)
			if r.Store != "" {
				orphans, err := db.SizeOf([]util.Range{orphanRange(r.Store)})
				if err != nil {
					return err
				}
				if n := orphans.Sum(); n > 0 {
					fmt.Fprintf(out, " (orphan records: %.1f MB)", float64(n)/1e6)
				}
			}
			fmt.Fprintln(out)
		}
	}
	return nil
}

func roots(out io.Writer, heightArg, path string) error {
	height, err := strconv.ParseInt(heightArg, 10, 64)
	if err != nil {
		return err
	}
	db, err := openReadOnly(path)
	if err != nil {
		return err
	}
	defer db.Close()
	info, err := getCommitInfo(db, height)
	if err != nil {
		return fmt.Errorf("commit info %d: %s", height, err)
	}
	for _, s := range info.StoreInfos {
		fmt.Fprintf(out, "%-24s %x\n", s.Name, s.CommitId.Hash)
	}
	return nil
}
