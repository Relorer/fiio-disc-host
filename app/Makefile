ifeq ($(OS),Windows_NT)
$(error Build inside Linux (WSL2 or Docker). The MIPS toolchain is a Linux x86_64 binary. See ../scripts/WSL_SETUP.md)
endif

# fiio-disc-host: HTTP server app for the Fiio Snowsky Disc
# (360x360 round screen). The app serves the Disc Player web UI at the HTTP
# root and the classic file browser under /files, exposing the TF card over
# the local network so computers and phones can browse, download and upload
# files. Build from this directory:  make package
# The SDK (toolchain, LVGL, FreeType, tinyalsa, libdisc_hw) is expected at ../sdk.
# The web UI is built on Windows with `npm ci && npm run build` inside
# ../webapp; the package copies ../webapp/dist into the app's web/ folder.

SDK_ROOT ?= ../sdk
THIRD_PARTY := $(SDK_ROOT)/third_party

# Staged location of the built web UI (npm run build inside ../webapp);
# scripts/build_v273.sh passes an absolute path because it copies app/
# into a separate build directory.
TORRENT_DIR ?= ../torrent
WEBAPP_DIST ?= ../webapp/dist
WAVE_MODELS_DIR ?=
ICON_TOOLS ?= ../scripts/icon

TOOLCHAIN := $(SDK_ROOT)/toolchain/bin/mips-linux-gnu-
ifeq ($(wildcard $(TOOLCHAIN)gcc),)
CROSS_COMPILE ?= mips-linux-gnu-
else
CROSS_COMPILE ?= $(TOOLCHAIN)
endif
CC := $(CROSS_COMPILE)gcc

LVGL ?= $(THIRD_PARTY)/lvgl
FREETYPE ?= $(THIRD_PARTY)/freetype
LV_DRIVERS ?= $(THIRD_PARTY)/lv_drivers
DISC_HW ?= $(SDK_ROOT)

CPPFLAGS += -I$(LVGL)/include -I$(LVGL)/include/lvgl/src
CPPFLAGS += -I$(FREETYPE)/include/freetype2
CPPFLAGS += -I$(LV_DRIVERS) -I$(LV_DRIVERS)/display -I$(LV_DRIVERS)/indev
CPPFLAGS += -I$(DISC_HW)/include
CPPFLAGS += -D_GNU_SOURCE -DLV_CONF_INCLUDE_SIMPLE -DLV_LVGL_H_INCLUDE_SIMPLE
CPPFLAGS += -DMAKE_SCREEN_RESOLUTION=2 -DMAKE_FBIO_WAITFORVSYNC -DLV_MAKE_BY_MIPS
# Firmware 2.73 runs glibc 2.28 built for the MIPS NaN2008 FP ABI; binaries
# without it fail the verify step below (and crash on float arguments).
NAN2008 := -mnan=2008
CFLAGS += -O2 -Wall -Wextra -Werror -pthread $(NAN2008) -MMD -MP
LDLIBS += -pthread -lm -ldl

# Hooks used by scripts/build_v273.sh to inject the firmware sysroot
# include paths and the explicit firmware library list for -nostdlib links.
CPPFLAGS += $(EXTRA_CPPFLAGS)
LDLIBS += $(EXTRA_LDLIBS)

# The Debian sysroot's crt files and libgcc are legacy-ABI and cannot be
# merged with NaN2008 objects, so the link is -nostdlib: the compat/v273
# disc_entry/disc_init objects provide the startup (same flow as the
# firmware 2.73 release builds), and the runtime libraries are listed
# explicitly. libdisc_hw/libtinyalsa ship next to the app ($ORIGIN rpath).
# The firmware loader is /lib/ld-linux-mipsn8.so.1 (glibc 2.28).
SDK_SYSROOT := $(SDK_ROOT)/toolchain/usr/mipsel-linux-gnu
DYNAMIC_LINKER ?= /lib/ld-linux-mipsn8.so.1
STARTUP_OBJECTS ?= build/disc-entry.o build/disc-init.o
LDFLAGS += -nostdlib -rdynamic -no-pie
LDFLAGS += -Wl,-e,disc_entry -Wl,--dynamic-linker=$(DYNAMIC_LINKER) -Wl,--disable-new-dtags
LDLIBS += -lgcc_s -lc -lm -lpthread -ldl
LDLIBS += -Wl,-rpath-link,$(SDK_SYSROOT)/lib -Wl,-rpath-link,$(SDK_ROOT)/lib

.DEFAULT_GOAL := all
APP := fiio-disc-host
TARGET := build/$(APP)
PACKAGE_DIR := build/tfcard/apps/$(APP)
OBJECTS := build/main.o build/app.o build/ui.o build/net_info.o build/transfer_stats.o \
           build/localization.o build/updates_backend.o build/json_util.o build/podcast_store.o build/podcast_feed.o build/mdns.o \
           build/link_settings.o build/power_manager.o build/manifest_cache.o build/stock_db.o \
           build/theme.o build/app_icon.o build/icon_assets.o \
           build/podcast_dl.o build/podcast_cover.o build/jpeg_stb.o build/soundcloud_http.o \
           build/soundcloud_api.o build/soundcloud_hls.o build/soundcloud_session.o \
           build/servers.o build/http_server.o build/ws_server.o \
           build/dlna_server.o build/smb_server.o build/sftp_server.o \
           build/pathutil.o build/web_bundle.o build/models_bundle.o \
           build/book_inflate.o build/book_archive.o build/book_meta.o build/books.o \
           build/qr.o build/key_input.o build/screen_control.o build/status_bar.o \
           build/text_keyboard.o build/radio_ui.o build/fbdev.o build/evdev.o

ifneq (,$(findstring -DDISC_USB,$(EXTRA_CPPFLAGS)))
OBJECTS += build/secure_usb.o build/usb_receiver.o
CPPFLAGS += -Ibuild
build/secure_usb.o: build/usb_launch.inc
build/usb_launch.inc: src/usb_launch.sh | build
	sh -n $<
	python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' < $< > $@
endif

DISC_HW_LIB := $(DISC_HW)/lib/libdisc_hw.so.1
# Firmware 2.73 needs the NaN2008 builds of the static libraries; the plain
# liblvgl.a / libfreetype.a in the SDK tree are legacy-ABI and cannot be
# linked with -mnan=2008 objects. The -nan2008 variants are vendored from
# the dependency snapshot (see GUIDE.md).
LVGL_LIB ?= $(LVGL)/lib/liblvgl-nan2008.a
FREETYPE_LIB ?= $(FREETYPE)/lib/libfreetype-nan2008.a
# libdisc_hw uses tinyalsa internally, so the shared library must ship with
# the app even though the host itself never plays audio.
TINYALSA_LIB ?= $(THIRD_PARTY)/tinyalsa/lib/libtinyalsa.so.1.1.1
LIBS := $(LVGL_LIB) $(FREETYPE_LIB) $(DISC_HW_LIB) $(TINYALSA_LIB)

.PHONY: all package clean verify

all: $(TARGET)

package: verify app.json icon.svg build/icon.png src/disc-demo.sh
	@if [ ! -d $(WEBAPP_DIST) ]; then \
	    echo "webapp dist missing: run npm ci && npm run build inside webapp/ (or pass WEBAPP_DIST=)" >&2; \
	    exit 1; \
	fi
	mkdir -p $(PACKAGE_DIR)/licenses
	python3 "$(TORRENT_DIR)/package.py" "$(PACKAGE_DIR)"
	install -m 0755 $(TARGET) $(PACKAGE_DIR)/$(APP)
	install -m 0755 $(DISC_HW_LIB) $(PACKAGE_DIR)/libdisc_hw.so.1
	install -m 0755 $(TINYALSA_LIB) $(PACKAGE_DIR)/libtinyalsa.so.1
	install -m 0644 app.json $(PACKAGE_DIR)/app.json
	install -m 0644 icon.svg build/icon.png $(PACKAGE_DIR)/
	install -m 0755 src/disc-demo.sh $(PACKAGE_DIR)/disc-demo.sh
	# web/ is wiped first: vite's bundles are hash-named, a copy over the
	# previous package would keep stale chunks forever.
	rm -rf $(PACKAGE_DIR)/web
	mkdir -p $(PACKAGE_DIR)/web
	cp -r $(WEBAPP_DIST)/. $(PACKAGE_DIR)/web/
	rm -rf $(PACKAGE_DIR)/models
	@if [ -n "$(WAVE_MODELS_DIR)" ] && [ -d "$(WAVE_MODELS_DIR)" ]; then \
	    mkdir -p $(PACKAGE_DIR)/models/wave-classifiers/v1; \
	    cp -r "$(WAVE_MODELS_DIR)/." $(PACKAGE_DIR)/models/wave-classifiers/v1/; \
	    echo "Wave model package copied to $(PACKAGE_DIR)/models/wave-classifiers/v1"; \
	fi
	@if command -v gzip >/dev/null 2>&1; then \
	    find $(PACKAGE_DIR)/web -type f \( -name '*.html' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' -o -name '*.svg' \) -print | \
	    while IFS= read -r f; do \
	        gzip -9 -c "$$f" > "$$f.gz" || { rm -f "$$f.gz"; continue; }; \
	        orig=$$(wc -c < "$$f"); \
	        comp=$$(wc -c < "$$f.gz"); \
	        if [ "$$comp" -ge "$$orig" ]; then rm -f "$$f.gz"; fi; \
	    done; \
	fi
	install -m 0644 $(LVGL)/LICENSE $(PACKAGE_DIR)/licenses/LVGL.txt
	install -m 0644 $(FREETYPE)/FTL.TXT $(PACKAGE_DIR)/licenses/FreeType.txt
	install -m 0644 $(LV_DRIVERS)/LICENSE $(PACKAGE_DIR)/licenses/LVGL-drivers.txt
	@echo "Package ready: $(PACKAGE_DIR)"
	@echo "Copy the $(APP) folder to the TF card: /apps/$(APP)/ then tap app.json in File browser."

verify: $(TARGET)
	@set -e; \
	for binary in $(TARGET) $(DISC_HW_LIB) $(TINYALSA_LIB); do \
	    if ! LC_ALL=C $(CROSS_COMPILE)readelf -h "$$binary" | \
	        awk '/Flags:/ { found = 1; if ($$0 !~ /nan2008/) bad = 1 } END { exit !found || bad }'; then \
	        printf '%s\n' "Incompatible MIPS ABI: $$binary must be built for NaN2008." >&2; \
	        exit 1; \
	    fi; \
	done; \
	file $(TARGET); \
	$(CROSS_COMPILE)readelf -V $(TARGET) | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -n 3

$(TARGET): $(STARTUP_OBJECTS) $(OBJECTS) $(LIBS) Makefile
	$(CC) $(LDFLAGS) -Wl,-rpath,'$$ORIGIN' $(STARTUP_OBJECTS) $(OBJECTS) $(LIBS) $(LDLIBS) -o $@

build/usb_receiver.o: src/usb_receiver.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/dlna_server.o: src/dlna_server.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/smb_server.o: src/smb_server.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/sftp_server.o: src/sftp_server.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/manifest_cache.o: src/manifest_cache.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/http_server.o: src/http_server.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/book_archive.o build/book_meta.o build/books.o: build/%.o: src/%.c | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/book_inflate.o: src/book_inflate.c src/book_inflate.h src/stb_image.h | build
	$(CC) $(CPPFLAGS) -D_FILE_OFFSET_BITS=64 $(CFLAGS) -std=gnu11 -c $< -o $@

build/ui.o: src/ui_round.inc src/podcasts_screen.inc src/podcast_antenna.inc src/theme.h src/localization_strings.inc
build/podcast_cover.o: src/jpeg_stb.h src/podcast_cover.h src/stb_image.h
build/localization.o: src/localization_strings.inc

# Upstream stb_image is not -Werror clean; it only provides the progressive-JPEG
# fallback decoder for small podcast cover thumbnails.
build/jpeg_stb.o: src/jpeg_stb.c src/jpeg_stb.h src/stb_image.h | build
	$(CC) $(CPPFLAGS) $(filter-out -Wextra -Werror,$(CFLAGS)) -c $< -o $@
build/status_bar.o build/text_keyboard.o: src/theme.h

ICON_DEPS := $(ICON_TOOLS)/node_modules/.installed-$(shell node -p 'process.platform + "-" + process.arch')
$(ICON_DEPS): $(ICON_TOOLS)/package.json $(ICON_TOOLS)/package-lock.json
	npm ci --prefix "$(ICON_TOOLS)" --no-audit --no-fund
	touch "$@"

build/icon_assets.c build/icon.png &: icon.svg src/theme_colors.inc $(ICON_TOOLS)/render.cjs $(ICON_DEPS) | build
	node "$(ICON_TOOLS)/render.cjs" icon.svg src/theme_colors.inc build

build/icon_assets.o: build/icon_assets.c
	$(CC) $(CPPFLAGS) -Isrc $(CFLAGS) -std=gnu11 -c $< -o $@

build/%.o: src/%.c | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -std=gnu11 -c $< -o $@

# compat/v273 startup objects (firmware 2.73 launches apps through
# disc_entry; see compat/v273/entry.S and init.c).
build/disc-entry.o: compat/v273/entry.S | build
	$(CC) $(NAN2008) -c $< -o $@

build/disc-init.o: compat/v273/init.c | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

# Upstream lv_drivers are not -Werror clean.
build/fbdev.o: $(LV_DRIVERS)/display/fbdev.c | build
	$(CC) $(CPPFLAGS) $(filter-out -Wextra -Werror,$(CFLAGS)) -c $< -o $@

build/evdev.o: $(LV_DRIVERS)/indev/evdev.c | build
	$(CC) $(CPPFLAGS) $(filter-out -Wextra -Werror,$(CFLAGS)) -c $< -o $@

build:
	mkdir -p $@

clean:
	rm -rf build

-include $(OBJECTS:.o=.d)
