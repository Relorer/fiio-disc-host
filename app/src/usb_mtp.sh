#!/bin/sh
umask 077
MTP_FLAG="/tmp/disc-usb-mtp"
MTP_LOG="/tmp/disc-usb-mtp.log"
exec > "$MTP_LOG" 2>&1

usb_mtp_cleanup() {
    trap '' HUP TERM INT
    echo "stopping mtp"
    if [ "$bound" = yes ]; then printf '\n' > "$g/UDC" 2>/dev/null; fi
    if [ "$changed" = yes ]; then echo "$old" > "$role" 2>/dev/null; fi
    if [ -n "$rx" ]; then
        kill "$rx" 2>/dev/null
        wait "$rx" 2>/dev/null
    fi
    cd /tmp || true
    if [ "$owned" = yes ]; then
        [ ! -L "$g/os_desc/c.1" ] || rm "$g/os_desc/c.1" 2>/dev/null
        [ ! -L "$g/configs/c.1/$fun" ] || rm "$g/configs/c.1/$fun" 2>/dev/null
        if [ "$ffs" = yes ]; then umount "$work/ffs" 2>/dev/null; fi
        for d in "$g/configs/c.1/strings/0x409" "$g/configs/c.1" "$g/functions/$fun" "$g/strings/0x409" "$g"; do
            [ ! -d "$d" ] || rmdir "$d" 2>/dev/null
        done
    fi
    if [ "$cfg" = yes ]; then umount "$work/cfg" 2>/dev/null; fi
    rm -f "$work/ready" "$MTP_FLAG"
    [ -z "$work" ] || rmdir "$work/ffs" "$work/cfg" "$work" 2>/dev/null
    echo "stopped"
}

usb_mtp_start() {
    receiver=$1
    serial=${2:-0001}
    cfg=no ffs=no owned=no changed=no bound=no rx= work=
    udc=13500000.otg_new
    role=/sys/class/usb_role/13500000.otg_new-role-switch/role

    old=$(cat "$role") || { echo "role unreadable"; return 1; }
    case "$old" in device|none) ;; *) echo "USB busy ($old)"; return 1;; esac

    work=$(mktemp -d /tmp/host-mtp.XXXXXX) || { echo "mktemp failed"; return 1; }
    trap 'exit 0' HUP TERM INT
    trap 'usb_mtp_cleanup' EXIT
    cd "$work" || return 1
    mkdir ffs || return 1

    if [ -d /sys/kernel/config/usb_gadget ]; then
        cfg_root=/sys/kernel/config
    else
        mkdir cfg || return 1
        mount -t configfs none "$work/cfg" || { echo "configfs mount failed"; return 1; }
        cfg=yes
        cfg_root="$work/cfg"
    fi

    for other in "$cfg_root"/usb_gadget/*/UDC; do
        if [ -f "$other" ] && [ -n "$(cat "$other")" ]; then echo "UDC busy"; return 1; fi
    done

    g="$cfg_root/usb_gadget/${work##*/}"
    mkdir "$g" || { echo "mkdir gadget failed"; return 1; }
    owned=yes
    fun=ffs.mtp
    echo 0x1d6b > "$g/idVendor" &&
    echo 0x0104 > "$g/idProduct" &&
    echo 0 > "$g/bDeviceClass" &&
    echo 0x0200 > "$g/bcdUSB" &&
    mkdir "$g/strings/0x409" "$g/configs/c.1" &&
    echo 'Disc Host' > "$g/strings/0x409/manufacturer" &&
    echo 'Disc Host MTP' > "$g/strings/0x409/product" &&
    echo "$serial" > "$g/strings/0x409/serialnumber" &&
    echo 500 > "$g/configs/c.1/MaxPower" &&
    mkdir "$g/functions/$fun" || { echo "ffs.mtp failed"; return 1; }

    echo MSFT100 > "$g/os_desc/qw_sign" &&
    echo 0x20 > "$g/os_desc/b_vendor_code" &&
    echo 1 > "$g/os_desc/use" &&
    ln -s "$g/configs/c.1" "$g/os_desc/c.1" &&
    mount -t functionfs mtp "$work/ffs" || { echo "functionfs mount failed"; return 1; }
    ffs=yes

    "$receiver" --usb-mtp "$work" &
    rx=$!
    i=0
    while [ ! -f "$work/ready" ]; do
        kill -0 "$rx" 2>/dev/null && [ "$i" -lt 6 ] || { echo "mtp receiver failed"; return 1; }
        sleep 1
        i=$((i + 1))
    done

    ln -s "$g/functions/$fun" "$g/configs/c.1/$fun" || { echo "symlink failed"; return 1; }
    if [ "$old" = none ]; then
        echo device > "$role" || { echo "role switch failed"; return 1; }
        changed=yes
        sleep 1
    fi
    echo "$udc" > "$g/UDC" || { echo "UDC bind failed"; return 1; }
    bound=yes
    printf '1\n' > "$MTP_FLAG"
    echo "MTP READY"
    wait "$rx"
    rx=
}

usb_mtp_start "$1" "$2" || exit 1
exit 0
