#!/usr/bin/env bash
# Ulaq MCP köprüsü başlat/durdur — PID dosyası tabanlı.
# Kullanım: ./bridge.sh start | stop | status | restart
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDFILE="/tmp/ulaq-mcp.pid"
LOGFILE="/tmp/ulaq-mcp.log"

if [[ -f "$DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/.env"
  set +a
fi

running() {
  [[ -f "$PIDFILE" ]] || return 1
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null
}

start() {
  if running; then
    echo "Zaten çalışıyor: PID $(cat "$PIDFILE")"
    return 0
  fi
  cd "$DIR"
  nohup bun run mcp-server.ts > "$LOGFILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PIDFILE"
  sleep 4
  if running; then
    echo "Başlatıldı: PID $pid  (log: $LOGFILE)"
  else
    echo "BAŞLATILAMADI. Log:"
    tail -20 "$LOGFILE"
    rm -f "$PIDFILE"
    return 1
  fi
}

stop() {
  if ! running; then
    echo "Çalışmıyor."
    rm -f "$PIDFILE"
    return 0
  fi
  local pid
  pid="$(cat "$PIDFILE")"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.25
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PIDFILE"
  echo "Durduruldu: PID $pid"
}

status() {
  if running; then
    local pid
    pid="$(cat "$PIDFILE")"
    echo "Çalışıyor: PID $pid"
    echo "Log: $LOGFILE"
    ss -ltn 2>/dev/null | grep 4318 || true
  else
    echo "Çalışmıyor."
  fi
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *) echo "Kullanım: $0 {start|stop|restart|status}"; exit 1 ;;
esac
