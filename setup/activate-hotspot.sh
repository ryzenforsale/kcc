#!/usr/bin/env bash
# Bring the DisasterNet open access point up on wlan0.
# Leaves the uplink (wlan1, internet + SSH) untouched.
set -euo pipefail

SSID="${SSID:-DisasterNet}"
IFACE="${IFACE:-wlan0}"
UPLINK="${UPLINK:-wlan1}"

if [[ $EUID -ne 0 ]]; then
  echo "Run this with sudo." >&2
  exit 1
fi

# Avoid sitting on the same 2.4 GHz channel as the uplink AP.
UPLINK_CHAN="$(nmcli -t -f ACTIVE,CHAN dev wifi list ifname "$UPLINK" 2>/dev/null \
  | awk -F: '$1=="yes"{print $2}' | head -1 || true)"
case "$UPLINK_CHAN" in
  1)  CHANNEL=6 ;;
  6)  CHANNEL=11 ;;
  11) CHANNEL=1 ;;
  *)  CHANNEL=6 ;;
esac

echo "==> Uplink on channel ${UPLINK_CHAN:-?}; hotspot will use channel $CHANNEL"

if nmcli -t -f NAME connection show | grep -qx "$SSID"; then
  echo "==> Updating existing profile '$SSID'"
else
  echo "==> Creating profile '$SSID'"
  nmcli connection add type wifi ifname "$IFACE" con-name "$SSID" ssid "$SSID"
fi

nmcli connection modify "$SSID" \
  802-11-wireless.mode ap \
  802-11-wireless.band bg \
  802-11-wireless.channel "$CHANNEL" \
  802-11-wireless.powersave 2 \
  ipv4.method shared \
  ipv4.never-default yes \
  ipv4.route-metric 700 \
  ipv6.method ignore \
  connection.interface-name "$IFACE" \
  connection.autoconnect yes \
  connection.autoconnect-priority 100

echo "==> Activating '$SSID' on $IFACE"
nmcli connection up "$SSID"

echo
echo "Hotspot '$SSID' is live on 10.42.0.1"
echo "Your SSH/uplink stays on $(nmcli -t -f DEVICE,CONNECTION device | grep "^$UPLINK" || echo "$UPLINK")"
echo "Turn it off with:  sudo disasternet-revert"
