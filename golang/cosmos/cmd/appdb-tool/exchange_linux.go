package main

import (
	"errors"

	"golang.org/x/sys/unix"
)

// exchange swaps two directories, without a moment where either is missing.
func exchange(a, b string) error {
	err := unix.Renameat2(unix.AT_FDCWD, a, unix.AT_FDCWD, b, unix.RENAME_EXCHANGE)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOTSUP) {
		return exchangeByRenaming(a, b) // not supported by this filesystem
	}
	return err
}
