//go:build !windows

package awsapi

import "os/exec"

// HideWindow does nothing outside Windows, where no console window opens.
func HideWindow(*exec.Cmd) {}
