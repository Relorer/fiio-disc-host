# Inserted into the diagnostic Wi-Fi helper only. Test IDs are not unique.
usb_cleanup() {
    trap '' HUP TERM INT
    echo "stopping $mode"
    if [ "$bound" = yes ]; then printf '\n' > "$g/UDC"; fi
    if [ "$changed" = yes ]; then echo "$old" > "$role"; fi
    if [ -n "$rx" ]; then
        kill "$rx" 2>/dev/null
        wait "$rx" 2>/dev/null
    fi
    cd /tmp || return
    if [ "$owned" = yes ]; then
        [ ! -L "$g/os_desc/c.1" ] || rm "$g/os_desc/c.1"
        [ ! -L "$g/configs/c.1/$fun" ] || rm "$g/configs/c.1/$fun"
        if [ "$ffs" = yes ]; then umount "$work/ffs"; fi
        for d in "$g/configs/c.1/strings/0x409" "$g/configs/c.1" "$g/functions/$fun" "$g/strings/0x409" "$g"; do
            [ ! -d "$d" ] || rmdir "$d"
        done
    fi
    if [ "$cfg" = yes ]; then umount "$work/cfg"; fi
    rm -f "$work/ready" "$work/disc-usb"
    rmdir "$work/ffs" "$work/cfg" "$work"
    echo stopped
}

usb_start() {
    mode=$1
    cfg=no ffs=no owned=no changed=no bound=no rx=
    udc=13500000.otg_new
    role=/sys/class/usb_role/13500000.otg_new-role-switch/role
    state=/sys/class/udc/$udc/state
    old=$(cat "$role") || return 1
    echo "mode=$mode initial role=$old"
    case "$old" in device|none) ;; *) echo "USB busy"; return 1;; esac
    [ "$(cat "$state")" = 'not attached' ] || { echo "disconnect USB first"; return 1; }
    work=$(mktemp -d /tmp/host-transfer.XXXXXX) || return 1
    trap 'exit 0' HUP TERM INT
    trap 'usb_cleanup' EXIT
    cd "$work" || return 1
    mkdir ffs cfg || return 1
    cp "$appdir/disc-usb" ./disc-usb && chmod 700 ./disc-usb || return 1
    mount -t configfs none "$work/cfg" || return 1
    cfg=yes
    for other in "$work"/cfg/usb_gadget/*/UDC; do
        if [ -f "$other" ] && [ -n "$(cat "$other")" ]; then echo "UDC busy"; return 1; fi
    done
    g="$work/cfg/usb_gadget/${work##*/}"
    mkdir "$g" || return 1
    owned=yes
    # pid.codes 1209:0001/0002 reserved for private tests only.
    if [ "$mode" = webusb ]; then fun=ffs.hostusb pid=0x0001 class=0; else fun=acm.hostusb pid=0x0002 class=2; fi
    echo 0x1209 > "$g/idVendor" &&
    echo "$pid" > "$g/idProduct" &&
    echo "$class" > "$g/bDeviceClass" &&
    echo 0x0200 > "$g/bcdUSB" &&
    mkdir "$g/strings/0x409" "$g/configs/c.1" &&
    echo 'Disc Host Lab' > "$g/strings/0x409/manufacturer" &&
    echo "Disc Host $mode" > "$g/strings/0x409/product" &&
    echo 500 > "$g/configs/c.1/MaxPower" &&
    mkdir "$g/functions/$fun" || return 1
    if [ "$mode" = webusb ]; then
        echo MSFT100 > "$g/os_desc/qw_sign" &&
        echo 0x20 > "$g/os_desc/b_vendor_code" &&
        echo 1 > "$g/os_desc/use" &&
        ln -s "$g/configs/c.1" "$g/os_desc/c.1" &&
        mount -t functionfs hostusb "$work/ffs" || return 1
        ffs=yes
        ./disc-usb &
    else
        port=$(cat "$g/functions/$fun/port_num") || return 1
        case "$port" in ''|*[!0-9]*) return 1;; esac
        ./disc-usb "/dev/ttyGS$port" &
    fi
    rx=$!
    i=0
    while [ ! -f ready ]; do
        kill -0 "$rx" && [ "$i" -lt 6 ] || { echo "receiver failed"; return 1; }
        sleep 1
        i=$((i+1))
    done
    ln -s "$g/functions/$fun" "$g/configs/c.1/$fun" || return 1
    if [ "$old" = none ]; then
        echo device > "$role" || return 1
        changed=yes
        sleep 1
    fi
    echo "$udc" > "$g/UDC" || return 1
    bound=yes
    echo "READY connect cable"
    last=
    while kill -0 "$rx" 2>/dev/null && kill -0 "$$" 2>/dev/null; do
        now="$(cat "$state") $(cat /sys/class/udc/$udc/current_speed)"
        if [ "$last" != "$now" ]; then echo "$now"; last=$now; fi
        sleep 1
    done
}

appdir=${0%/*}
(
    usb_start @MODE@ || echo "USB startup failed"
    exit 0
) </dev/null > "$appdir/usb-transfer.txt" 2>&1 &
usb_pid=$!
