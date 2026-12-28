#!/bin/sh
umask 077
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
    rm -f "$work/ready"
    rmdir "$work/ffs" "$work/cfg" "$work"
    echo stopped
}

usb_start() {
    mode=webusb
    receiver=$1
    cfg=no ffs=no owned=no changed=no bound=no rx=
    udc=13500000.otg_new
    role=/sys/class/usb_role/13500000.otg_new-role-switch/role
    old=$(cat "$role") || return 1
    echo "mode=$mode initial role=$old"
    case "$old" in device|none) ;; *) echo "USB busy"; return 1;; esac

    work=$(mktemp -d /tmp/host-transfer.XXXXXX) || return 1
    trap 'exit 0' HUP TERM INT
    trap 'usb_cleanup' EXIT
    cd "$work" || return 1
    mkdir ffs cfg || return 1

    mount -t configfs none "$work/cfg" || return 1
    cfg=yes
    for other in "$work"/cfg/usb_gadget/*/UDC; do
        if [ -f "$other" ] && [ -n "$(cat "$other")" ]; then echo "UDC busy"; return 1; fi
    done
    g="$work/cfg/usb_gadget/${work##*/}"
    mkdir "$g" || return 1
    owned=yes
    # Standard Linux FunctionFS gadget identity. Match the product and session, too.
    fun=ffs.hostusb
    echo 0x1d6b > "$g/idVendor" &&
    echo 0x0105 > "$g/idProduct" &&
    echo 0 > "$g/bDeviceClass" &&
    echo 0x0200 > "$g/bcdUSB" &&
    mkdir "$g/strings/0x409" "$g/configs/c.1" &&
    echo 'Disc Host' > "$g/strings/0x409/manufacturer" &&
    echo 'Disc Host USB' > "$g/strings/0x409/product" &&
    echo "$2" > "$g/strings/0x409/serialnumber" &&
    echo 500 > "$g/configs/c.1/MaxPower" &&
    mkdir "$g/functions/$fun" || return 1
    echo MSFT100 > "$g/os_desc/qw_sign" &&
    echo 0x20 > "$g/os_desc/b_vendor_code" &&
    echo 1 > "$g/os_desc/use" &&
    ln -s "$g/configs/c.1" "$g/os_desc/c.1" &&
    mount -t functionfs hostusb "$work/ffs" || return 1
    ffs=yes
    exec 3<&0
    "$receiver" --usb-receiver ${3:+"$3"} <&3 &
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
    wait "$rx"
    rx=
}

usb_start "$1" "$2" "$3" || exit 1
exit 0
