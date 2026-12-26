# FiiO / Snowsky Disc Hardware Notes

Recorded directly from live device diagnostics (`/api/debug/input` and `/api/usb/storage-log`).

## Physical Buttons (`x2000_key`)

- Device node: `/dev/input/event0`
- Kernel input name: `x2000_key`
- `EV=` bitmask: `100003` (`EV_SYN`, `EV_KEY`, `EV_REP`)
- `KEY=` bitmask: `3fc8 1c000000 0 0 0 0 0 0 0`
- Supported key codes: `250, 251, 252, 259, 262–269`
- Touchscreen is separate: `cst816t` on `/dev/input/event1` (`EV=b`)

Confirmed button mappings (`EV_KEY`, `value=1` down, `value=0` up):

| Button | `code` |
| --- | --- |
| Play / Pause | `250` |
| Plus (`+`) | `251` |
| Minus (`-`) | `252` |
| Power | `265` |

## SD Card & USB Storage Findings

- Block device: `/dev/mmcblk0p1`
- Mount point: `/tmp/sdcard`
- Filesystem: `exfat` (`rw,relatime,fmask=0022,dmask=0022,codepage=cp437,iocharset=utf8,namecase=0,symlink=0,bps=512,errors=remount-ro,delayed_meta`)
- USB OTG UDC: `13500000.otg_new`
- Role switch: `/sys/class/usb_role/13500000.otg_new-role-switch/role`

### Why in-app `umount /tmp/sdcard` returns `Device or resource busy`

When launched from `/tmp/sdcard/apps/fiio-disc-host/disc-demo.sh`, the following processes hold references to `/tmp/sdcard`:

```text
pid=25507 (mq_player)       cwd: /tmp/sdcard/apps/fiio-disc-host
pid=25512 (fiio-disc-host)  exe: /tmp/sdcard/apps/fiio-disc-host/fiio-disc-host
pid=25512 (fiio-disc-host)  cwd: /tmp/sdcard/apps/fiio-disc-host
pid=25528 (sh)              cwd: /tmp/sdcard/apps/fiio-disc-host
pid=25528 (sh)              fd/10: /tmp/sdcard/apps/fiio-disc-host/disc-demo.sh
pid=25539 (wpa_supplicant)  cwd: /tmp/sdcard/apps/fiio-disc-host
pid=26179 (exe)             exe: /tmp/sdcard/apps/fiio-disc-host/fiio-disc-host
```

To safely expose `/dev/mmcblk0p1` via `mass_storage.0` from inside the app without corrupting `exfat`:
- The launcher (`disc-demo.sh`) must copy `fiio-disc-host` (and any needed assets) to `/tmp` (tmpfs/RAM), `cd /tmp`, and `exec` from `/tmp` so neither `exe`, `cwd`, `fd`, nor child daemons (`mq_player`, `wpa_supplicant`) hold `/tmp/sdcard`.
- Alternatively, exit the app and use the stock firmware's Storage mode.
- **Do not** use `umount -l` (lazy unmount) for USB Mass Storage, as concurrent access will corrupt `exfat`.
