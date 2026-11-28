# DisasterNet

Offline group chat + help requests that runs entirely on a Raspberry Pi.
Phones join a local Wi-Fi network; no internet, no app, no accounts.

```
                    ┌──────────────────────────────┐
   phones  ──wifi──▶│ wlan0  DisasterNet           │
   (no internet)    │        10.42.0.1             │
                    │                              │
                    │   Flask + SQLite (port 80)   │
                    │                              │
   you     ──wifi──▶│ wlan1  vivo-wlan1            │──▶ router ──▶ internet
   (ssh + dev)      │        10.191.62.226         │
                    └──────────────────────────────┘
```

- `wlan0` (onboard) = open access point for survivors/residents.
- `wlan1` (USB adapter) = uplink: internet for `apt`, plus your SSH and deploys.
- Both run at the same time. Managing the box never interrupts the hotspot.

## Features

- Group chat shared by everyone on the network.
- Help requests: Water, Food, Medical, Trapped, Other.
- Medical and Trapped are pinned to the top automatically.
- Open → Taken → Done, with "who took it" shown to everyone.
- Captive portal: phones show *Sign in to network* and land on the page.
- Warden console: see everyone online and their rooms, watch the SOS queue,
  chat as *Warden*, and broadcast alerts.
- Two broadcast types: a 5-second full-screen **urgent** popup (closable), and a
  **Yes / No** question that waits for each person and tallies the answers.
- **Missing persons**: post a name, age, height, photo and description; everyone
  sees the board and can add information as comments under the post.
- **Chat timeout**: a warden can mute anyone for 1 min, 5 min, 15 min or 1 hour
  to stop spam. The muted phone shows a countdown and cannot send until it ends.
- **Live floor map**: a warden uploads a floor-plan image per floor; everyone taps
  their spot and sees all people and open SOS locations on the same map.
- Works with the router unplugged.

## Warden console

Open the portal at **http://10.42.0.1/** and tap **Login as admin** at the bottom
of the join page (or the ⚙ in the chat header). From the laptop side use
**http://10.191.62.226/admin/login**.

- Default login: user **`admin`**, password **`admin`**.
  **Change these before real use** — edit `DISASTERNET_ADMIN_USER` /
  `DISASTERNET_ADMIN_PASS` in the systemd unit and reinstall it:

  ```bash
  sudo nano /etc/systemd/system/disasternet.service
  sudo systemctl daemon-reload && sudo systemctl restart disasternet
  ```

- **People** — everyone who has joined, room number, and who is online now.
  The **⏱ Timeout** menu next to each person mutes them in chat for 1 min, 5 min,
  15 min or 1 hour, or lifts an existing timeout. Muted people are badged with
  the time remaining, and their chat box is disabled with a live countdown.
- **SOS** — every open/taken request with the requester's name and room, a note,
  and a **Mark done** button.
- **Map** — upload a floor-plan image and give it a floor name. Every phone can
  then tap its spot on that floor; the console shows all people and open SOS
  pins live, and users see the same map.
- **Chat** — the shared chat; messages you send appear to users as *Warden*.
- **Missing** — every missing-person post with its photo, details and the
  community comments. Reply as *Warden*, or mark a person **found**.
- **Alert** — broadcast to every phone:
  - **Urgent** shows a red full-screen popup for 5 seconds; users can close it
    early. It is not redelivered once shown.
  - **Ask Yes / No** stays until each person answers, and live counts plus the
    per-person answers appear under *Sent alerts*.
  - Alerts keep being delivered for 20 minutes to people who were offline when
    they were sent.

The session lasts 12 hours. **Logout** is in the top-right of the console.

## Day-to-day: edit → push → live

Edit files in `C:\Users\Aditya\disasternet`, then:

```powershell
cd C:\Users\Aditya\disasternet
.\push.ps1
```

`push.ps1` copies `app.py`, `schema.sql`, `templates/`, `static/` to
`/opt/disasternet` and restarts the service (takes ~2 s). Templates, CSS and JS
are set to auto-reload, so `.\push.ps1 -NoRestart` is enough for those.

Check it live:

- Portal / dev view: **http://10.191.62.226/** (or **http://10.42.0.1/**)
- Warden console: **http://10.191.62.226/admin/login** (or **http://10.42.0.1/admin/login**)
- As phones see it: join Wi-Fi `DisasterNet` → **http://10.42.0.1/**

### SSH

```powershell
ssh pi3            # admin side, via the uplink
ssh disasternet    # via the hotspot (after joining DisasterNet)
```

Aliases live in `%USERPROFILE%\.ssh\config`.

### Recommended editor

VS Code → **Remote - SSH** → `pi3` → open `/opt/disasternet`. Save directly on
the Pi, no push step. The folder is owned by `aditya`, so no sudo is needed to
edit.

## Useful commands

```bash
systemctl status disasternet        # running?
journalctl -u disasternet -f        # live logs
sudo systemctl restart disasternet  # apply app.py changes
sudo disasternet-revert             # hotspot OFF, SSH/internet stay on
sudo disasternet-hotspot            # hotspot back ON
nmcli device status                 # interfaces
sqlite3 /opt/disasternet/disasternet.db 'select count(*) from messages;'
```

## Reset all data

```bash
sudo systemctl stop disasternet
rm /opt/disasternet/disasternet.db*
rm -rf /opt/disasternet/uploads/missing/*
python3 /opt/disasternet/app.py init
sudo systemctl start disasternet
```

## Rebuild from scratch

```bash
scp -r disasternet pi3:~/
ssh pi3
cd ~/disasternet
sudo ./install.sh            # app only
sudo ./install.sh --hotspot  # app + access point
```

## Files

| Path | Purpose |
|---|---|
| `/opt/disasternet/app.py` | Flask app |
| `/opt/disasternet/disasternet.db` | SQLite data |
| `/opt/disasternet/uploads/missing/` | missing-person photos (stored as ~1000 px JPEG) |
| `/opt/disasternet/uploads/floors/` | warden-uploaded floor-plan images |
| `/etc/systemd/system/disasternet.service` | autostart, runs as `aditya` |
| `/etc/NetworkManager/dnsmasq-shared.d/90-disasternet-dns.conf` | wildcard DNS for the portal |
| `/usr/local/sbin/disasternet-hotspot` | bring the AP up |
| `/usr/local/sbin/disasternet-revert` | bring the AP down, keep SSH |
| `/etc/sudoers.d/010-disasternet` | allows passwordless `systemctl restart disasternet` |

## Known limits

- Open network: anyone in range can join. Add a volunteer PIN before real use.
- Name + room is self-declared.
- One Pi covers roughly one floor or hall.
- Flask's built-in server; fine for dozens of clients, use gunicorn before scaling.
- Missing-person photos live on disk under `/opt/disasternet/uploads/missing/`,
  so a database-only backup will not include them. Back up that folder too.
- Photos are downscaled by the phone before upload, then re-encoded by the server
  with Pillow to a 1000 px JPEG (~200 KB). Re-encoding strips EXIF/GPS. Uploads
  up to 10 MB are accepted (phones sometimes send the full-resolution original),
  and anything that is not JPEG/PNG/WebP is rejected.
- iOS may skip the portal sheet on a re-join. A printed QR code to
  `http://10.42.0.1/` is the reliable fallback.
