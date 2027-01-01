SHELL := /bin/bash

WEBAPP    := $(CURDIR)/webapp
HOST      ?= 127.0.0.1
PORT      ?= 5173
MOCK_PORT ?= 4870
URL       := http://$(HOST):$(PORT)/
LOG       := $(WEBAPP)/work/dev-mock.log

.PHONY: dev up stop restart status logs

## Run the mock gateway + Vite dev server in the foreground.
dev:
	cd "$(WEBAPP)" && MOCK_GATEWAY_PORT=$(MOCK_PORT) npm run dev:mock -- --host $(HOST) --port $(PORT) --strictPort

## Start the local deployment in the background (idempotent).
up:
	@if curl -fsS -o /dev/null "$(URL)" 2>/dev/null; then \
		echo "Already running: $(URL)"; \
	else \
		$(MAKE) --no-print-directory stop >/dev/null 2>&1 || true; \
		mkdir -p "$(WEBAPP)/work"; \
		( cd "$(WEBAPP)" && MOCK_GATEWAY_PORT=$(MOCK_PORT) exec nohup npm run dev:mock -- --host $(HOST) --port $(PORT) --strictPort > "$(LOG)" 2>&1 ) & \
		echo $$! > "$(WEBAPP)/work/dev-mock.pid"; \
		for i in $$(seq 1 50); do \
			if curl -fsS -o /dev/null "$(URL)" 2>/dev/null; then \
				echo "Started: $(URL) (log: $(LOG))"; \
				exit 0; \
			fi; \
			sleep 0.2; \
		done; \
		echo "Failed to start; see $(LOG)"; tail -20 "$(LOG)"; exit 1; \
	fi

## Stop the dev server and mock gateway.
stop:
	@pids="$$(lsof -tiTCP:$(PORT) -sTCP:LISTEN 2>/dev/null; lsof -tiTCP:$(MOCK_PORT) -sTCP:LISTEN 2>/dev/null)"; \
	if [ -n "$$pids" ]; then \
		kill $$pids 2>/dev/null || true; \
		for i in $$(seq 1 25); do \
			left="$$(lsof -tiTCP:$(PORT) -sTCP:LISTEN 2>/dev/null; lsof -tiTCP:$(MOCK_PORT) -sTCP:LISTEN 2>/dev/null)"; \
			[ -z "$$left" ] && break; \
			sleep 0.2; \
		done; \
		echo "Stopped"; \
	else \
		echo "Not running"; \
	fi

## Restart the local deployment.
restart: stop up

## Show whether the local deployment is running.
status:
	@if curl -fsS -o /dev/null "$(URL)" 2>/dev/null; then \
		echo "Up: $(URL)"; \
	else \
		echo "Down: $(URL)"; exit 1; \
	fi

## Follow the background server log.
logs:
	@tail -f "$(LOG)"
