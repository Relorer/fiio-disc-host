#!/bin/sh
umask 077
STORAGE_FLAG="/tmp/disc-usb-storage"
STORAGE_LOG="/tmp/disc-usb-storage.log"
exec > "$STORAGE_LOG" 2>&1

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
    while read -r dev mnt fstype opts rest; do
        case "$dev" in
            /dev/mmcblk*p*|/dev/mmcblk*)
                case "$mnt" in
                    /|/usr*|/system*|/data*) ;;
                    *)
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
        mount -t "$sd_fs" "$sd_dev" "$sd_mnt" || mount "$sd_dev" "$sd_mnt" || true
    fi
    echo "stopped"
}

usb_storage_start() {
    cfg=no owned=no changed=no bound=no lun_set=no unmounted=no
    sd_dev= sd_mnt= sd_fs= work=
    udc=13500000.otg_new
    role=/sys/class/usb_role/13500000.otg_new-role-switch/role

    old=$(cat "$role") || { echo "role unreadable"; return 1; }
    case "$old" in device|none) ;; *) echo "USB busy ($old)"; return 1;; esac

    line=$(find_sd_mount) || { echo "SD card not found in /proc/mounts"; return 1; }
    set -- $line
    sd_dev=$1
    sd_mnt=$2
    sd_fs=$3
    echo "target dev=$sd_dev mnt=$sd_mnt fs=$sd_fs"

    work=$(mktemp -d /tmp/host-storage.XXXXXX) || { echo "mktemp failed"; return 1; }
    trap 'exit 0' HUP TERM INT
    trap 'usb_storage_cleanup' EXIT
    cd /tmp || true

    # Safely flush and unmount the SD card before exposing raw block device.
    sync
    tries=0
    while ! umount "$sd_mnt"; do
        tries=$((tries + 1))
        if [ "$tries" -ge 4 ]; then
            echo "SD busy: cannot unmount $sd_mnt"
            return 1
        fi
        sleep 1
    done
    unmounted=yes

    if [ -d /sys/kernel/config/usb_gadget ]; then
        cfg_root=/sys/kernel/config
    else
        mkdir "$work/cfg" || { echo "mkdir cfg failed"; return 1; }
        mount -t configfs none "$work/cfg" || { echo "configfs mount failed"; return 1; }
        cfg=yes
        cfg_root="$work/cfg"
    fi

    for other in "$cfg_root"/usb_gadget/*/UDC; do
        if [ -f "$other" ] && [ -n "$(cat "$other")" ]; then echo "UDC busy"; return 1; fi
    done

    modprobe usb_f_mass_storage 2>/dev/null || true

    g="$cfg_root/usb_gadget/${work##*/}"
    mkdir "$g" || { echo "mkdir gadget failed"; return 1; }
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
    mkdir "$g/functions/$fun" || { echo "mass_storage unavailable"; return 1; }
    echo 1 > "$g/functions/$fun/lun.0/removable" &&
    echo 0 > "$g/functions/$fun/lun.0/ro" &&
    echo "$sd_dev" > "$g/functions/$fun/lun.0/file" || { echo "lun.0/file failed"; return 1; }
    lun_set=yes
    ln -s "$g/functions/$fun" "$g/configs/c.1/$fun" || { echo "symlink failed"; return 1; }

    if [ "$old" = none ]; then
        echo device > "$role" || { echo "role switch failed"; return 1; }
        changed=yes
        sleep 1
    fi
    echo "$udc" > "$g/UDC" || { echo "UDC bind failed"; return 1; }
    bound=yes
    printf '1\n' > "$STORAGE_FLAG"
    echo "STORAGE READY"

    while true; do
        sleep 3600 &
        wait $!
    done
}

usb_storage_start || exit 1
exit 0
