# coturn, plus tc (iproute2) so deploy/turn-entrypoint.sh can hold the relay's
# total bandwidth with a queue on the container's own network interface.
FROM coturn/coturn:4.19

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 \
 && rm -rf /var/lib/apt/lists/*
USER nobody:nogroup
