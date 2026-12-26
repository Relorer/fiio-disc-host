# Inserted only into the optional diagnostic copy of disc-demo.sh.
# All functions run in a subshell with no access to the Wi-Fi protocol socket.
usb_value() {
    [ -r "$1" ] || return 0
    printf '%s=' "$1"
    cat "$1" || printf 'read-error\n'
}

usb_snapshot() {
    echo "=== t=$1 s ==="
    for p in /sys/class/udc/* /sys/class/usb_role/* /sys/class/dual_role_usb/* \
             /sys/class/typec/port? /sys/class/android_usb/* /sys/class/power_supply/* \
             /sys/class/extcon/* /sys/class/switch/usb* \
             /sys/kernel/config/usb_gadget/* /config/usb_gadget/*; do
        [ -d "$p" ] || continue
        echo "$p"
        for key in state current_speed maximum_speed role data_role power_role mode \
                   online status present usb_type functions enable UDC is_otg \
                   current_now voltage_now capacity vbus; do
            usb_value "$p/$key"
        done
        for f in "$p"/functions/* "$p"/configs/*/*; do
            [ -d "$f" ] && echo "$f"
        done
    done
    for n in /sys/class/net/*; do
        [ -d "$n" ] || continue
        echo "net=${n##*/}"
        usb_value "$n/operstate"
        usb_value "$n/carrier"
    done
}

usb_features() {
    echo 'ConfigFS mount points:'
    awk '$3 == "configfs" {print $2}' /proc/mounts
    for d in /sys/class/android_usb /sys/class/android_usb/android0 \
             /sys/class/udc/* /sys/kernel/config /sys/class/power_supply/*; do
        [ -d "$d" ] || continue
        echo "attributes $d"
        for attr in "$d"/*; do
            [ -e "$attr" ] && printf '%s ' "${attr##*/}"
        done
        echo
    done
    echo 'USB kernel functions (names only):'
    if [ -r /proc/kallsyms ]; then
        awk '
            NF >= 3 { total++ }
            $3 ~ /^(rndis_|ecm_|ncm_|gether_|eth_bind$|eem_|gadget_dev_desc_|gadgets_make|function_make|android_bind|android_usb_|usb_(get_function_instance|add_function|gadget_register_driver|composite_probe|func_register)|fsg_bind|mass_storage_bind)/ {
                split($3, parts, "_")
                if (++seen[parts[1]] <= 12) print $3
            }
            END {print "symbols scanned:", total+0}
        ' /proc/kallsyms || echo 'symbol scan failed'
    else
        echo 'symbols unavailable'
    fi
    for d in /usr/lib/modules /usr/data/modules /system/lib/modules /lib/firmware /usr/modules; do
        [ -d "$d" ] || continue
        find "$d" -name '*.ko*' | grep -E '/(g_|usb_f_|u_ether|libcomposite|dwc|musb)'
    done
}

usb_inventory() {
    echo "Disc Host USB probe v3"
    usb_features
    uname -r
    grep -E '^(Uid|CapEff|CapBnd):' /proc/self/status
    for d in /sys/class/udc /sys/kernel/config /sys/kernel/config/usb_gadget \
             /config/usb_gadget /sys/class/android_usb /lib/modules; do
        if [ ! -d "$d" ]; then echo "$d missing-or-inaccessible"
        elif [ -w "$d" ]; then echo "$d writable-flag"
        else echo "$d present"; fi
    done
    grep -E '(^|[[:space:]])(configfs|functionfs)$' /proc/filesystems
    for m in g_ether g_multi g_mass_storage libcomposite usb_f_rndis usb_f_ecm \
             usb_f_ncm u_ether android_usb; do
        [ -d "/sys/module/$m" ] && echo "active=$m"
    done
    if [ -d /lib/modules ]; then
        find /lib/modules -name '*.ko*' | grep -E '/(g_|usb_f_|u_ether|libcomposite|dwc|musb)'
    fi
    if [ -r /proc/config.gz ] && command -v zcat >/dev/null; then
        zcat /proc/config.gz | grep -E '^(# )?CONFIG_(CONFIGFS_FS|USB_(GADGET|CONFIGFS|ETH|G_|F_|LIBCOMPOSITE|ANDROID|DWC|MUSB|OTG|U_ETHER))' ||
            echo 'kernel config: no matching options or decode failed'
    else
        echo 'kernel config unavailable'
    fi
}

# Only create unbound instances. No configuration links, UDC or backing files.
usb_test_cleanup() {
    trap '' HUP INT TERM
    result=ok
    if [ "$owned" = yes ]; then
        for kind in rndis ecm ncm eem ffs acm mass_storage; do
            f="$g/functions/$kind.hostcheck"
            if [ -d "$f" ]; then rmdir "$f" || result=failed; fi
        done
        rmdir "$g" || result=failed
    fi
    if [ "$mounted" = yes ]; then umount "$mp" || result=failed; fi
    if [ -n "$mp" ]; then rmdir "$mp" || result=failed; fi
    echo "cleanup=$result"
}

usb_test_functions() {
    echo '=== ConfigFS instance tests ==='
    mp=
    owned=no
    mounted=no
    trap 'usb_test_cleanup; exit 1' HUP TERM INT
    mp=$(mktemp -d /tmp/host-usb.XXXXXX) || return 1
    mount -t configfs none "$mp" || { echo 'mount failed'; return 1; }
    mounted=yes
    [ -d "$mp/usb_gadget" ] || { echo 'no usb_gadget'; return 1; }
    g="$mp/usb_gadget/${mp##*/}"
    mkdir "$g" || { echo 'gadget creation failed'; return 1; }
    owned=yes
    [ -d "$g/functions" ] || { echo 'no functions'; return 1; }
    for kind in rndis ecm ncm eem ffs acm mass_storage; do
        f="$g/functions/$kind.hostcheck"
        if mkdir "$f"; then
            echo "$kind=created"
            rmdir "$f" || return 1
        else
            echo "$kind=failed"
        fi
    done
    echo 'tests complete'
}

(
    dir=${0%/*}
    report="$dir/usb-check-v3.txt"
    tmp=$(mktemp "$dir/.usb-check.XXXXXX") || exit 1
    usb_snapshot 0 > "$tmp" || exit 1
    usb_inventory >> "$tmp"
    (usb_test_functions || echo 'test incomplete'; usb_test_cleanup) >> "$tmp" 2>&1 || echo 'test interrupted' >> "$tmp"
    echo 'DONE' >> "$tmp"
    mv -f "$tmp" "$report"
) </dev/null >/dev/null 2>&1 &
