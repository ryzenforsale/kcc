#!/usr/bin/env bash
# DisasterNet installer for Raspberry Pi OS (Bookworm, 64-bit)
#
#   sudo ./install.sh            # install app only, leave Wi-Fi untouched
#   sudo ./install.sh --hotspot  # ALSO switch to the DisasterNet access point
#
# The --hotspot step WILL drop your SSH session if you are connected over Wi-Fi.
set -euo pipefail

APP_DIR=/opt/disasternet
SERVICE=disasternet
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $EUID -ne 0 ]]; then
  echo "Please run with sudo:  sudo $0 $*" >&2
  exit 1
fi

echo "==> Installing Python web server"
apt-get update -qq
apt-get install -y --no-install-recommends python3-flask

echo "==> Copying the app to $APP_DIR"
install -d -m 755 "$APP_DIR"
install -m 644 "$SRC_DIR/app.py" "$APP_DIR/app.py"
install -m 644 "$SRC_DIR/schema.sql" "$APP_DIR/schema.sql"
rm -rf "$APP_DIR/templates" "$APP_DIR/static"
cp -r "$SRC_DIR/templates" "$APP_DIR/templates"
cp -r "$SRC_DIR/static" "$APP_DIR/static"

echo "==> Preparing the database"
python3 "$APP_DIR/app.py" init

echo "==> Installing systemd service"
install -m 644 "$SRC_DIR/systemd/$SERVICE.service" "/etc/systemd/system/$SERVICE.service"
systemctl daemon-reload
systemctl enable "$SERVICE"
systemctl restart "$SERVICE"
sleep 2

IP="$(hostname -I | awk '{print $1}')"
if systemctl is-active --quiet "$SERVICE"; then
  echo
  echo "DisasterNet is running."
  echo "  Test it from this machine or another device on the same Wi-Fi:"
  echo "      http://${IP}/"
  echo "  Local test on the Pi:  curl -s localhost/health"
else
  echo "Service failed to start. Check: journalctl -u $SERVICE -n 50" >&2
  exit 1
fi

if [[ "${1:-}" == "--hotspot" ]]; then
  echo
  echo "==> Installing captive-portal DNS"
  install -d -m 755 /etc/NetworkManager/dnsmasq-shared.d
  install -m 644 "$SRC_DIR/setup/90-disasternet-dns.conf" \
    /etc/NetworkManager/dnsmasq-shared.d/90-disasternet-dns.conf

  echo "==> Installing recovery + hotspot helpers"
  install -m 755 "$SRC_DIR/setup/activate-hotspot.sh" /usr/local/sbin/disasternet-hotspot
  install -m 755 "$SRC_DIR/setup/revert-to-wifi.sh"   /usr/local/sbin/disasternet-revert

  echo
  echo "!! SSH IS ABOUT TO DROP !!"
  echo "After this, your laptop must join the Wi-Fi network 'DisasterNet'"
  echo "and then:   ssh $(logname 2>/dev/null || echo "$SUDO_USER")@10.42.0.1"
  echo "To undo:    sudo disasternet-revert   (from the Pi's own keyboard, or over the hotspot)"
  echo
  read -rp "Press Enter to activate the hotspot, or Ctrl-C to stop here... " _

  bash /usr/local/sbin/disasternet-hotspot
fi
