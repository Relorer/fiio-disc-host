#!/bin/sh
# Wi-Fi helper for fiio-disc-transmitter, ported from the fiio-disc-podcasts
# disc-demo.sh (Bluetooth parts removed; the wire protocol is unchanged).
#
# The firmware terminates wpa_supplicant/udhcpc when a third-party app takes
# over the hardware, so this script brings the Wi-Fi stack back up: it either
# adopts a system-managed connection or starts its own wpa_supplicant with
# the saved networks from /usr/data/wpa_supplicant.conf plus udhcpc for DHCP.
#
# Usage: sh disc-demo.sh wifi
# Commands on stdin (tab separated):   scan | connect | disconnect
# Events on stdout (tab separated):    READY | ROW | LINK | STATUS | DONE

emit() {
    printf '%s\t%s\n' "$1" "$2"
}

fail() {
    emit STATUS "$*"
    exit 1
}

run() {
    "$@" <> "${command_input:-/dev/null}" &
    command_pid=$!
    wait "$command_pid"
    status=$?
    command_pid=
    return "$status"
}

stop_child() {
    if [ -n "$1" ]; then
        kill "$1" 2>/dev/null
        wait "$1" 2>/dev/null
    fi
}

cleanup() {
    trap '' HUP INT TERM
    if [ "$wifi_started" = yes ]; then
        wifi_deconfigure
        stop_child "$radio_pid"
        ifconfig wlan0 down
    fi
    if [ -n "$work_dir" ]; then
        rm -f "$work_dir"/wlan0 "$work_dir"/wifi.conf "$work_dir"/results
        rmdir "$work_dir" 2>/dev/null
    fi
}

wifi() {
    run wpa_cli -p "${wifi_control:-$work_dir}" -i wlan0 "$@"
}

wifi_config_header() {
    printf 'ctrl_interface=%s\nupdate_config=0\n' "$work_dir"
}

wifi_deconfigure() {
    if [ "$dhcp_started" = yes ]; then
        [ -z "$dhcp_script" ] || interface=wlan0 "$dhcp_script" deconfig >&2
        ip -4 route flush dev wlan0 >&2
        dhcp_started=
    fi
}

wifi_assign_ip() {
    dhcp_started=yes
    if [ -n "$dhcp_script" ]; then
        run udhcpc -i wlan0 -s "$dhcp_script" -f -n -q -t 4 -T 2 >&2 || return 1
    else
        run udhcpc -i wlan0 -f -n -q -t 4 -T 2 >&2 || return 1
    fi
    run ifconfig wlan0 > "$result_file" || return 1
    wifi_ip=$(awk '/inet / { sub(/^addr:/, "", $2); print $2; exit }' "$result_file")
    [ -n "$wifi_ip" ] && [ "$wifi_ip" != 0.0.0.0 ]
}

wifi_restore_profile() {
    [ "$has_saved_networks" = yes ] || {
        emit STATUS 'No saved Wi-Fi networks'
        return
    }
    emit STATUS 'Connecting to saved Wi-Fi'
    attempt=0
    while [ "$attempt" -lt 12 ]; do
        wifi status > "$result_file" 2>&1
        if grep -qx 'wpa_state=COMPLETED' "$result_file"; then
            saved_bssid=$(sed -n 's/^bssid=//p' "$result_file")
            if wifi_assign_ip; then
                emit LINK "$saved_bssid"
                emit STATUS "IPv4: $wifi_ip"
                return
            fi
            wifi_deconfigure
            break
        fi
        attempt=$((attempt + 1))
        sleep 1
    done
    emit STATUS 'Saved Wi-Fi not available'
}

wifi_start() {
    for script in /usr/share/udhcpc/default.script /etc/udhcpc/default.script; do
        if [ -x "$script" ]; then
            dhcp_script=$script
            break
        fi
    done
    for wifi_control in /run/wpa_supplicant /var/run/wpa_supplicant /tmp/wpa_supplicant; do
        [ -S "$wifi_control/wlan0" ] || continue
        if wifi ping > "$result_file" 2>/dev/null && grep -qx PONG "$result_file"; then
            wifi status > "$result_file" 2>&1
            existing_address=$(sed -n 's/^bssid=//p' "$result_file")
            if grep -qx 'wpa_state=COMPLETED' "$result_file" && [ -n "$existing_address" ]; then
                emit LINK "$existing_address"
                emit STATUS 'Using system Wi-Fi'
            else
                emit STATUS 'Wi-Fi managed by DISC'
            fi
            return
        fi
    done
    wifi_control=$work_dir
    if command -v rfkill >/dev/null 2>&1; then
        run rfkill unblock wifi >&2 || :
    fi
    run ifconfig wlan0 up >&2 || fail 'Cannot bring wlan0 up.'
    wifi_started=yes
    wifi_config_header > "$work_dir/wifi.conf"
    stock_profile=/usr/data/wpa_supplicant.conf
    if [ -r "$stock_profile" ] &&
        grep -Eq '^[[:space:]]*network[[:space:]]*=' "$stock_profile"; then
        if awk '!/^[[:space:]]*(ctrl_interface|update_config)[[:space:]]*=/' \
            "$stock_profile" >> "$work_dir/wifi.conf"; then
            has_saved_networks=yes
        else
            wifi_config_header > "$work_dir/wifi.conf"
        fi
    fi
    wpa_supplicant -i wlan0 -c "$work_dir/wifi.conf" </dev/null >&2 &
    radio_pid=$!

    attempt=0
    while [ "$attempt" -lt 10 ]; do
        kill -0 "$radio_pid" 2>/dev/null || fail 'Wi-Fi service failed to start.'
        if wifi ping > "$result_file" 2>/dev/null && grep -qx PONG "$result_file"; then
            wifi_restore_profile
            return
        fi
        attempt=$((attempt + 1))
        sleep 1
    done
    fail 'Wi-Fi control interface unavailable.'
}

wifi_scan() {
    wifi scan > "$result_file" 2>&1
    if ! grep -Eq '^(OK|FAIL-BUSY)$' "$result_file"; then
        emit STATUS 'Wi-Fi scan failed'
        return
    fi
    sleep 5
    if ! wifi scan_results > "$result_file" 2>&1 || ! grep -q '^bssid' "$result_file"; then
        emit STATUS 'Wi-Fi scan results unavailable'
        return
    fi
    awk -F '\t' 'NR > 1 && NF == 5 && length($1) == 17 && length($5) {
        print "ROW\t" $1 "\t" $4 "\t" $5
        if (++count == 32) exit
    }' "$result_file"
    emit STATUS 'Select a network'
}

wifi_connect() {
    case "$ssid" in ''|*[!0-9a-f]*) emit STATUS 'Invalid Wi-Fi network'; return ;; esac
    if [ "$wifi_started" != yes ]; then
        emit STATUS 'Wi-Fi managed by DISC. Connect in system settings.'
        return
    fi
    wifi_deconfigure
    emit LINK ''
    {
        wifi_config_header
        printf 'network={\nssid=%s\nbssid=%s\n' "$ssid" "$address"
        if [ -z "$password" ]; then
            printf 'key_mgmt=NONE\n'
        elif [ "${#password}" -eq 64 ]; then
            printf 'key_mgmt=WPA-PSK\npsk=%s\n' "$password"
        else
            printf 'key_mgmt=WPA-PSK\npsk="%s"\n' "$password"
        fi
        printf '}\n'
    } > "$work_dir/wifi.conf"
    password=
    if wifi reconfigure > "$result_file" 2>&1 && grep -qx OK "$result_file"; then
        wifi reconnect >&2
        attempt=0
        while [ "$attempt" -lt 20 ]; do
            wifi status > "$result_file" 2>&1
            if grep -qx 'wpa_state=COMPLETED' "$result_file" &&
                grep -Fixq "bssid=$address" "$result_file"; then
                if wifi_assign_ip; then
                    wifi_config_header > "$work_dir/wifi.conf"
                    emit LINK "$address"
                    emit STATUS "IPv4: $wifi_ip"
                    return
                fi
                wifi_deconfigure
                break
            fi
            attempt=$((attempt + 1))
            sleep 1
        done
    fi
    wifi_disconnect
    emit STATUS 'Connection failed. Check the password.'
}

wifi_disconnect() {
    if [ "$wifi_started" != yes ]; then
        emit STATUS 'Disconnect Wi-Fi in the system settings.'
        return 1
    fi
    wifi_config_header > "$work_dir/wifi.conf"
    wifi disconnect >&2
    wifi_deconfigure
    emit LINK ''
}

[ "$1" = wifi ] || exit 2
export LC_ALL=C
umask 077
trap 'cleanup >&2' EXIT
trap 'exit 1' HUP INT TERM
work_dir=$(mktemp -d /tmp/fiio-disc-transmitter-wifi.XXXXXX) || fail 'Cannot create temporary directory.'
result_file=$work_dir/results
separator=$(printf '\t')

wifi_start
emit READY ''
while IFS="$separator" read -r operation address ssid password; do
    case "$address" in ''|??:??:??:??:??:??) ;; *) continue ;; esac
    case "$address" in *[!0-9a-fA-F:]*) continue ;; esac
    case "$operation" in
        scan) wifi_scan ;;
        connect) wifi_connect ;;
        disconnect)
            if wifi_disconnect; then
                emit STATUS 'Disconnected'
            fi
            ;;
    esac
    emit DONE ''
done