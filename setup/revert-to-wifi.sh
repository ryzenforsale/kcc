#!/usr/bin/env bash
# Turn the DisasterNet hotspot OFF without losing your SSH connection.
# With the USB adapter as uplink (wlan1), management traffic never touches
# wlan0, so this is completely safe to run over SSH.
set -uo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run this with sudo." >&2
  exit 1
fi

mkdir -p /etc/NetworkManager/conf.d
cat > /etc/NetworkManager/conf.d/90-disasternet-no-autoconnect.conf <<'EOF'
# Temporary: keep the hotspot from coming back until re-enabled.
EOF

echo "==> Stopping the hotspot (wlan0)"
nmcli connection modify DisasterNet connection.autoconnect no 2>/dev/null || true
nmcli connection down DisasterNet 2>/dev/null || true

echo "==> Making sure the uplink is still up"
if ! nmcli -t -f DEVICE,STATE device | grep -q '^wlan1:connected'; then
  UPLINK_PROFILE="$(nmcli -t -f NAME,DEVICE,TYPE connection show | awk -F: '$2=="wlan1" && $3=="802-11-wireless"{print $1}' | head -1)"
  if [[ -n "${UPLINK_PROFILE}" ]]; then
    nmcli connection up "$UPLINK_PROFILE" || true
  fi
fi

echo
nmcli -t -f DEVICE,STATE,CONNECTION device
echo
echo "Addresses: $(hostname -I)"
echo "Hotspot is OFF. Internet/SSH still available on wlan1."
echo "Bring it back with:  sudo disasternet-hotspot"
