#!/usr/bin/env bash
# swarm-desktop.sh: a full Linux desktop for SWARM OS agents and for you to watch.
#
# Installs once (apt, dnf or apk), then starts, idempotently:
#   Xvfb :99 (1280x800)  ->  XFCE (panel, file manager, terminal, browser)  ->  x11vnc on 127.0.0.1:5900
# SWARM_THROWAWAY=1 (set for cloud sandboxes, assumed for root) marks a machine
# that exists for the swarm: only there is the browser made the default and run
# without its own sandbox when the machine cannot provide one.
# VNC listens on loopback only: the browser reaches it through pfterm's token-checked /vnc tunnel.
# Agents drive the same screen with xdotool and see it with ImageMagick's import.
#
# Prints "STEP ..." lines as it goes and ends with DESKTOP_READY or DESKTOP_FAILED <why>
# (install on its own starts nothing, and ends with DESKTOP_INSTALLED).
# Usage: bash swarm-desktop.sh [install|start|status]   (default: install then start)
set -u
DISP="${SWARM_DISPLAY:-99}"; W="${SWARM_W:-1280}"; H="${SWARM_H:-800}"; VNC_PORT="${SWARM_VNC_PORT:-5999}"   # 5900 + display, clear of a VNC server you already run
THROWAWAY="${SWARM_THROWAWAY:-}"; [ "$(id -u)" = 0 ] && THROWAWAY=1
export DISPLAY=":$DISP"
SUDO=""; if [ "$(id -u)" != 0 ]; then command -v sudo >/dev/null 2>&1 && SUDO="sudo -n"; fi
have() { command -v "$1" >/dev/null 2>&1; }
step() { echo "STEP $*"; }
fail() { echo "DESKTOP_FAILED $*"; exit 1; }
detach() { if have setsid; then setsid -f "$@" </dev/null >/dev/null 2>&1; else nohup "$@" </dev/null >/dev/null 2>&1 & fi; }
xup() { [ -S "/tmp/.X11-unix/X$DISP" ] && pgrep -x Xvfb >/dev/null 2>&1; }
vncup() { pgrep -f "x11vnc -display :$DISP " >/dev/null 2>&1 && (exec 3<>"/dev/tcp/127.0.0.1/$VNC_PORT") 2>/dev/null; }
# The window manager of OUR display: your own desktop session must not count.
wm_name() { id="$(xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -o '0x[0-9a-f]*')"; [ -n "$id" ] && xprop -id "$id" _NET_WM_NAME 2>/dev/null | sed -n 's/.*= "\(.*\)"/\1/p'; }
wm_running() { [ -n "$(wm_name)" ]; }
browser_bin() { for b in google-chrome google-chrome-stable chromium chromium-browser firefox-esr epiphany-browser; do
    p="$(command -v "$b" 2>/dev/null)" || continue
    # Ubuntu's chromium/firefox debs are snap stubs that cannot run here.
    case "$(readlink -f "$p")" in /snap/*|*/snap) continue;; esac
    grep -qs "snap install" "$p" && continue
    echo "$p"; return 0; done; return 1; }

install_pkgs() {
  if have Xvfb && have x11vnc && have xdotool && have import && have xprop && have xfwm4 && have xfce4-terminal \
    && { ! have dpkg || dpkg -s librsvg2-common >/dev/null 2>&1; }; then step "packages already installed"; return 0; fi
  if have apt-get; then
    step "apt-get update"
    $SUDO apt-get update -qq || fail "apt-get update failed"
    step "installing XFCE, Xvfb, x11vnc, xdotool, ImageMagick (a few minutes the first time)"
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      xvfb x11vnc xdotool xclip procps imagemagick x11-utils x11-xserver-utils dbus-x11 xauth \
      xfce4 xfce4-terminal xfce4-panel xfdesktop4 thunar mousepad xfce4-settings \
      fonts-dejavu-core fonts-liberation xfonts-base adwaita-icon-theme librsvg2-common libglib2.0-bin ca-certificates curl >/dev/null \
      || fail "apt-get install failed"
  elif have dnf; then
    step "installing with dnf"
    $SUDO dnf install -y -q xorg-x11-server-Xvfb xdotool ImageMagick xterm xprop librsvg2 dbus-x11 >/dev/null || fail "dnf install failed"
    $SUDO dnf install -y -q x11vnc xfce4-session xfwm4 xfce4-panel xfdesktop xfce4-terminal Thunar >/dev/null 2>&1 \
      || $SUDO dnf install -y -q openbox >/dev/null 2>&1 || step "no XFCE or openbox in these repos: windows will have no frames"
  elif have apk; then
    step "installing with apk"
    $SUDO apk add -q xvfb x11vnc xdotool imagemagick xprop librsvg xfce4 xfce4-terminal dbus-x11 font-dejavu >/dev/null || fail "apk add failed"
  else fail "no apt-get, dnf or apk: install Xvfb, x11vnc, xdotool and ImageMagick yourself"; fi
}

install_browser() {
  browser_bin >/dev/null && return 0
  have apt-get || return 0
  if [ "$(dpkg --print-architecture 2>/dev/null)" = amd64 ]; then
    step "installing Google Chrome"
    deb="/tmp/google-chrome-stable_current_amd64.deb"
    if curl -fsSL -o "$deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
      && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$deb" >/dev/null; then rm -f "$deb"; return 0; fi
    rm -f "$deb"; step "Chrome could not be installed"
  fi
  step "installing the Epiphany browser"
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends epiphany-browser >/dev/null \
    || step "no browser installed; the desktop works without one"
}

write_launchers() {
  # One name for "the browser", with the flags it needs inside a VM.
  b="$(browser_bin)" || return 0
  mkdir -p "$HOME/.local/bin" "$HOME/Desktop" "$HOME/.local/share/applications"
  # A browser's own sandbox is only dropped on a throwaway machine that cannot provide one.
  flags=""; webkit=""
  if [ -n "$THROWAWAY" ]; then
    flags="--no-sandbox"
    have bwrap && bwrap --unshare-user --ro-bind / / true >/dev/null 2>&1 || webkit="export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1"
  fi
  case "$b" in
    *chrome*|*chromium*) printf '#!/bin/sh\nexec "%s" %s --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic "$@"\n' "$b" "$flags" ;;
    *) printf '#!/bin/sh\n%s\nexec "%s" "$@"\n' "$webkit" "$b" ;;
  esac > "$HOME/.local/bin/swarm-browser"
  chmod +x "$HOME/.local/bin/swarm-browser"
  # On your own computer, stop here: no desktop icons, no change of default browser.
  [ -n "$THROWAWAY" ] || return 0
  case "$b" in *chrome*) icon=google-chrome;; *chromium*) icon=chromium;; *firefox*) icon=firefox-esr;; *epiphany*) icon=org.gnome.Epiphany;; *) icon=web-browser;; esac
  for d in "$HOME/Desktop/browser.desktop" "$HOME/.local/share/applications/swarm-browser.desktop"; do
    printf '[Desktop Entry]\nType=Application\nName=Web Browser\nExec=%s %%U\nIcon=%s\nTerminal=false\nCategories=Network;WebBrowser;\nMimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;\n' "$HOME/.local/bin/swarm-browser" "$icon" > "$d"
    chmod +x "$d"
    # XFCE 4.18+ asks before running a desktop launcher unless its checksum is recorded as trusted.
    have gio && gio set -t string "$d" metadata::xfce-exe-checksum "$(sha256sum "$d" | cut -d' ' -f1)" >/dev/null 2>&1
  done
  have xdg-mime && xdg-mime default swarm-browser.desktop x-scheme-handler/http x-scheme-handler/https text/html >/dev/null 2>&1
  return 0
}

start_desktop() {
  have Xvfb || fail "Xvfb is not installed"
  if ! xup; then
    step "starting the X server ($W x $H)"
    rm -f "/tmp/.X$DISP-lock" "/tmp/.X11-unix/X$DISP" 2>/dev/null
    detach Xvfb ":$DISP" -screen 0 "${W}x${H}x24" -nolisten tcp -dpi 96
    for _ in $(seq 1 40); do xup && break; sleep 0.25; done
    xup || fail "Xvfb did not start"
  fi
  if ! wm_running; then
    if have startxfce4; then
      step "starting XFCE"
      export XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=XFCE PATH="$HOME/.local/bin:$PATH"
      if have dbus-launch; then detach dbus-launch --exit-with-session startxfce4; else detach startxfce4; fi
    elif have openbox; then step "starting openbox"; detach openbox
    else step "no window manager: apps open without frames"; fi
    for _ in $(seq 1 40); do wm_running && break; sleep 0.25; done
  fi
  if have x11vnc && ! vncup; then
    step "starting VNC on 127.0.0.1:$VNC_PORT"
    detach x11vnc -display ":$DISP" -rfbport "$VNC_PORT" -localhost -forever -shared -nopw -quiet -noxdamage -xkb
    for _ in $(seq 1 40); do vncup && break; sleep 0.25; done
  fi
}

status() {
  echo "X=$(xup && echo up || echo down) WM=$(w="$(wm_name)"; case "$w" in "") echo none;; Xfwm4*) echo xfce;; *) echo "$w";; esac) VNC=$(vncup && echo up || echo down) BROWSER=$(browser_bin || echo none)"
  for b in Xvfb xdotool import; do have "$b" || echo "MISSING $b"; done
}

case "${1:-all}" in
  install)
    install_pkgs; install_browser; write_launchers; status
    have Xvfb && have xdotool && have import || fail "the X server or tools are missing"
    echo DESKTOP_INSTALLED; exit 0 ;;
  start) start_desktop; status ;;
  status) status; exit 0 ;;
  all|*) install_pkgs; install_browser; write_launchers; start_desktop; status ;;
esac
if xup && have xdotool && have import; then echo DESKTOP_READY; else echo "DESKTOP_FAILED the X server or tools are missing"; exit 1; fi
