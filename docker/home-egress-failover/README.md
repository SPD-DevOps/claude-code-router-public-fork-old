# home-egress-failover

Proxy HTTP (CONNECT + HTTP simples) com failover ativo para o pod `home-egress`:

- **Primário:** `gost` local (`:3129`) -> Twingate -> SOCKS5 do Orange Pi -> Vivo (IP de casa).
- **Fallback:** saída direta do pod (IP do cluster / Hetzner).
- Falha do primário (timeout, 5xx, recusa) -> a própria requisição já sai direto e o modo vira `fallback`.
- Probe a cada `PROBE_INTERVAL_MS` (CONNECT fim a fim por `PROBE_TARGET`); volta ao primário após `RECOVER_AFTER` probes seguidos OK.
- `:3130/metrics` expõe `home_egress_fallback 0|1` para alerta; `/status` devolve o estado em JSON.

Por que não só o seletor `fifo` do gost: ele só marca o nó como falho quando não consegue falar com o SOCKS do Pi.
Com o Pi no ar e a Vivo fora, o SOCKS aceita e o CONNECT falha (503) ou trava, e o gost nunca cai para o direto (testado).

Teste: `node --test docker/home-egress-failover`.

## Deploy (repo speedio-k8s-devops-infra, chart claude-code-router)

1. `homeEgress.routeCcr: true`.
2. gost passa a ouvir só no loopback: `-L http://127.0.0.1:3129?retries=3 -F $(PROXY_FORWARD)`.
3. Novo container `failover` (imagem node >= 22) rodando este `failover-proxy.mjs`, `LISTEN_PORT=3128`, porta `proxy` do Service apontando para ele; readinessProbe na 3130.
4. Alerta Grafana em `home_egress_fallback == 1` (IP de saída vira o da Hetzner e pode reativar a verificação de identidade).

## Modo "embutido no CCR" (pm2)

`docker/pm2.config.cjs` sobe o app `egress-failover` em `127.0.0.1:3128` quando existe `HOME_EGRESS_SERVICE_HOST`
(ou `CCR_EGRESS_FAILOVER_PRIMARY`). O primário padrão é o Service `home-egress`. Desligar: `CCR_EGRESS_FAILOVER=0`.
Para usar, configure o proxy upstream do CCR (`proxy.upstream.mode = custom`, `127.0.0.1:3128`). Se nada apontar para ele, é inerte.
Entrypoint: `run.mjs`.
