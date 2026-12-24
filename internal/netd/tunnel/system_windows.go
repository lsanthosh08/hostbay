package tunnel

import (
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"strconv"

	"golang.zx2c4.com/wintun"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"

	"hostbay/internal/netd"
)

func tunName(h string) string { return "Hostbay " + h[:8] }

// setAddrs puts addrs on the Wintun adapter.
func setAddrs(dev tun.Device, _ string, addrs []netip.Prefix) error {
	nt, ok := dev.(*tun.NativeTun)
	if !ok {
		return errors.New("the tunnel is not a Wintun adapter")
	}
	return winipcfg.LUID(nt.LUID()).SetIPAddresses(addrs)
}

// ocTarget is the Wintun adapter openconnect runs on and its script: the
// install's JScript wrapper, a bare path, since openconnect quotes it and
// runs it through cscript, which in turn runs "hostbay-netd.exe oc-script".
func ocTarget(dir, h string, _ []string) (iface, script, caFile string, err error) {
	return tunName(h), netd.OCScriptPath(dir), "", nil
}

// createAdapter creates the Wintun adapter openconnect opens by name;
// closing it removes it.
func createAdapter(name string) (io.Closer, error) {
	a, err := wintun.CreateAdapter(name, "Hostbay", nil)
	if err != nil {
		return nil, err
	}
	return a, nil
}

// Script is "hostbay-netd oc-script", which openconnect's script (the
// wrapper, through cscript) runs: on connect it puts the tunnel's
// addresses, from openconnect's environment (see vpnc-script), on the
// adapter. Routes come from Hostbay (U11); nothing else is changed.
func Script([]string) error {
	if os.Getenv("reason") != "connect" {
		return nil
	}
	idx, err := strconv.ParseUint(os.Getenv("TUNIDX"), 10, 32)
	if err != nil {
		return fmt.Errorf("openconnect named no adapter: %v", err)
	}
	luid, err := winipcfg.LUIDFromIndex(uint32(idx))
	if err != nil {
		return err
	}
	var addrs []netip.Prefix
	if raw4 := os.Getenv("INTERNAL_IP4_ADDRESS"); raw4 != "" {
		a, err := netip.ParseAddr(raw4)
		if err != nil || !a.Is4() || !a.IsGlobalUnicast() {
			return fmt.Errorf("openconnect gave the tunnel an invalid IPv4 address: %q", raw4)
		}
		addrs = append(addrs, netip.PrefixFrom(a, 32))
	}
	if raw6 := os.Getenv("INTERNAL_IP6_NETMASK"); raw6 != "" {
		p, err := netip.ParsePrefix(raw6)
		if err != nil || !p.Addr().Is6() || p.Addr().Is4In6() || p.Addr().Zone() != "" || !p.Addr().IsGlobalUnicast() {
			return fmt.Errorf("openconnect gave the tunnel an invalid IPv6 prefix: %q", raw6)
		}
		addrs = append(addrs, netip.PrefixFrom(p.Addr(), 128))
	}
	if len(addrs) == 0 {
		return errors.New("openconnect gave the tunnel no address")
	}
	return luid.SetIPAddresses(addrs)
}
