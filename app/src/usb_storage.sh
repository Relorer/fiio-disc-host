#!/bin/sh
umask 077
STORAGE_FLAG="/tmp/disc-usb-storage"

find_sd_mount() {
    while read -r dev mnt fstype opts rest; do
        case "$mnt" in
            /tmp/sdcard|/mnt/sdcard|/mnt/sd*)
                case "$dev" in
                    /dev/*)
                        printf '%s %s %s\n' "$dev" "$mnt" "$fstype"
                        return 0
                        ;;
                esac
                ;;
        esac
    done < /proc/mounts
    return 1
}

usb_storage_cleanup() {
    trap '' HUP TERM INT
    echo "stopping usb-storage"
    if [ "$bound" = yes ]; then printf '\n' > "$g/UDC" 2>/dev/null; fi
    if [ "$lun_set" = yes ]; then printf '\n' > "$g/functions/$fun/lun.0/file" 2>/dev/null; fi
    if [ "$changed" = yes ]; then echo "$old" > "$role" 2>/dev/null; fi
    cd /tmp || true
    if [ "$owned" = yes ]; then
        [ ! -L "$g/configs/c.1/$fun" ] || rm "$g/configs/c.1/$fun" 2>/dev/null
        for d in "$g/configs/c.1/strings/0x409" "$g/configs/c.1" "$g/functions/$fun" "$g/strings/0x409" "$g"; do
            [ ! -d "$d" ] || rmdir "$d" 2>/dev/null
        done
    fi
    if [ "$cfg" = yes ]; then umount "$work/cfg" 2>/dev/null; fi
    [ -z "$work" ] || rmdir "$work/cfg" "$work" 2>/dev/null
    rm -f "$STORAGE_FLAG"
    if [ "$unmounted" = yes ] && [ -n "$sd_dev" ] && [ -n "$sd_mnt" ]; then
        mount -t "$sd_fs" "$sd_dev" "$sd_mnt" 2>/dev/null || mount "$sd_dev" "$sd_mnt" 2>/dev/null || true
    fi
    echo stopped
}

usb_storage_start() {
    cfg=no owned=no changed=no bound=no lun_set=no unmounted=no
    sd_dev= sd_mnt= sd_fs= work=
    udc=13500000.otg_new
    role=/sys/class/usb_role/13500000.otg_new-role-switch/role

    old=$(cat "$role") || return 1
    case "$old" in device|none) ;; *) echo "USB busy"; return 1;; esac

    line=$(find_sd_mount) || { echo "SD card not mounted"; return 1; }
    sd_dev=$(printf '%s' "$line" | awk '{print $1}')
    sd_mnt=$(printf '%s' "$line" | awk '{print $2}')
    sd_fs=$(printf '%s' "$line" | awk '{print $3}')
    echo "storage target: dev=$sd_dev mnt=$sd_mnt fs=$sd_fs"

    work=$(mktemp -d /tmp/host-storage.XXXXXX) || return 1
    trap 'exit 0' HUP TERM INT
    trap 'usb_storage_cleanup' EXIT
    mkdir "$work/cfg" || return 1

    # Safely flush and unmount the SD card before exposing raw block device.
    sync
    tries=0
    while ! umount "$sd_mnt" 2>/dev/null; do
        tries=$((tries + 1))
        if [ "$tries" -ge 3 ]; then
            echo "SD card busy, cannot unmount $sd_mnt"
            return 1
        fi
        sleep 1
    done
    unmounted=yes

    mount -t configfs none "$work/cfg" || return 1
    cfg=yes
    for other in "$work"/cfg/usb_gadget/*/UDC; do
        if [ -f "$other" ] && [ -n "$(cat "$other")" ]; then echo "UDC busy"; return 1; fi
    done

    g="$work/cfg/usb_gadget/${work##*/}"
    mkdir "$g" || return 1
    owned=yes
    fun=mass_storage.0
    echo 0x1d6b > "$g/idVendor" &&
    echo 0x0104 > "$g/idProduct" &&
    echo 0 > "$g/bDeviceClass" &&
    echo 0x0200 > "$g/bcdUSB" &&
    mkdir "$g/strings/0x409" "$g/configs/c.1" &&
    echo 'Disc Host' > "$g/strings/0x409/manufacturer" &&
    echo 'Disc Host Storage' > "$g/strings/0x409/product" &&
    echo '0001' > "$g/strings/0x409/serialnumber" &&
    echo 500 > "$g/configs/c.1/MaxPower" &&
    mkdir "$g/functions/$fun" || return 1
    echo 1 > "$g/functions/$fun/lun.0/removable" &&
    echo 0 > "$g/functions/$fun/lun.0/ro" &&
    echo "$sd_dev" > "$g/functions/$fun/lun.0/file" || return 1
    lun_set=yes
    ln -s "$g/functions/$fun" "$g/configs/c.1/$fun" || return 1

    if [ "$old" = none ]; then
        echo device > "$role" || return 1
        changed=yes
        sleep 1
    fi
    echo "$udc" > "$g/UDC" || return 1
    bound=yes
    printf '1\n' > "$STORAGE_FLAG"
    echo "STORAGE READY"

    # Wait until signaled to exit storage mode and remount the card.
    while true; do
        sleep 3600 &
        wait $!
    done
}

usb_storage_start || exit 1
exit 0
